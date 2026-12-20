/** @fileoverview Retrieve complete CPIC guideline coverage by ID, gene or exact drug.
 * @module mcp-server/tools/definitions/pgx-get-guideline.tool
 */
import { tool, z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import {
  clinicalCaveat,
  DrugSchema,
  emptyPageNotice,
  GuidelineSchema,
  type GuidelineSelector,
  getCpicService,
  getGuideline,
  PairSchema,
  PublicationsSchema,
  provenanceSchema,
} from '@/services/cpic/index.js';
import { formatLossless, losslessEnrichmentTrailers } from '../shared/lossless-renderer.js';
import { clampLimit, limitField, pageLimits } from '../shared/page-limits.js';
import {
  appliedLimitSchema,
  cappedEnrichmentFields,
  drugIdSchema,
  offsetSchema,
  optionalText,
  optionalTextSchema,
  pageSchema,
} from '../shared/schemas.js';

const fields = {
  view: z
    .enum(['summary', 'drugs', 'pairs'])
    .default('summary')
    .describe(
      'Summary pages guideline descriptors; drugs or pairs requires by=id and pages only that related collection.',
    ),
  by: z
    .enum(['id', 'gene', 'drug'])
    .describe(
      'id requires guidelineId; gene requires geneSymbol; drug requires exactly one exact drugName or drugId. Other selectors must be omitted.',
    ),
  guidelineId: z
    .number()
    .int()
    .positive()
    .optional()
    .describe(
      'Positive source guideline ID from pgx_get_guideline by=gene or by=drug results; no valid ID range is inferred.',
    ),
  geneSymbol: optionalTextSchema(100, 'Gene symbol for by=gene; blank means unset.'),
  drugName: optionalTextSchema(
    200,
    'Exact case-insensitive source drug name for by=drug; blank means unset.',
  ),
  drugId: drugIdSchema,
};
/** Page guideline descriptors or one selected complete related collection. */
export const pgxGetGuideline = tool('pgx_get_guideline', {
  title: 'Get guideline coverage',
  description:
    'Retrieve guideline coverage by source ID, exact gene symbol or exact drug name/ID. Default summary pages complete guideline records with publications, full-text and supplement links, and exact drugCount/pairCount, plus retiredPairCount when CPIC marks any linked pair Retired. view=drugs or pairs requires by=id and pages only that related collection, retaining its guideline descriptor. Ambiguous drug names page candidates for retry with drugId. Follow page.nextOffset for the selected collection. Missing coverage is found=false. Consult linked guidelines before clinical use.',
  annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: true },
  input: z.object({ ...fields, limit: limitField(pageLimits.guidelines), offset: offsetSchema }),
  output: z.object({
    view: z.enum(['summary', 'drugs', 'pairs']).describe('Selected guideline view.'),
    page: pageSchema,
    found: z.boolean().describe('Whether guideline coverage was found.'),
    guidelines: z
      .array(
        z
          .object({
            record: GuidelineSchema.describe('Complete source guideline.'),
            publications: PublicationsSchema,
            drugCount: z.number().int().min(0).describe('Exact number of related source drugs.'),
            pairCount: z
              .number()
              .int()
              .min(0)
              .describe('Exact number of pairs linked by guideline URL.'),
            retiredPairCount: z
              .number()
              .int()
              .min(1)
              .optional()
              .describe(
                'Number of linked pairs CPIC marks Retired, counted within pairCount. Omitted when no linked pair is Retired.',
              ),
          })
          .describe('Complete guideline record with exact related-record counts.'),
      )
      .describe(
        'Paged complete guideline descriptors, or the retained descriptor for a related view.',
      ),
    drugs: z.array(DrugSchema).optional().describe('Selected drugs page; omitted in other views.'),
    pairs: z.array(PairSchema).optional().describe('Selected pairs page; omitted in other views.'),
    candidates: z
      .array(DrugSchema)
      .describe(
        'Paged exact drug-name candidates when resolution is ambiguous; page and shown then refer to candidates.',
      ),
    guidance: z.string().describe('Next lookup step when missing or ambiguous; empty when found.'),
    clinicalCaveat: z
      .literal(clinicalCaveat)
      .describe('Clinical qualification for source guidance.'),
    provenance: provenanceSchema,
  }),
  enrichment: {
    effectiveQuery: z
      .object({ ...fields, limit: appliedLimitSchema, offset: offsetSchema })
      .describe('Normalized guideline selectors and effective page bounds.'),
    ...cappedEnrichmentFields,
  },
  enrichmentTrailer: losslessEnrichmentTrailers,
  errors: [
    {
      reason: 'invalid_selector',
      code: JsonRpcErrorCode.ValidationError,
      when: 'Selectors are missing, conflicting or mixed across modes, or one contains U+0000.',
      recovery:
        'Call pgx_list_reference with topic input_formats, then retry this tool with only the selectors required for the chosen mode.',
    },
    {
      reason: 'query_too_broad',
      code: JsonRpcErrorCode.ValidationError,
      when: 'A bounded source scan or workflow work budget is exceeded.',
      recovery:
        'Narrow a supported gene, drug, or allele selector in this tool; call pgx_list_reference with topic input_formats for selectors. If the lookup is already specific, report the bounded lookup failure with its request ID.',
      thrownBy: 'service',
    },
    {
      reason: 'upstream_query_rejected',
      code: JsonRpcErrorCode.InvalidParams,
      when: 'CPIC rejects the generated query.',
      recovery:
        'Call pgx_list_reference with topic input_formats to verify selectors; report this failure if the documented call remains rejected.',
      thrownBy: 'service',
    },
    {
      reason: 'upstream_rate_limited',
      code: JsonRpcErrorCode.RateLimited,
      when: 'CPIC returns HTTP 429.',
      recovery:
        'Wait for retryAfter when present, then retry the same pgx tool call without concurrent requests.',
      retryable: true,
      thrownBy: 'service',
    },
    {
      reason: 'upstream_unavailable',
      code: JsonRpcErrorCode.ServiceUnavailable,
      when: 'CPIC is unavailable or returns a maintenance page.',
      recovery:
        'Retry the same pgx tool call later; use the returned guideline URL directly if already available.',
      thrownBy: 'service',
    },
  ],
  handler(input, ctx) {
    const geneSymbol = optionalText(input.geneSymbol)?.toUpperCase(),
      drugName = optionalText(input.drugName),
      drugId = optionalText(input.drugId);
    let selector: GuidelineSelector;
    if (input.by === 'id' && input.guidelineId !== undefined && !geneSymbol && !drugName && !drugId)
      selector = { by: 'id', guidelineId: input.guidelineId };
    else if (
      input.by === 'gene' &&
      geneSymbol &&
      input.guidelineId === undefined &&
      !drugName &&
      !drugId
    )
      selector = { by: 'gene', geneSymbol };
    else if (
      input.by === 'drug' &&
      input.guidelineId === undefined &&
      !geneSymbol &&
      drugId &&
      !drugName
    )
      selector = { by: 'drug', drugId };
    else if (
      input.by === 'drug' &&
      input.guidelineId === undefined &&
      !geneSymbol &&
      drugName &&
      !drugId
    )
      selector = { by: 'drug', drugName };
    else
      throw ctx.fail(
        'invalid_selector',
        'Supply only the selectors required for the chosen by mode.',
      );
    if (input.view !== 'summary' && selector.by !== 'id')
      throw ctx.fail(
        'invalid_selector',
        'Related drugs or pairs views require by=id and guidelineId.',
      );
    const limit = clampLimit(pageLimits.guidelines, input.limit, ctx);
    const paging = { view: input.view, limit: limit.applied, offset: input.offset };
    const effectiveQuery = { ...selector, ...paging };
    return getCpicService().workflow(ctx, async (workflow) => {
      const result = await getGuideline(workflow, selector, paging);
      const pastEnd = emptyPageNotice(result.page, '');
      ctx.enrich({
        effectiveQuery,
        notices: [
          ...(result.found ? [] : [result.guidance]),
          ...(pastEnd ? [pastEnd] : []),
          ...limit.notices,
        ],
        truncated: result.page.nextOffset !== null,
        shown: result.page.returned,
        cap: limit.applied,
      });
      return { ...result, view: input.view, clinicalCaveat } as const;
    });
  },
  format: formatLossless,
});
