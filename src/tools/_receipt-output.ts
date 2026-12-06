// sw_get_receipt policy: which hosts a receipt may be downloaded from, where
// it may be written, and what it says a downloaded receipt is. Pure rules with
// no MCP or HTTP in them, so the tool reads as "decide, then act".

import { mkdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute, join, resolve } from 'node:path';
import { assertPathWithinRoots, expandPath, readEnvVar, sniffMimeBytes } from '@chrischall/mcp-utils';

export const OUTPUT_DIR_ENV = 'SPLITWISE_OUTPUT_DIR';

/** `~/Downloads/<this>` when SPLITWISE_OUTPUT_DIR is unset. Not the working directory: under Claude Code that is usually a git repo (fleet-audit #738). */
const DEFAULT_DIR_NAME = 'splitwise-mcp';

/** Receipts carry financial details: every directory this module creates is owner-only. */
const DIR_MODE = 0o700;

/**
 * The one directory tree receipts may be written into: SPLITWISE_OUTPUT_DIR
 * when the operator set it, else `~/Downloads/splitwise-mcp`.
 */
export function receiptOutputRoot(): string {
  const configured = readEnvVar(OUTPUT_DIR_ENV);
  return configured ? expandPath(configured) : join(homedir(), 'Downloads', DEFAULT_DIR_NAME);
}

/**
 * The directory to write a receipt into. `output_dir` is model-chosen, so it
 * is always confined to {@link receiptOutputRoot}: a relative path lands
 * under the root, and an absolute one must already point inside it. Throws
 * (the caller reports it as `write_error`) on an escape, before creating
 * anything outside the root.
 *
 * Directories created here are 0700. Existing ones keep their mode: an
 * operator's SPLITWISE_OUTPUT_DIR is theirs to set.
 */
export function resolveReceiptDir(outputDir: string | undefined): string {
  const root = receiptOutputRoot();
  mkdirSync(root, { recursive: true, mode: DIR_MODE });
  if (outputDir === undefined) return root;

  // expandPath would resolve a relative path against the working directory;
  // here relative means relative to the root.
  const dir = isAbsolute(outputDir) || outputDir.startsWith('~') ? expandPath(outputDir) : resolve(root, outputDir);
  assertPathWithinRoots(dir, [root]);
  mkdirSync(dir, { recursive: true, mode: DIR_MODE });
  // Re-check now it exists, in case a component was swapped for a symlink meanwhile.
  return assertPathWithinRoots(dir, [root]);
}

/** What a downloaded receipt is, by its magic bytes alone. */
export interface ReceiptType {
  /** The MIME type to report and to label inline bytes with. */
  mime: string;
  /** The file extension to write it with. */
  ext: string;
  /** False when the bytes matched no receipt format: reported as `unknown`. */
  known: boolean;
}

/**
 * The formats a Splitwise receipt arrives in. A receipt is uploaded by any
 * group member, so the declared Content-Type and the URL's extension are
 * never used: either could make the server write an `.html` or `.svg` file,
 * or label inline bytes with an arbitrary type.
 */
const RECEIPT_EXTENSIONS: Readonly<Record<string, string>> = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/gif': 'gif',
  'image/webp': 'webp',
  'image/heic': 'heic',
  'image/heif': 'heif',
  'image/avif': 'avif',
  'application/pdf': 'pdf',
};

const UNKNOWN_RECEIPT: ReceiptType = { mime: 'application/octet-stream', ext: 'bin', known: false };

export const PDF_MIME = 'application/pdf';

export function receiptType(bytes: Uint8Array): ReceiptType {
  const sniffed = sniffMimeBytes(bytes);
  const ext = sniffed === undefined ? undefined : RECEIPT_EXTENSIONS[sniffed];
  return sniffed !== undefined && ext !== undefined ? { mime: sniffed, ext, known: true } : UNKNOWN_RECEIPT;
}

/**
 * Refuse a receipt URL that is not Splitwise's: its own API host, or its S3
 * bucket (virtual-hosted or path-style). The URL comes from an expense record,
 * and without this the server would fetch any https host it was handed,
 * internal ones included. Redirects Splitwise itself issues are followed.
 */
export function assertReceiptSource(url: string): void {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new Error('The expense carries a receipt URL that is not a valid URL.');
  }
  const host = parsed.hostname.toLowerCase();
  const allowed =
    host === 'splitwise.com' ||
    host.endsWith('.splitwise.com') ||
    host === 'splitwise.s3.amazonaws.com' ||
    (host === 's3.amazonaws.com' && parsed.pathname.startsWith('/splitwise/'));
  if (!allowed) {
    throw new Error(
      `Refusing to download a receipt from ${host}: receipts are only fetched from Splitwise or its storage.`,
    );
  }
}
