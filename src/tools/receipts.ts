import { z } from 'zod';
import type { McpServer, CallToolResult } from '@modelcontextprotocol/server';
import { minifiedResult, imageResult, withTimeout, writeUniqueFile } from '@chrischall/mcp-utils';
import type { SplitwiseClient } from '../client.js';
import { UNTRUSTED_DESCRIPTION_SUFFIX, swUntrustedEnvelope } from './_untrusted.js';
import { moneyMeta } from './hints.js';
import { PDF_MIME, assertReceiptSource, receiptType, resolveReceiptDir } from './_receipt-output.js';

/** Splitwise's receipt object on an expense — either rendition can be null. */
interface ExpenseReceipt {
  original?: string | null;
  large?: string | null;
}

type ReceiptSize = 'original' | 'large';

/** Cap on bytes returned as base64 in the tool result. */
const MAX_INLINE_BYTES = 4 * 1024 * 1024;

/** Cap on extracted characters, so a long PDF can't flood the result. */
const MAX_TEXT_CHARS = 100_000;

/**
 * Limits on parsing a receipt PDF, which any group member can upload. A real
 * receipt is a page or two; past the page cap, or the time budget, the text
 * is not extracted and the caller is pointed at inline:true instead.
 */
const MAX_PDF_PAGES = 50;
const PDF_EXTRACT_TIMEOUT_MS = 15_000;

/**
 * Cap on a receipt download. Bounds the body read (a Content-Length over it is
 * refused before reading; a stream that grows past it is cancelled) so a
 * hostile or broken asset host cannot exhaust memory (fleet-audit #733).
 */
const MAX_RECEIPT_BYTES = 25 * 1024 * 1024;

/** Receipts are written owner-only — they carry financial details. */
const RECEIPT_FILE_MODE = 0o600;

/**
 * Extract a PDF's text layer. `unpdf` is imported lazily so the cost lands only
 * on calls that ask for text — it is a sizable pdf.js build, and every other
 * receipt path (download, inline, write) must not pay for it at startup.
 *
 * Returns `''` for a PDF with no text layer, which is the normal case for a
 * photographed or scanned receipt.
 */
async function extractPdfText(bytes: Uint8Array): Promise<string> {
  const { extractText, getDocumentProxy } = await import('unpdf');
  // Copy: pdf.js transfers/detaches the buffer it is handed, and the caller
  // still needs these bytes for the base64 and the file write.
  const doc = await getDocumentProxy(Uint8Array.from(bytes));
  if (doc.numPages > MAX_PDF_PAGES) {
    throw new Error(`the PDF has ${doc.numPages} pages, over the ${MAX_PDF_PAGES}-page limit for text extraction`);
  }
  const { text } = await withTimeout(extractText(doc, { mergePages: true }), PDF_EXTRACT_TIMEOUT_MS);
  return (Array.isArray(text) ? text.join('\n') : text).trim();
}

/** An MCP embedded-resource block — how non-image bytes ride back in a result. */
function resourceBlock(
  uri: string,
  mimeType: string,
  base64: string,
): CallToolResult['content'][number] {
  return { type: 'resource', resource: { uri, mimeType, blob: base64 } };
}

