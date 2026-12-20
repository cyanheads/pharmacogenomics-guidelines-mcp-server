/** @fileoverview Inspect source gene/result vocabulary and supported input conventions.
 * @module mcp-server/tools/definitions/pgx-list-reference.tool
 */
import { tool, z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import {
  emptyPageNotice,
  GeneResultSchema,
  GeneSchema,
  getCpicService,
  listReference,
  provenanceSchema,
  staticProvenance,
  staticProvenanceSchema,
} from '@/services/cpic/index.js';
import { formatLossless, renderLossless } from '../shared/lossless-renderer.js';
import { capText, clampLimit, limitField, overCapRule, pageLimits } from '../shared/page-limits.js';
import {
  appliedLimitSchema,
  cappedEnrichmentFields,
  offsetSchema,
  optionalText,
  optionalTextSchema,
  pageSchema,
} from '../shared/schemas.js';

const topicSchema = z
  .enum(['genes', 'phenotypes', 'cpic_levels', 'pgx_testing', 'classifications', 'input_formats'])
  .describe(
    'genes lists source gene records; phenotypes requires geneSymbol and lists full gene-result rows; other topics return verified static vocabulary.',
  );
const fields = {
  topic: topicSchema,
  geneSymbol: optionalTextSchema(
    100,
    'Exact gene symbol; required for phenotypes, optional for genes, omit for static topics.',
  ),
};
const referenceSchema = z
  .object({
    value: z.string().describe('Exact source vocabulary label or input format.'),
    meaning: z.string().describe('Meaning or usage guidance.'),
    sourceUrl: z.string().describe('Source vocabulary or interface reference URL.'),
  })
  .describe('Verified static reference entry.');
const levelUrl = 'https://cpicpgx.org/prioritization-of-cpic-guidelines/';
const apiUrl = 'https://api.cpicpgx.org/v1/';
const staticRows = {
  cpic_levels: ['A', 'A/B', 'B', 'B/C', 'C', 'C/D', 'D', 'Retired'].map((value) => ({
    value,
    meaning:
      'Source pair evaluation level; consult the source definitions. A level is not a prescribing recommendation.',
    sourceUrl: levelUrl,
  })),
  pgx_testing: [
    'Actionable PGx',
    'Informative PGx',
    'No Clinical PGx',
    'Testing Recommended',
    'Testing Required',
  ].map((value) => ({
    value,
    meaning:
      'ClinPGx label-annotation testing level, preserved as a source label; not an FDA label supplied by this API.',
    sourceUrl: 'https://www.clinpgx.org/page/drugLabelLegend',
  })),
  classifications: ['Strong', 'Moderate', 'Optional', 'No Recommendation', 'n/a'].map((value) => ({
    value,
    meaning:
      'Source recommendation classification. Preserve this label together with the guideline, population and genetic prerequisites.',
    sourceUrl: 'https://cpicpgx.org/guidelines/',
  })),
  input_formats: [
    {
      value: 'recommendation views',
      meaning:
        'pgx_get_recommendations defaults to view=recommendations. view=test_alerts uses the same selectors to retrieve complete source CDS examples directly, without recommendation or guideline joins. alerts and incompleteAlerts use page and incompletePage independently; items and incompleteMatches remain empty. In both views incompleteDrugs summarizes all withheld rows by drug before paging. missingGenes names omitted genes and missingAlleles names other required HLA alleles. Ordered alerttext, No CDS and n/a are preserved. Missing genetics never become No Result; explicit source No Result rows remain browsable.',
      sourceUrl: apiUrl,
    },
    {
      value: 'geneSymbol',
      meaning:
        'Trim outer whitespace and uppercase the gene symbol; preserve punctuation such as HLA-B.',
      sourceUrl: apiUrl,
    },
    {
      value: 'drugId / drugName',
      meaning:
        'Use the exact drugId returned by pgx_search_pairs. pgx_get_guideline by=drug accepts exactly one drugId or exact case-insensitive drugName; pgx_search_pairs drugName is a literal substring.',
      sourceUrl: apiUrl,
    },
    {
      value: 'RxNorm / ATC',
      meaning:
        'rxnormId accepts digits with an optional RxNorm: prefix. atcId accepts 1–7 letters or digits with an optional ATC: prefix. Short codes match prefixes, including the class itself. Seven-character codes and the NA placeholder match exactly. N excludes NA. Prefixes and ATC letters accept any casing. Outer whitespace is ignored and blank means unset.',
      sourceUrl: apiUrl,
    },
    {
      value: 'guideline selectors',
      meaning:
        'pgx_get_guideline by=id requires guidelineId, by=gene requires geneSymbol, and by=drug requires exactly one drugName or drugId. Omit other-mode selectors. Default view=summary pages complete guideline records with publications and exact related counts. Look for fulltextfile and supplements on each paper, even when its url is null. view=drugs or pairs requires by=id and pages only that collection. Follow page.nextOffset. Ambiguous drug names page candidates instead.',
      sourceUrl: apiUrl,
    },
    {
      value: 'allele and guideline paging',
      meaning: `limit defaults to 25. One call returns at most ${capText(pageLimits.alleles)} alleles or ${capText(pageLimits.guidelines)} guideline rows. ${overCapRule} Nonpositive, fractional or unsafe limits fail before fetching. Allele and guideline pages retain complete rows. Use either name for an exact allele name or nameContains for a case-insensitive literal fragment. Filter by dbsnpId (rs followed by digits, e.g. rs4149056) for definitions with an explicit call, including reference calls. The filter keeps other loci in the same definition. includeDefinitionVariants=true adds definition locations to each allele, plus definitionNotes and definitionChanges for the whole gene. Every page that has alleles returns both lists whole, or a notice names one that could not be retrieved. includePopulationFrequencies=true adds population evidence. Use either or both. Follow page.nextOffset.`,
      sourceUrl: apiUrl,
    },
    {
      value: 'pair, reference and recommendation paging',
      meaning: `One call returns at most ${capText(pageLimits.pairs)} pairs or live reference rows, ${capText(pageLimits.recommendations)} recommendations or alerts, and independently ${capText(pageLimits.incomplete)} incomplete diagnostics. ${overCapRule} Defaults are 25 pairs, 25 live reference rows, 10 recommendations or alerts and 25 incomplete diagnostics. Nonpositive, fractional and unsafe limits fail before fetching. Static reference topics always return complete vocabulary at effective limit 100 and offset 0. Follow matched and incomplete continuation offsets independently.`,
      sourceUrl: apiUrl,
    },
    {
      value: 'source result notation',
      meaning:
        'Source-supported diplotypes include star alleles, HLA allele-specific positive/negative status and non-star sequence names. A matching gene prefix can precede a star allele or a space-separated single non-star name. Copy numbers accept >= for ≥. Gene lookupmethod determines result kinds. PHENOTYPE permits phenotype, ACTIVITY_SCORE permits phenotype or activityScore, and ALLELE_STATUS permits alleleStatus. An alleleStatus prefix must match the gene, ignoring case. A threshold score such as >=3 can match ≥3.0, distinct from 3.0. For score genes, alerts missing a gene’s phenotype can match any source score for that phenotype. Inspect genes and phenotypes topics. Never infer omitted genes or convert a phenotype to a single score.',
      sourceUrl: apiUrl,
    },
    {
      value: 'recommendation selectors',
      meaning:
        'pgx_get_recommendations mode=drug requires one drugName or drugId; result filters are phenotype/activityScore with geneSymbol, or geneResults. mode=genotype requires up to 25 explicit gene/diplotype entries. PGX_LARGE_GENE_PANELS=false limits both gene maps to 10 entries. mode=results requires geneResults or geneSymbol with phenotype/activityScore. Genotype/results optionally accept one drug selector. The population filter matches a whole label ignoring case and outer whitespace. Follow page.nextOffset and incompletePage.nextOffset independently. Omit fields belonging to other modes.',
      sourceUrl: apiUrl,
    },
    {
      value: 'source lookup workflow',
      meaning:
        'Call pgx_list_reference for genes and gene-specific phenotypes, pgx_search_pairs for evaluated pairs and identifiers, and pgx_get_guideline for coverage. Inspect allele evidence with pgx_search_alleles, translate supported notation with pgx_lookup_diplotype, then use pgx_get_recommendations to browse or match explicit results. Pair evaluation does not establish a prescribing recommendation; missing genes are never assumed normal or negative.',
      sourceUrl: apiUrl,
    },
  ],
};
/** List live reference rows or verified static vocabulary without a fictitious fetch. */
export const pgxListReference = tool('pgx_list_reference', {
  title: 'List pharmacogenomics reference values',
  description:
    'Inspect gene symbols, gene-specific source results, CPIC levels, ClinPGx testing labels, recommendation classifications and input formats. phenotypes requires geneSymbol and preserves distinct activity-score rows, frequencies and consultation text. Live genes/phenotypes support paging; static topics return their complete vocabulary without upstream requests. Use returned values in subsequent discovery, diplotype and recommendation calls.',
  annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: true },
  input: z.object({ ...fields, limit: limitField(pageLimits.references), offset: offsetSchema }),
  output: z.object({
    items: z
      .array(
        z
          .union([GeneSchema, GeneResultSchema, referenceSchema])
          .describe('Gene, gene result, or static reference entry.'),
      )
      .describe('Full live gene/result rows or complete static vocabulary entries.'),
    page: pageSchema,
    provenance: z
      .union([provenanceSchema, staticProvenanceSchema])
      .describe('Live access provenance or static verification provenance.'),
  }),
  enrichment: {
    effectiveQuery: z
      .object({ ...fields, limit: appliedLimitSchema, offset: offsetSchema })
      .describe('Normalized topic, gene selector and effective paging.'),
    ...cappedEnrichmentFields,
  },
  enrichmentTrailer: {
    effectiveQuery: { render: (v) => renderLossless(v, 'effectiveQuery') },
    notices: { render: (v) => renderLossless(v, 'notices') },
  },
  errors: [
    {
      reason: 'invalid_selector',
      code: JsonRpcErrorCode.ValidationError,
      when: 'phenotypes lacks a gene, a static topic receives a gene selector, or geneSymbol contains U+0000.',
      recovery:
        'Call pgx_list_reference with topic input_formats, then retry this tool with only the selectors required for the chosen mode.',
    },
    {
      reason: 'query_too_broad',
      code: JsonRpcErrorCode.ValidationError,
      when: 'The workflow work budget is exceeded.',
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
  async handler(input, ctx) {
    const geneSymbol = optionalText(input.geneSymbol)?.toUpperCase();
    const live = input.topic === 'genes' || input.topic === 'phenotypes';
    if ((input.topic === 'phenotypes' && !geneSymbol) || (!live && geneSymbol))
      throw ctx.fail(
        'invalid_selector',
        'phenotypes requires geneSymbol; static topics do not accept a gene selector.',
      );
    if (input.topic === 'genes' || input.topic === 'phenotypes') {
      const limit = clampLimit(pageLimits.references, input.limit, ctx);
      const query = {
        topic: input.topic,
        ...(geneSymbol ? { geneSymbol } : {}),
        limit: limit.applied,
        offset: input.offset,
      };
      const result = await getCpicService().workflow(ctx, (workflow) =>
        listReference(workflow, query),
      );
      ctx.enrich({
        effectiveQuery: query,
        notices: [
          ...limit.notices,
          ...(result.items.length
            ? []
            : [
                emptyPageNotice(
                  result.page,
                  'No reference rows matched. Call pgx_list_reference with topic genes without a gene filter to inspect available coverage.',
                ),
              ]),
        ],
        truncated: result.page.nextOffset !== null,
        shown: result.items.length,
        cap: query.limit,
      });
      return result;
    }
    const items = staticRows[input.topic];
    const provenance = staticProvenance(
      input.topic === 'input_formats' ? '2026-12-20' : '2026-10-19',
    );
    const page = {
      limit: 100,
      offset: 0,
      returned: items.length,
      total: items.length,
      nextOffset: null,
    };
    ctx.enrich({
      effectiveQuery: { topic: input.topic, limit: 100, offset: 0 },
      notices: [
        `Static vocabulary verified ${provenance.verificationDate}; no upstream request was made.`,
      ],
      truncated: false,
      shown: items.length,
      cap: 100,
    });
    return { items, page, provenance };
  },
  format: formatLossless,
});
