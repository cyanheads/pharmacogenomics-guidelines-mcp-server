/**
 * @fileoverview Fixed-host CPIC queries with literal PostgREST filter encoding.
 * @module services/cpic/query
 */
import { validationError } from '@cyanheads/mcp-ts-core/errors';
import type { CpicEndpoint, DiplotypeKey } from './records.js';

/** Only these source columns may be filtered by the client. */
export const endpointColumns = {
  pair_view: [
    'pairid',
    'drugid',
    'drugname',
    'genesymbol',
    'guidelineurl',
    'cpiclevel',
    'provisional',
    'pgxtesting',
    'usedforrecommendation',
  ],
  drug: ['drugid', 'name', 'rxnormid', 'atcid', 'guidelineid'],
  guideline: ['id', 'genes', 'url'],
  gene: ['symbol'],
  gene_result: ['id', 'genesymbol', 'result', 'activityscore'],
  diplotype: ['genesymbol', 'diplotype'],
  recommendation: [
    'id',
    'lookupkey',
    'lookupkey->>HLA-A',
    'lookupkey->>HLA-B',
    'drugid',
    'guidelineid',
    'phenotypes',
    'activityscore',
    'allelestatus',
    'population',
  ],
  test_alert: [
    'id',
    'drugid',
    'phenotype',
    'lookupkey',
    'lookupkey->>HLA-A',
    'lookupkey->>HLA-B',
    'activityscore',
    'allelestatus',
    'population',
  ],
  allele: ['id', 'genesymbol', 'name', 'clinicalfunctionalstatus'],
  population_frequency_view: ['genesymbol', 'name'],
  file_note: ['entityid', 'type'],
  change_log: ['entityid', 'type'],
  'rpc/recommendation_lookup': ['recommendationid'],
} as const satisfies Record<CpicEndpoint, readonly string[]>;
const orders: Record<CpicEndpoint, string> = {
  pair_view: 'pairid.asc',
  drug: 'drugid.asc',
  guideline: 'id.asc',
  gene: 'symbol.asc',
  gene_result: 'id.asc',
  diplotype: 'genesymbol.asc,diplotype.asc',
  recommendation: 'id.asc',
  test_alert: 'id.asc',
  allele: 'id.asc',
  population_frequency_view: 'genesymbol.asc,name.asc,population_group.asc',
  file_note: 'ordinal.asc',
  // Change-log rows have no ID. Date and note together are unique within a gene and type.
  change_log: 'date.desc,note.asc',
  'rpc/recommendation_lookup': 'recommendationid.asc',
};
/** Safe literal operations; never a caller-supplied PostgREST expression. */
export type CpicFilter = { column: string } & (
  | { operator: 'eq' | 'neq'; value: string | number | boolean }
  | { operator: 'substring' | 'iexact'; value: string }
  | { operator: 'in'; value: readonly (string | number)[] }
  | { operator: 'contains'; value: readonly string[] | Record<string, string> }
  | { operator: 'isNotNull'; column: 'lookupkey->>HLA-A' | 'lookupkey->>HLA-B' | 'atcid' }
);
const projections = {
  atc: { endpoint: 'drug', select: 'drugid,name,atcid' },
  publications: {
    endpoint: 'guideline',
    select:
      '*,publications:publication(id,title,year,month,journal,pmid,pmcid,doi,url,fulltextfile,version,supplements:publication_supplement(id,description,url,version))',
  },
  definitionVariants: {
    endpoint: 'allele',
    select: '*,allele_definition(*,allele_location_value(*,sequence_location(*)))',
  },
} as const;

/** Internal query arguments; the endpoint fixes select and stable ordering. */
export interface CpicQuery {
  alertPhenotype?: { gene: string; phenotype: string; scores: readonly string[] };
  dbsnpId?: string;
  diplotypeLookup?: DiplotypeKey;
  filters?: readonly CpicFilter[];
  limit?: number;
  offset?: number;
  projection?: keyof typeof projections;
}

/** Most rows one page holds. Its request asks for one more, to see whether another page follows. */
export const maxPageRows = 1000;

const nul = String.fromCharCode(0);
/** Whether any string in a selector contains U+0000, including list elements and map keys. */
export function containsNul(value: unknown): boolean {
  if (typeof value === 'string') return value.includes(nul);
  return (
    typeof value === 'object' &&
    value !== null &&
    Object.entries(value).some(([key, nested]) => containsNul(key) || containsNul(nested))
  );
}
/**
 * Refuse U+0000 in a raw operand. CPIC compares most filters only up to that character, so a
 * shortened selector can match another record. JSON operands escape it before URL encoding, which
 * hides it in the finished URL.
 */
export function rejectNul(endpoint: CpicEndpoint, column: string, value: unknown): void {
  if (containsNul(value))
    throw validationError(
      `The ${endpoint}.${column} selector contains U+0000. Remove it and retry.`,
      { reason: 'invalid_selector', retryable: false },
    );
}

