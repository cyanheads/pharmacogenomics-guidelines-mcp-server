/**
 * @fileoverview Per-call row caps, the input field that states each one, and the clamp that applies it.
 * @module mcp-server/tools/shared/page-limits
 */

import { type Context, z } from '@cyanheads/mcp-ts-core';
import { ATTR_MCP_TOOL_NAME, createCounter } from '@cyanheads/mcp-ts-core/utils';
import { getServerConfig } from '@/config/server-config.js';
import { maxPageRows } from '@/services/cpic/index.js';

const clamps = createCounter('pgx.limit_clamps', 'Page limits reduced to their cap', '{clamps}');

/** One capped page-size input of one tool. */
export interface PageLimit {
  cap: number;
  defaultLimit: number;
  field: 'limit' | 'incompleteLimit';
  /** What the limit counts, as the subject of its description. */
  rows: string;
  tool: string;
}

/** Every capped input. Each cap covers the largest page CPIC can fill. */
export const pageLimits = {
  pairs: {
    tool: 'pgx_search_pairs',
    field: 'limit',
    rows: 'Pairs',
    cap: maxPageRows,
    defaultLimit: 25,
  },
  guidelines: {
    tool: 'pgx_get_guideline',
    field: 'limit',
    rows: 'Rows of the selected collection',
    cap: 100,
    defaultLimit: 25,
  },
  alleles: {
    tool: 'pgx_search_alleles',
    field: 'limit',
    rows: 'Alleles',
    cap: 400,
    defaultLimit: 25,
  },
  recommendations: {
    tool: 'pgx_get_recommendations',
    field: 'limit',
    rows: 'Recommendations or alerts',
    cap: 400,
    defaultLimit: 10,
  },
  incomplete: {
    tool: 'pgx_get_recommendations',
    field: 'incompleteLimit',
    rows: 'Incomplete diagnostics',
    cap: 2000,
    defaultLimit: 25,
  },
  references: {
    tool: 'pgx_list_reference',
    field: 'limit',
    rows: 'Live gene or gene-result rows',
    cap: maxPageRows,
    defaultLimit: 25,
  },
} as const satisfies Record<string, PageLimit>;

/** A cap as caller-facing text writes it. */
export function capText({ cap }: PageLimit): string {
  return cap.toLocaleString('en-US');
}

/** What happens above a cap, worded to hold whether or not the server clamps. */
export const overCapRule =
  'A larger value is reduced to the cap with a notice, or fails validation when the input schema states the cap as its maximum.';

/**
 * Input field for one limit. It takes any positive safe integer while the server clamps, and
 * advertises and enforces the cap as `maximum` otherwise. Only a schema read asks for the setting,
 * so an invalid value is reported at startup instead of thrown while the definitions are imported.
 */
export function limitField(limit: PageLimit) {
  const cap = capText(limit);
  return z
    .lazy(() =>
      z
        .number()
        .int()
        .min(1)
        .max(getServerConfig().clampLimits ? Number.MAX_SAFE_INTEGER : limit.cap),
    )
    .default(limit.defaultLimit)
    .meta({
      get description() {
        return getServerConfig().clampLimits
          ? `${limit.rows} per page, as a positive integer (default ${limit.defaultLimit}). Values above ${cap} are reduced to ${cap} with a notice.`
          : `${limit.rows} per page, as a positive integer up to ${cap} (default ${limit.defaultLimit}).`;
      },
    });
}

/** Reduce a requested limit to its cap. A reduction adds a notice and records one log line and one count. */
export function clampLimit(
  { cap, field, tool }: PageLimit,
  requested: number,
  ctx: Context,
): { applied: number; notices: string[] } {
  if (requested <= cap) return { applied: requested, notices: [] };
  ctx.log.info('Page limit clamped', { tool, field, requested, applied: cap });
  clamps.add(1, { [ATTR_MCP_TOOL_NAME]: tool, field });
  return {
    applied: cap,
    notices: [
      `Requested ${field} ${requested} was reduced to ${cap}, the most this tool returns per call.`,
    ],
  };
}
