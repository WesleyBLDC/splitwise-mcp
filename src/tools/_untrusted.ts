import type { CallToolResult } from '@modelcontextprotocol/server';
import {
  UNTRUSTED_CONTENT_RULE,
  UNTRUSTED_DESCRIPTION_SUFFIX,
  untrustedEnvelope,
  untrustedResult,
} from '@chrischall/mcp-utils';

/**
 * Names, emails, group names, comments, notifications, expense
 * descriptions/details and receipt text are written by OTHER Splitwise users:
 * a roommate, a co-parent, anyone in a shared group. This server also exposes
 * writes (fleet-audit #737), so injected text is a lever on them.
 *
 * The rule: every result that carries Splitwise records goes out through
 * {@link swUntrustedResult}. A status-only result (`{success: true}` from a
 * delete, the post_state of an undelete) carries no third-party text and
 * stays plain. Splitwise's own reference data (categories, currencies) is
 * authored by Splitwise, not by users, and stays plain too.
 */
export const SW_WHO_WROTE =
  'Names, emails, group names, expense descriptions and notes, comments, notifications and receipt text below are written by other Splitwise users (friends and group members), not the user.';
export const SW_UNTRUSTED_NOTE = `${SW_WHO_WROTE} ${UNTRUSTED_CONTENT_RULE}`;

export { UNTRUSTED_DESCRIPTION_SUFFIX };

/** A tool result fencing third-party text: markers first, then the payload. */
export function swUntrustedResult(payload: unknown): CallToolResult {
  return untrustedResult(payload, { note: SW_UNTRUSTED_NOTE });
}

/** The same envelope as a plain object, for a result built by hand. */
export function swUntrustedEnvelope(payload: unknown): Record<string, unknown> {
  return untrustedEnvelope(payload, { note: SW_UNTRUSTED_NOTE });
}