/** Quote a PostgREST list/array element, escaping quotation and backslash. */
export function quoteLiteral(value: string): string {
  return `"${value.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
}
/** Escape PostgreSQL regex syntax so imatch treats input as literal text. */
export function literalPattern(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}
function expression(filter: CpicFilter): string {
  switch (filter.operator) {
    case 'eq':
    case 'neq':
      return `${filter.operator}.${filter.value}`;
    case 'substring':
      return `imatch.${literalPattern(filter.value)}`;
    case 'iexact':
      return `imatch.^${literalPattern(filter.value)}$`;
    case 'in':
      return `in.(${filter.value.map((value) => (typeof value === 'string' ? quoteLiteral(value) : value)).join(',')})`;
    case 'contains':
      return `cs.${Array.isArray(filter.value) ? `{${filter.value.map(quoteLiteral).join(',')}}` : JSON.stringify(filter.value)}`;
    case 'isNotNull':
      return 'not.is.null';
  }
}

/** Build one GET URL; no host, path, selection, ordering or raw-filter override. */
export function buildCpicUrl(endpoint: CpicEndpoint, query: CpicQuery = {}): string {
  const limit = query.limit ?? 25;
  const offset = query.offset ?? 0;
  if (
    !Number.isSafeInteger(limit) ||
    limit < 1 ||
    limit > maxPageRows + 1 ||
    !Number.isSafeInteger(offset) ||
    offset < 0
  ) {
    throw validationError('Invalid CPIC page bounds.', {
      reason: 'invalid_selector',
      retryable: false,
    });
  }
  const url = new URL(endpoint, 'https://api.cpicpgx.org/v1/');
  const projection = query.projection && projections[query.projection];
  if (
    (projection && endpoint !== projection.endpoint) ||
    (query.dbsnpId !== undefined && endpoint !== 'allele') ||
    (query.alertPhenotype && endpoint !== 'test_alert')
  ) {
    throw validationError('Unsupported CPIC query for this endpoint.', {
      reason: 'invalid_selector',
      retryable: false,
    });
  }
  const select =
    endpoint === 'recommendation'
      ? '*,guideline(*),drug(*)'
      : endpoint === 'allele'
        ? '*,allele_definition(*)'
        : '*';
  const fields = projection?.select ?? select;
  if (query.dbsnpId !== undefined) {
    rejectNul(endpoint, 'dbsnpId', query.dbsnpId);
    // Filtering the returned definition itself would discard calls at sibling locations.
    url.searchParams.set(
      'select',
      `${fields},hit:allele_definition!inner(allele_location_value!inner(sequence_location!inner()))`,
    );
    url.searchParams.set(
      'hit.allele_location_value.sequence_location.dbsnpid',
      `eq.${query.dbsnpId}`,
    );
  } else url.searchParams.set('select', fields);
  if (query.projection === 'publications') {
    url.searchParams.set('publications.order', 'year.desc.nullslast,id.asc');
    url.searchParams.set('publications.supplements.order', 'id.asc');
  }
  url.searchParams.set('order', orders[endpoint]);
  url.searchParams.set('limit', String(limit));
  url.searchParams.set('offset', String(offset));
  for (const filter of query.filters ?? []) {
    if (!(endpointColumns[endpoint] as readonly string[]).includes(filter.column)) {
      throw validationError('Unsupported CPIC filter column.', {
        reason: 'invalid_selector',
        retryable: false,
      });
    }
    if (filter.operator !== 'isNotNull') rejectNul(endpoint, filter.column, filter.value);
    url.searchParams.append(filter.column, expression(filter));
  }
  if (query.alertPhenotype) {
    const { gene, phenotype, scores } = query.alertPhenotype;
    rejectNul(endpoint, 'phenotype', [gene, phenotype]);
    rejectNul(endpoint, 'activityscore', scores);
    // PostgREST parses OR operands before JSON, so quote the entire object as one literal.
    const operand = (value: string) => quoteLiteral(JSON.stringify({ [gene]: value }));
    const alternatives = [
      `phenotype.cs.${operand(phenotype)}`,
      ...scores.map((score) => `activityscore.cs.${operand(score)}`),
    ];
    url.searchParams.set('or', `(${alternatives.join(',')})`);
  }
  if (query.diplotypeLookup !== undefined) {
    if (endpoint !== 'rpc/recommendation_lookup') {
      throw validationError('Genotype lookup requires the CPIC lookup endpoint.', {
        reason: 'invalid_selector',
        retryable: false,
      });
    }
    rejectNul(endpoint, 'diplotypelookup', query.diplotypeLookup);
    url.searchParams.set('diplotypelookup', JSON.stringify(query.diplotypeLookup));
  }
  return url.href;
}