function describeError(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

export function registerReceiptTools(server: McpServer, client: SplitwiseClient): void {
  server.registerTool(
    'sw_get_receipt',
    {
      description:
        "Download the receipt image or PDF attached to a Splitwise expense. The receipt URLs returned by sw_get_expense need the server's credentials — fetching them directly returns 401 — so use this tool instead. Set inline:true to get the bytes back in the result (images AND PDFs), or extract_text:true to get a PDF's text without the binary at all — both work when the caller can't see this server's filesystem. Without either, it writes the file (to $SPLITWISE_OUTPUT_DIR, else ~/Downloads/splitwise-mcp) and returns the path; with either, it writes only when output_dir or write:true asks for it. Extracted text: " + UNTRUSTED_DESCRIPTION_SUFFIX,
      // Not read-only: this writes a file into a caller-supplied directory, and
      // `readOnlyHint` is what a host reads when deciding to skip its approval
      // prompt. Not destructive either — `uniquePath` always picks a filename
      // that doesn't exist, so an existing file is never touched.
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
      _meta: moneyMeta('other', { aliases: ['receipt'] }),
      inputSchema: z.object({
        id: z.number().describe('Expense ID (the same id sw_get_expense takes)'),
        size: z
          .enum(['original', 'large'])
          .describe(
            "Which stored rendition to fetch. Defaults to 'original' (full quality, and the only one a PDF receipt has). Falls back to the other rendition when the requested one is absent.",
          )
          .optional(),
        inline: z
          .boolean()
          .describe(
            `Return the receipt bytes in the result — an image block for images, an embedded resource for PDFs and everything else. Only for receipts under ${MAX_INLINE_BYTES} bytes.`,
          )
          .optional(),
        extract_text: z
          .boolean()
          .describe(
            "Also return the PDF's text layer as `text`. Ideal for looking up line items or totals without transferring the file. PDFs only; a scanned receipt has no text layer to extract.",
          )
          .optional(),
        output_dir: z
          .string()
          .describe(
            'Directory to write the receipt into, always inside $SPLITWISE_OUTPUT_DIR (else ~/Downloads/splitwise-mcp): a relative path lands under it, and an absolute path elsewhere is refused (reported as write_error).',
          )
          .optional(),
        write: z
          .boolean()
          .describe(
            "Write the receipt to disk (owner-only). Defaults to true, except when inline or extract_text is requested without an output_dir — then the content is returned and nothing is written. Pass false when the caller cannot reach this server's filesystem, or when the server runs read-only.",
          )
          .optional(),
      }),
    },
    async ({ id, size, inline, extract_text, output_dir, write }) => {
      const wanted: ReceiptSize = size ?? 'original';
      const fallback: ReceiptSize = wanted === 'original' ? 'large' : 'original';

      const expense = await client.request<{
        expense?: { receipt?: ExpenseReceipt | null } | null;
      }>('GET', `/get_expense/${id}`);
      const receipt = expense?.expense?.receipt;
      const url = receipt?.[wanted] || receipt?.[fallback];
      if (!url) {
        throw new Error(`Splitwise expense ${id} has no receipt attached.`);
      }
      const served: ReceiptSize = receipt?.[wanted] ? wanted : fallback;

      assertReceiptSource(url);
      const asset = await client.fetchAsset(url, { maxBytes: MAX_RECEIPT_BYTES });
      if (asset.bytes.length === 0) {
        throw new Error(`Splitwise returned an empty receipt body for expense ${id}.`);
      }

      const type = receiptType(asset.bytes);

      // The write is best-effort: a hosted server often runs on a read-only
      // filesystem, and failing the whole call there would strand a caller who
      // only wanted the content. Report it and carry on — unless nothing else
      // was requested, in which case there is no result to return (below).
      // A caller who asked only for content (inline / extract_text) gets no
      // file unless it named a directory or said write:true — a receipt left
      // on disk that nobody asked for is a PII leak, not a convenience.
      const contentOnly = (inline === true || extract_text === true) && output_dir === undefined;
      const shouldWrite = write ?? !contentOnly;
      let path: string | undefined;
      let writeError: string | undefined;
      if (shouldWrite) {
        try {
          // output_dir is model-chosen and always confined (an escape throws,
          // landing in writeError below).
          path = await writeUniqueFile({
            dir: resolveReceiptDir(output_dir),
            baseName: `splitwise-receipt-${id}`,
            bytes: asset.bytes,
            extension: type.ext,
            mode: RECEIPT_FILE_MODE,
          });
        } catch (err) {
          writeError = describeError(err);
        }
      }

      const oversized = asset.bytes.length > MAX_INLINE_BYTES;
      const inlined = inline === true && !oversized;

      // Diagnosis and suggestion are kept apart: the diagnosis is always true,
      // while the suggestion is only worth making if that route is still open.
      // Folding them into one string is how a caller ends up being told to use a
      // flag they already passed.
      let text: string | undefined;
      let textDiagnosis: string | undefined;
      let textSuggestion: string | undefined;
      if (extract_text === true) {
        if (type.mime !== PDF_MIME) {
          textDiagnosis = `Text extraction covers PDFs only; this receipt is ${type.known ? type.mime : 'of an unknown type'}.`;
          textSuggestion = 'Use inline:true to get the bytes.';
        } else {
          try {
            const extracted = await extractPdfText(asset.bytes);
            if (extracted.length === 0) {
              textDiagnosis = 'This PDF has no text layer — it is probably a scan or photo.';
              textSuggestion = 'Use inline:true to read the receipt itself.';
            } else if (extracted.length > MAX_TEXT_CHARS) {
              text = extracted.slice(0, MAX_TEXT_CHARS);
              textDiagnosis = `Text truncated to the first ${MAX_TEXT_CHARS} characters.`;
            } else {
              text = extracted;
            }
          } catch (err) {
            textDiagnosis = `Could not extract text: ${describeError(err)}.`;
            textSuggestion = 'Use inline:true to get the bytes.';
          }
        }
      }
      // Gate the suggestion on the FLAG, not the outcome — the same test the
      // throw path's `routes` uses below. `inlined` conflates "never asked for
      // inline" with "asked, and it was refused for size"; suggesting it in the
      // second case contradicts the `inline_skipped` note in the same result.
      const textNote =
        [textDiagnosis, inline === true ? undefined : textSuggestion].filter(Boolean).join(' ') ||
        undefined;

      // Nothing reached the caller: no file, no bytes, no text. Fail loudly and
      // name the way out rather than reporting a success with an empty result.
      if (path === undefined && !inlined && text === undefined) {
        const reason = writeError
          ? `could not be written (${writeError})`
          : write === false
            ? 'was not written (write:false)'
            : 'was not written (only content was requested; pass write:true or output_dir for a file)';
        // Name every blocker — more than one can apply at once — then offer only
        // the routes still open. A flag the caller already passed is not a
        // suggestion; when `inline` was requested it can only have been rejected
        // for size, so it never belongs in the list.
        const blockers = [
          textDiagnosis,
          inline === true && oversized
            ? `The receipt is ${asset.bytes.length} bytes, over the ${MAX_INLINE_BYTES}-byte inline limit.`
            : undefined,
        ].filter((b): b is string => b !== undefined);

        const routes: string[] = [];
        if (inline !== true) routes.push('inline:true for the bytes');
        if (extract_text !== true && type.mime === PDF_MIME)
          routes.push("extract_text:true for the PDF's text");
        const advice =
          routes.length > 0
            ? `Re-run with ${routes.join(' or ')}.`
            : 'Point output_dir somewhere this server can write.';

        throw new Error(
          [
            `The receipt for expense ${id} ${reason}, and nothing was returned in its place.`,
            ...blockers,
            advice,
          ].join(' '),
        );
      }

      const payload = {
        expense_id: id,
        size: served,
        ...(served !== wanted
          ? {
              requested_size: wanted,
              note: `Expense ${id} has no ${wanted} rendition; fetched ${served}.`,
            }
          : {}),
        ...(path !== undefined ? { path } : {}),
        ...(writeError !== undefined ? { write_error: writeError } : {}),
        bytes: asset.bytes.length,
        content_type: type.known ? type.mime : 'unknown',
        // The receipt URL itself is a signed capability, so report only its host.
        source_host: new URL(url).host,
        inline: inlined,
        ...(inline === true && oversized
          ? {
              // The write outcome is already known, so don't advise `write:true`
              // to someone who either has the file or just watched the write fail.
              inline_skipped:
                `Receipt is ${asset.bytes.length} bytes, over the ${MAX_INLINE_BYTES}-byte inline limit — ` +
                (path !== undefined
                  ? 'read it from the path above.'
                  : 'get it on disk instead, with write:true and an output_dir this server can write to.'),
            }
          : {}),
        ...(text !== undefined ? { text } : {}),
        ...(textNote !== undefined ? { text_note: textNote } : {}),
      };
      // The text layer is whatever the uploader put in the PDF — fence it.
      const result = minifiedResult(text !== undefined ? swUntrustedEnvelope(payload) : payload);

      if (inlined) {
        // Built only here: a file-only or text-only call never pays for a
        // base64 copy of a receipt that can be 25 MiB. A view, not a copy.
        const base64 = Buffer.from(asset.bytes.buffer, asset.bytes.byteOffset, asset.bytes.byteLength).toString('base64');
        result.content.push(
          type.mime.startsWith('image/')
            ? imageResult(base64, type.mime).content[0]!
            : resourceBlock(`splitwise://expenses/${id}/receipt`, type.mime, base64),
        );
      }
      return result;
    },
  );
}
