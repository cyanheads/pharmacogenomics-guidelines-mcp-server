/**
 * @fileoverview Retrieve complete allele function and population-frequency evidence.
 * @module mcp-server/tools/definitions/search-alleles
 */
import { tool, z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import {
  AlleleSchema,
  ChangeLogSchema,
  DefinitionVariantsSchema,
  emptyPageNotice,
  FileNoteSchema,
  getCpicService,
  PopulationFrequencySchema,
  provenanceSchema,
  rejectNul,
  searchAlleles,
} from '@/services/cpic/index.js';
import { formatLossless, losslessEnrichmentTrailers } from '../shared/lossless-renderer.js';
import { clampLimit, limitField, pageLimits } from '../shared/page-limits.js';
import {
  appliedLimitSchema,
  cappedEnrichmentFields,
  geneSymbolSchema,
  offsetSchema,
  optionalText,
  optionalTextSchema,
  pageSchema,
} from '../shared/schemas.js';

const effectiveQuerySchema = z
  .object({
    geneSymbol: z.string().describe('Normalized exact gene symbol.'),
    dbsnpId: z.string().optional().describe('Exact dbSNP identifier with lowercase rs prefix.'),
    name: z
      .string()
      .optional()
      .describe('Effective allele name after gene-prefix or copy-number normalization.'),
    nameContains: z
      .string()
      .optional()
      .describe('Effective literal fragment after copy-number normalization.'),
    clinicalFunctionalStatus: z
      .string()
      .optional()
      .describe('Trimmed case-insensitive literal clinical functional status.'),
    includeDefinitionVariants: z
      .boolean()
      .describe('Whether defining variant rows were requested.'),
    includePopulationFrequencies: z
      .boolean()
      .describe('Whether complete population-frequency evidence was requested.'),
    limit: appliedLimitSchema,
    offset: offsetSchema,
  })
  .describe('Effective allele selectors and page bounds.');
/** Search source alleles with optional definition variants and population frequencies. */
export const searchAllelesTool = tool('pgx_search_alleles', {
  title: 'Search alleles',
  description:
    'Inspect CPIC allele function and evidence for geneSymbol. Use name for an exact match or nameContains for a case-insensitive literal fragment such as *2A in DPYD. Only name retries a matching gene-prefixed star allele without its prefix. Filter by exact clinicalFunctionalStatus in any casing. Use dbsnpId to find definitions with an explicit call at a locus, including reference and ambiguity codes. Request definition variants or population frequencies independently. Definition variants come with the gene’s complete CPIC definition notes and change history, which can qualify a variant, for example as a proxy for another. Definitions describe source alleles and cannot interpret patient variants. Frequencies are fractions. Inferred frequencies are not observations and do not establish individual risk. Discover genes with pgx_list_reference and continue with page.nextOffset.',
  annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: true },
  input: z.object({
    geneSymbol: geneSymbolSchema,
    dbsnpId: z
      .string()
      .optional()
      .describe(
        'Exact rsID such as rs4149056, case-insensitive. Blank means unset. With includeDefinitionVariants, all calls on each matching allele are returned.',
      ),
    name: optionalTextSchema(
      500,
      'Exact source allele name. Copy numbers accept >= for ≥ after a miss. Omit when using nameContains. Blank means unset.',
    ),
    nameContains: optionalTextSchema(
      500,
      'Case-insensitive literal substring of the source allele name. Use >= for ≥ in copy numbers. Omit when using name. Blank means unset.',
    ),
    clinicalFunctionalStatus: optionalTextSchema(
      100,
      'Case-insensitive literal source clinical functional status; blank means unset.',
    ),
    includeDefinitionVariants: z
      .boolean()
      .default(false)
      .describe(
        'Include CPIC definition variants with available rsIDs and sequence locations, plus the gene’s definition notes and change history.',
      ),
    includePopulationFrequencies: z
      .boolean()
      .default(false)
      .describe('Join complete population-frequency evidence for the returned alleles.'),
    limit: limitField(pageLimits.alleles),
    offset: offsetSchema,
  }),
  output: z.object({
    items: z
      .array(
        AlleleSchema.extend({
          definitionVariants: DefinitionVariantsSchema,
          populationFrequencies: z
            .array(PopulationFrequencySchema)
            .optional()
            .describe(
              'Complete matching population-frequency rows when requested; empty when unavailable.',
            ),
        }).describe('Source allele with optional definition variants and population frequencies.'),
      )
      .describe('Complete source alleles, embedded definitions and requested evidence.'),
    definitionNotes: z
      .array(FileNoteSchema)
      .optional()
      .describe(
        'Every CPIC allele-definition note for the whole gene, in source order. An entry need not apply to any allele on this page. Returned when definition variants are requested and the page has alleles; empty when CPIC has none. A notice reports when they could not be retrieved.',
      ),
    definitionChanges: z
      .array(ChangeLogSchema)
      .optional()
      .describe(
        'Every CPIC allele-definition change for the whole gene, newest date first. An entry need not apply to any allele on this page. Returned when definition variants are requested and the page has alleles; empty when CPIC has none. A notice reports when they could not be retrieved.',
      ),
    page: pageSchema,
    provenance: provenanceSchema,
  }),
  enrichment: { effectiveQuery: effectiveQuerySchema, ...cappedEnrichmentFields },
  enrichmentTrailer: losslessEnrichmentTrailers,
  errors: [
    {
      reason: 'invalid_selector',
      code: JsonRpcErrorCode.ValidationError,
      when: 'geneSymbol is blank, both name and nameContains are set, dbsnpId is malformed, or a text selector contains U+0000.',
      recovery:
        'Supply a nonblank geneSymbol and at most one of name or nameContains. For dbsnpId use rs followed by digits. See pgx_list_reference topic input_formats.',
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
  handler(input, ctx) {
    const geneSymbol = input.geneSymbol.trim().toUpperCase();
    if (!geneSymbol) throw ctx.fail('invalid_selector');
    const name = optionalText(input.name);
    const nameContains = optionalText(input.nameContains);
    if (name !== undefined && nameContains !== undefined)
      throw ctx.fail('invalid_selector', 'Choose either name or nameContains.');
    const clinicalFunctionalStatus = optionalText(input.clinicalFunctionalStatus);
    const dbsnpId = optionalText(input.dbsnpId)?.toLowerCase();
    if (dbsnpId !== undefined) {
      rejectNul('allele', 'dbsnpId', dbsnpId);
      if (!/^rs[0-9]+$/.test(dbsnpId))
        throw ctx.fail('invalid_selector', 'Expected a dbsnpId such as rs4149056.');
    }
    const limit = clampLimit(pageLimits.alleles, input.limit, ctx);
    const effectiveQuery = {
      geneSymbol,
      ...(name !== undefined && { name }),
      ...(nameContains !== undefined && { nameContains }),
      ...(clinicalFunctionalStatus !== undefined && { clinicalFunctionalStatus }),
      ...(dbsnpId !== undefined && { dbsnpId }),
      includeDefinitionVariants: input.includeDefinitionVariants,
      includePopulationFrequencies: input.includePopulationFrequencies,
      limit: limit.applied,
      offset: input.offset,
    };
    return getCpicService().workflow(ctx, async (workflow) => {
      const { effectiveName, effectiveNameContains, ...result } = await searchAlleles(
        workflow,
        effectiveQuery,
      );
      if (effectiveName !== undefined) effectiveQuery.name = effectiveName;
      if (effectiveNameContains !== undefined) effectiveQuery.nameContains = effectiveNameContains;
      const suppliedFilters = [
        'name',
        'nameContains',
        'clinicalFunctionalStatus',
        'dbsnpId',
      ].filter((key) => Object.hasOwn(effectiveQuery, key));
      const notices = result.items.length
        ? []
        : [
            emptyPageNotice(
              result.page,
              `No alleles matched. Call pgx_list_reference with topic genes to check gene coverage${suppliedFilters.length ? `, or remove the supplied ${suppliedFilters.join(' and ')} filter${suppliedFilters.length > 1 ? 's' : ''} in pgx_search_alleles` : ''}.`,
            ),
          ];
      if (input.includeDefinitionVariants && result.items.length) {
        if (!('definitionNotes' in result))
          notices.push('CPIC definition notes could not be retrieved during this call.');
        if (!('definitionChanges' in result))
          notices.push('CPIC definition changes could not be retrieved during this call.');
      }
      ctx.enrich({
        effectiveQuery,
        notices: [...notices, ...limit.notices],
        truncated: result.page.nextOffset !== null,
        shown: result.page.returned,
        cap: effectiveQuery.limit,
      });
      return result;
    });
  },
  format: formatLossless,
});
