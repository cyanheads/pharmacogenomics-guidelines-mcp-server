/**
 * @fileoverview Browse source recommendations or match explicitly supplied genetic results.
 * @module mcp-server/tools/definitions/get-recommendations
 */
import { tool, z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { createCounter } from '@cyanheads/mcp-ts-core/utils';
import { getServerConfig } from '@/config/server-config.js';
import {
  containsNul,
  DiplotypeSchema,
  type ExplicitGeneResult,
  getCpicService,
  getRecommendations,
  provenanceSchema,
  type RecommendationQuery,
  RecommendationSchema,
  TestAlertSchema,
} from '@/services/cpic/index.js';
import { formatLossless, renderLossless } from '../shared/lossless-renderer.js';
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

const largePanels = createCounter(
  'pgx.large_gene_panels',
  'Accepted gene maps above ten entries',
  '{panels}',
);

const resultValue = z
  .string()
  .min(1)
  .max(500)
  .describe('Source result or activity-score string. Outer whitespace is ignored.');
const geneResultSchema = z
  .discriminatedUnion('kind', [
    z.strictObject({
      kind: z
        .literal('phenotype')
        .describe('Match the source phenotype, retaining every matching score.'),
      value: resultValue,
    }),
    z.strictObject({
      kind: z
        .literal('activityScore')
        .describe(
          'Match a source activity score by decimal equivalence. For a unique ≥ threshold, >=3 and ≥3 match ≥3.0 but never 3.0.',
        ),
      value: resultValue,
    }),
    z.strictObject({
      kind: z
        .literal('alleleStatus')
        .describe(
          'Match one named allele status. A matching gene prefix accepts any case and optional whitespace before *.',
        ),
      value: resultValue,
    }),
  ])
  .describe(
    'Source gene semantics determine allowed kinds: PHENOTYPE permits phenotype; ACTIVITY_SCORE permits phenotype or activityScore; ALLELE_STATUS permits alleleStatus. Kinds are never converted.',
  );
const inputSchema = z.object({
  view: z
    .enum(['recommendations', 'test_alerts'])
    .optional()
    .describe(
      'Select source recommendations (default) or example CDS test alerts with the same selectors and independent paging.',
    ),
  mode: z
    .enum(['drug', 'genotype', 'results'])
    .describe(
      'drug requires one drugName or drugId; genotype requires genotype; results requires geneResults or geneSymbol with phenotype/activityScore. Genotype/results optionally accept one drug selector.',
    ),
  drugName: optionalTextSchema(
    200,
    'Exact case-insensitive drug name; obtain names with pgx_search_pairs. Blank means unset.',
  ),
  drugId: drugIdSchema,
  geneSymbol: optionalTextSchema(
    100,
    'Gene for a scalar result or exploratory gene filter. Required for a scalar result when the drug has multiple genes.',
  ),
  phenotype: optionalTextSchema(
    500,
    'Source phenotype for geneSymbol; inspect pgx_list_reference topic phenotypes. Excludes activityScore and geneResults.',
  ),
  activityScore: z
    .union([
      z
        .string()
        .max(500)
        .describe(
          'Source decimal or label. For a unique ≥ threshold, >=3 and ≥3 match ≥3.0 but never 3.0. Blank means unset.',
        ),
      z.number().describe('A supplied numeric source score; no score is calculated.'),
    ])
    .optional()
    .describe('Source activity score for geneSymbol; excludes phenotype and geneResults.'),
  geneResults: z
    .record(
      z.string().min(1).max(100).describe('Gene symbol, normalized to uppercase.'),
      geneResultSchema,
    )
    .optional()
    .describe(
      'Explicit results for 1–25 genes (10 when large panels are disabled); excludes scalar geneSymbol, phenotype, activityScore and genotype.',
    ),
  genotype: z
    .record(
      z.string().min(1).max(100).describe('Gene symbol, normalized to uppercase.'),
      z
        .string()
        .min(1)
        .max(500)
        .describe(
          'Source diplotype or named allele status. Copy numbers accept >= for ≥. Separate a leading gene symbol from non-star notation with whitespace.',
        ),
    )
    .optional()
    .describe(
      'Required in genotype mode: up to 25 explicit gene/diplotype entries. Every entry must resolve uniquely before lookup.',
    ),
  population: optionalTextSchema(
    200,
    'Whole source population label, ignoring case and outer whitespace. All matching rows are retained.',
  ),
  limit: limitField(pageLimits.recommendations),
  offset: offsetSchema,
  incompleteLimit: limitField(pageLimits.incomplete),
  incompleteOffset: z
    .number()
    .int()
    .min(0)
    .max(Number.MAX_SAFE_INTEGER)
    .default(0)
    .describe(
      'Independent zero-based incomplete diagnostic offset; follow incompletePage.nextOffset.',
    ),
});
const resolutionSchema = z
  .object({
    found: z.boolean().describe('Whether source diplotype rows were found.'),
    geneSymbol: z.string().describe('Normalized supplied gene symbol.'),
    inputDiplotype: z.string().describe('Trimmed caller notation.'),
    matchedDiplotype: z.string().nullable().describe('Source notation that matched, or null.'),
    records: z
      .array(DiplotypeSchema)
      .describe('Every source match; more than one remains ambiguous.'),
    guidance: z.string().describe('Recovery guidance for an unresolved or ambiguous genotype.'),
  })
  .describe('Source resolution of one explicitly supplied genotype.');

const incompleteRequirements = {
  drugName: z.string().optional().describe('Exact source drug name when available.'),
  missingGenes: z
    .array(z.string().describe('An explicitly required gene.'))
    .describe('Required genes that were omitted; no default result is assumed.'),
  missingAlleles: z
    .array(
      z
        .object({
          geneSymbol: z.string().describe('Source HLA gene symbol.'),
          allele: z.string().describe('Named HLA allele whose status is required.'),
        })
        .describe('One unresolved allele-specific requirement.'),
    )
    .optional()
    .describe('Required HLA allele statuses left unknown by results for other alleles.'),
};

/** Retrieve complete source records only after all matched genetic prerequisites are explicit. */
export const getRecommendationsTool = tool('pgx_get_recommendations', {
  title: 'Get recommendations',
  description:
    'Browse CPIC recommendations in drug mode with one exact drugName or drugId. Match across drugs in results mode with geneResults or geneSymbol plus phenotype/activityScore, or genotype mode with up to 25 uniquely resolved gene/diplotype entries. Both matching modes accept an optional drug. Optional view=test_alerts selects complete example CDS alerts instead of recommendations; default view=recommendations. Alert records retain ordered alerttext, No CDS and n/a. Use pgx_list_reference topic phenotypes for source values. Every matched prerequisite must be explicit; omitted results are never normal, negative or No Result. Preserve populations, scores, classifications and source text. Read incompleteDrugs for missing prerequisites across all withheld rows. Follow page.nextOffset and incompletePage.nextOffset independently for complete records and per-row diagnostics; consult source guidelines before clinical use.',
  annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: true },
  input: inputSchema,
  output: z.object({
    status: z
      .enum(['exploratory', 'matched', 'no_match', 'incomplete', 'unresolved'])
      .describe(
        'Exploratory browsing, complete genetic match, no match, missing prerequisites, or unresolved genotype.',
      ),
    items: z
      .array(RecommendationSchema)
      .describe(
        'Complete source records; matched rows have every required gene result explicitly supplied.',
      ),
    alerts: z
      .array(
        TestAlertSchema.extend({
          drugName: z
            .string()
            .optional()
            .describe(
              'Name from the CPIC drug record with this drugid, added to the source alert. Absent when drugid is null or has no drug record, or when a notice reports that names could not be retrieved.',
            ),
        }).describe(
          'Source example test alert with its drug name; distinct from prescribing recommendations.',
        ),
      )
      .optional()
      .describe(
        'Complete source alerts in test_alerts view only; recommendation items remain empty.',
      ),
    incompleteAlerts: z
      .array(
        z
          .object({
            testAlertId: z.number().int().describe('Source test-alert identifier.'),
            drugId: z.string().nullable().describe('Source drug identifier, or null.'),
            ...incompleteRequirements,
          })
          .describe('Unmatched alert requiring additional explicit results.'),
      )
      .optional()
      .describe('Independently paged incomplete alerts in test_alerts view only.'),
    incompleteMatches: z
      .array(
        z
          .object({
            recommendationId: z.number().int().describe('Source recommendation identifier.'),
            drugId: z.string().nullable().describe('Source drug identifier, or null.'),
            ...incompleteRequirements,
          })
          .describe('Recommendation requiring additional explicit gene results.'),
      )
      .describe(
        'Reference possibilities requiring additional results; never matched prescribing advice.',
      ),
    incompleteDrugs: z
      .array(
        z
          .object({
            drugId: z.string().describe('Exact source drug identifier.'),
            ...incompleteRequirements,
            rowCount: z
              .number()
              .int()
              .positive()
              .describe('Number of withheld rows for this drug.'),
          })
          .describe('Summary of withheld rows for one drug.'),
      )
      .describe('Unpaged union of missing prerequisites by drug across the selected view.'),
    geneResolutions: z
      .array(resolutionSchema)
      .describe('Per-gene genotype diagnostics, including ambiguity and source records.'),
    page: pageSchema,
    incompletePage: pageSchema.describe(
      'Independent page of incomplete prerequisite diagnostics; totals computed before either page.',
    ),
    clinicalCaveat: z.string().describe('Source limitations and required clinical qualification.'),
    provenance: provenanceSchema,
  }),
  enrichment: {
    effectiveQuery: inputSchema
      .extend({ limit: appliedLimitSchema, incompleteLimit: appliedLimitSchema })
      .describe('Normalized selectors and applied page bounds.'),
    ...cappedEnrichmentFields,
  },
  enrichmentTrailer: {
    effectiveQuery: { render: (value) => renderLossless(value, '$.effectiveQuery') },
    notices: { render: (value) => renderLossless(value, '$.notices') },
  },
  errors: [
    {
      reason: 'invalid_selector',
      code: JsonRpcErrorCode.ValidationError,
      when: 'Selectors are missing, conflicting, blank or mixed between modes, or one that CPIC would receive contains U+0000.',
      recovery:
        'Call pgx_list_reference with topic input_formats, then retry this tool with only the selectors required for the chosen mode.',
    },
    {
      reason: 'gene_required',
      code: JsonRpcErrorCode.ValidationError,
      thrownBy: 'service',
      when: 'A scalar result has no geneSymbol and the drug has rows for several genes.',
      recovery:
        'Call pgx_list_reference with topic phenotypes for a gene listed in the error, then retry pgx_get_recommendations with geneSymbol or geneResults.',
    },
    {
      reason: 'ambiguous_drug',
      code: JsonRpcErrorCode.ValidationError,
      thrownBy: 'service',
      when: 'An exact drug name identifies several drug records.',
      recovery:
        'Retry pgx_get_recommendations with one candidate drugid as drugId, and omit drugName.',
    },
    {
      reason: 'unsupported_gene_result',
      code: JsonRpcErrorCode.ValidationError,
      thrownBy: 'service',
      when: 'A supplied result kind is incompatible with source gene semantics, or its value is unsupported or ambiguous.',
      recovery:
        'Call pgx_list_reference with topic genes to inspect lookupmethod and topic phenotypes for source values; retry with a compatible result kind and value.',
    },
    {
      reason: 'query_too_broad',
      code: JsonRpcErrorCode.ValidationError,
      thrownBy: 'service',
      when: 'An internal bounded scan or attempt budget is exceeded.',
      recovery:
        'Narrow a supported gene, drug, or allele selector in this tool; call pgx_list_reference with topic input_formats for selectors. If the lookup is already specific, report the bounded lookup failure with its request ID.',
    },
    {
      reason: 'upstream_query_rejected',
      code: JsonRpcErrorCode.InvalidParams,
      thrownBy: 'service',
      when: 'CPIC rejects the generated query.',
      recovery:
        'Call pgx_list_reference with topic input_formats to verify selectors; report this failure if the documented call remains rejected.',
    },
    {
      reason: 'upstream_rate_limited',
      code: JsonRpcErrorCode.RateLimited,
      thrownBy: 'service',
      retryable: true,
      when: 'CPIC rate limits requests.',
      recovery:
        'Wait for retryAfter when present, then retry the same pgx tool call without concurrent requests.',
    },
    {
      reason: 'upstream_unavailable',
      code: JsonRpcErrorCode.ServiceUnavailable,
      thrownBy: 'service',
      retryable: true,
      when: 'The source is unavailable or returns maintenance HTML.',
      recovery:
        'Retry the same pgx tool call later; use the returned guideline URL directly if already available.',
    },
  ],
  async handler(input, ctx) {
    function normalizeMap<T>(
      map: Record<string, T> | undefined,
      name: 'genotype' | 'geneResults',
      normalize: (value: T, index: number) => T,
    ): Record<string, T> | undefined {
      if (map === undefined) return undefined;
      const entries = Object.entries(map);
      const limit = getServerConfig().largeGenePanels ? 25 : 10;
      if (entries.length < 1 || entries.length > limit)
        throw ctx.fail(
          'invalid_selector',
          `${name} has ${entries.length} entries; supply 1–${limit}.`,
        );
      const normalized: Record<string, T> = Object.create(null);
      for (const [index, [key, value]] of entries.entries()) {
        const gene = key.trim().toUpperCase();
        if (!gene)
          throw ctx.fail('invalid_selector', `${name} entry ${index + 1} has a blank gene key.`);
        if (containsNul([key, value]))
          throw ctx.fail(
            'invalid_selector',
            `${name} entry ${index + 1} contains U+0000. Remove it and retry.`,
          );
        if (Object.hasOwn(normalized, gene))
          throw ctx.fail(
            'invalid_selector',
            `${name} entry ${index + 1} duplicates a gene after normalization.`,
          );
        normalized[gene] = normalize(value, index);
      }
      return normalized;
    }
    const drugName = optionalText(input.drugName),
      drugId = optionalText(input.drugId);
    const geneSymbol = optionalText(input.geneSymbol)?.toUpperCase(),
      phenotype = optionalText(input.phenotype);
    const activityScore = optionalText(
      input.activityScore === undefined ? undefined : String(input.activityScore),
    );
    const population = optionalText(input.population);
    const genotype = normalizeMap(input.genotype, 'genotype', (value, index) => {
      const result = value.trim();
      if (!result)
        throw ctx.fail('invalid_selector', `genotype entry ${index + 1} has a blank diplotype.`);
      return result;
    });
    const geneResults = normalizeMap<ExplicitGeneResult>(
      input.geneResults,
      'geneResults',
      (result, index) => {
        const value = result.value.trim();
        if (!value)
          throw ctx.fail(
            'invalid_selector',
            `geneResults entry ${index + 1} (${result.kind}) has a blank value.`,
          );
        return { ...result, value };
      },
    );
    if (drugName !== undefined && drugId !== undefined)
      throw ctx.fail('invalid_selector', 'drugName and drugId are mutually exclusive.');
    if (phenotype !== undefined && activityScore !== undefined)
      throw ctx.fail('invalid_selector', 'phenotype and activityScore are mutually exclusive.');
    if (
      geneResults !== undefined &&
      (geneSymbol !== undefined || phenotype !== undefined || activityScore !== undefined)
    )
      throw ctx.fail(
        'invalid_selector',
        'geneResults excludes geneSymbol, phenotype and activityScore.',
      );
    if (input.mode === 'drug' && genotype !== undefined)
      throw ctx.fail('invalid_selector', 'Drug mode excludes genotype.');
    if (input.mode === 'drug' && drugName === undefined && drugId === undefined)
      throw ctx.fail('invalid_selector', 'Drug mode requires one drugName or drugId.');
    if (input.mode === 'genotype' && genotype === undefined)
      throw ctx.fail('invalid_selector', 'Genotype mode requires a genotype map.');
    if (
      input.mode === 'genotype' &&
      (geneSymbol !== undefined ||
        phenotype !== undefined ||
        activityScore !== undefined ||
        geneResults !== undefined)
    )
      throw ctx.fail(
        'invalid_selector',
        'Genotype mode excludes geneSymbol, phenotype, activityScore and geneResults.',
      );
    if (input.mode === 'results' && genotype !== undefined)
      throw ctx.fail('invalid_selector', 'Results mode excludes genotype.');
    if (
      input.mode === 'results' &&
      geneResults === undefined &&
      (geneSymbol === undefined || (phenotype === undefined && activityScore === undefined))
    )
      throw ctx.fail(
        'invalid_selector',
        'Results mode requires geneResults or geneSymbol with one phenotype or activityScore.',
      );
    const mapName = genotype ? 'genotype' : 'geneResults';
    const panel = genotype ?? geneResults;
    const entryCount = panel ? Object.keys(panel).length : 0;
    if (entryCount > 10) {
      const dimensions = { mapName, entryCount };
      ctx.log.info('Accepted large gene panel', dimensions);
      largePanels.add(1, dimensions);
    }
    const limit = clampLimit(pageLimits.recommendations, input.limit, ctx);
    const incompleteLimit = clampLimit(pageLimits.incomplete, input.incompleteLimit, ctx);
    const effectiveQuery: RecommendationQuery = {
      mode: input.mode,
      ...(input.view !== undefined && { view: input.view }),
      limit: limit.applied,
      offset: input.offset,
      incompleteLimit: incompleteLimit.applied,
      incompleteOffset: input.incompleteOffset,
      ...(drugName !== undefined && { drugName }),
      ...(drugId !== undefined && { drugId }),
      ...(geneSymbol !== undefined && { geneSymbol }),
      ...(phenotype !== undefined && { phenotype }),
      ...(activityScore !== undefined && { activityScore }),
      ...(population !== undefined && { population }),
      ...(genotype !== undefined && { genotype }),
      ...(geneResults !== undefined && { geneResults }),
    };
    const { notices, ...result } = await getCpicService().workflow(ctx, (workflow) =>
      getRecommendations(workflow, effectiveQuery),
    );
    ctx.enrich({
      effectiveQuery,
      notices: [...notices, ...limit.notices, ...incompleteLimit.notices],
      truncated: result.page.nextOffset !== null,
      shown: result.page.returned,
      cap: effectiveQuery.limit,
    });
    return result;
  },
  format: formatLossless,
});
