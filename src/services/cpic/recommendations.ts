/**
 * @fileoverview Source-only recommendation matching with bounded completeness checks.
 * @module services/cpic/recommendations
 */
import { serializationError, validationError } from '@cyanheads/mcp-ts-core/errors';
import { type CpicWorkflow, queryTooBroad } from './cpic-service.js';
import { decimal } from './decimal.js';
import {
  countRetired,
  type DrugSelector,
  findDrugGuidelines,
  resolveDrug,
  toLists,
} from './discovery.js';
import { resolveDiplotype } from './evidence.js';
import { type IncompleteMatch, summarizeIncompleteMatches } from './incomplete-matches.js';
import { emptyPageNotice } from './notices.js';
import { clinicalCaveat } from './provenance.js';
import { type CpicFilter, type CpicQuery, rejectNul } from './query.js';
import type { DiplotypeKey, Drug, Recommendation, TestAlert } from './records.js';

/** An explicitly supplied gene result, never inferred from another result kind. */
export type ExplicitGeneResult = {
  kind: 'phenotype' | 'activityScore' | 'alleleStatus';
  value: string;
};
type ResolvedResult = ExplicitGeneResult & { alertScores?: readonly string[] };
type Candidate = CpicFilter | Required<Pick<CpicQuery, 'alertPhenotype'>>;
/** Normalized selectors validated by the public tool before any network request. */
export interface RecommendationQuery extends DrugSelector {
  activityScore?: string;
  geneResults?: Record<string, ExplicitGeneResult>;
  geneSymbol?: string;
  genotype?: Record<string, string>;
  incompleteLimit: number;
  incompleteOffset: number;
  limit: number;
  mode: 'drug' | 'genotype' | 'results';
  offset: number;
  phenotype?: string;
  population?: string;
  view?: 'recommendations' | 'test_alerts';
}
type Resolution = Omit<Awaited<ReturnType<typeof resolveDiplotype>>, 'provenance'>;
const noMatch =
  'No recommendations matched. Call pgx_search_pairs to check guideline coverage or pgx_list_reference with topic phenotypes for the supplied gene.';
const incompleteNotice =
  'Recommendations require additional gene results. Supply results for the listed missingGenes or missingAlleles; omitted results are not assumed normal or negative.';
const exploratoryNotice =
  'Exploratory source recommendations: no genotype or phenotype match has been established.';

async function noTableNotice(workflow: CpicWorkflow, drug: Drug): Promise<string> {
  const fallback =
    'This CPIC drug has no tabulated recommendation rows. Call pgx_get_guideline by drug to inspect source guideline coverage.';
  const coverage = await workflow.optional((side) => findDrugGuidelines(side, drug));
  if (!coverage) return `${fallback} Guideline details could not be retrieved during this call.`;
  const { guidelines, pairs } = coverage;
  if (guidelines.length === 0) return fallback;
  const consultation = guidelines.map(({ id, name, url }) => {
    if (!url) return `${name} (pgx_get_guideline by ID ${id})`;
    const linked = pairs.filter((pair) => pair.guidelineurl === url);
    const retired = countRetired(linked);
    return `${name} (${url})${retired > 0 ? ` [CPIC marks ${retired} of ${linked.length} gene–drug pairs linking this drug to this guideline as Retired]` : ''}`;
  });
  return `This CPIC drug has no tabulated recommendation rows. Consult the source guidelines. ${consultation.join(' | ')}`;
}

function equalScore(left: string, right: string): boolean {
  if (left === right) return true;
  const normalized = decimal(left);
  return normalized !== null && normalized === decimal(right);
}

/** Resolve aliases only on input. Threshold labels in source rows must still agree literally. */
function threshold(value: string) {
  if (value.startsWith('≥')) return decimal(value.slice(1).trimStart());
  if (value.startsWith('>=')) return decimal(value.slice(2).trimStart());
  return null;
}

function statusAlias(gene: string, value: string): string {
  if (value.slice(0, gene.length).toUpperCase() !== gene) return value;
  const suffix = value.slice(gene.length).trim();
  return suffix.startsWith('*') ? suffix : value;
}
function hlaAllele(gene: string, value: string): string | undefined {
  if (gene === 'HLA-A' || gene === 'HLA-B')
    return /^(\*\d+(?::\d+)+) (?:positive|negative)$/i.exec(statusAlias(gene, value))?.[1];
  return undefined;
}
function requireRelations(row: Recommendation): void {
  if (
    !row.guideline ||
    !row.drug ||
    row.guideline.id !== row.guidelineid ||
    row.drug.drugid !== row.drugid
  )
    throw serializationError(
      'CPIC recommendation is missing a required guideline or drug relation.',
      { retryable: false },
    );
  if (!row.lookupkey || Object.keys(row.lookupkey).length === 0)
    throw serializationError('CPIC recommendation has no genetic lookup prerequisites.', {
      retryable: false,
    });
}
function pageRows<T>(rows: T[], input: { limit: number; offset: number }) {
  const items = rows.slice(input.offset, input.offset + input.limit);
  const next = input.offset + items.length;
  return {
    items,
    page: {
      limit: input.limit,
      offset: input.offset,
      returned: items.length,
      total: rows.length,
      nextOffset: next < rows.length ? next : null,
    },
  };
}

function lookupFilter(gene: string, value: string): CpicFilter {
  return (gene === 'HLA-A' || gene === 'HLA-B') && hlaAllele(gene, value)
    ? { column: `lookupkey->>${gene}` as const, operator: 'isNotNull' }
    : { column: 'lookupkey', operator: 'contains', value: { [gene]: value } };
}

async function resolveResults(
  workflow: CpicWorkflow,
  inputs: Record<string, ExplicitGeneResult>,
  alertsView: boolean,
  field?: 'phenotype' | 'activityScore',
) {
  const resolved: Record<string, ResolvedResult> = Object.create(null);
  const candidates: Candidate[] = [];
  for (const [index, [gene, input]] of Object.entries(inputs).entries()) {
    const unsupported = () =>
      validationError(
        `Unsupported or ambiguous source result in ${field ?? `geneResults entry ${index + 1} (${input.kind})`}.`,
        {
          reason: 'unsupported_gene_result',
          field: field ?? 'geneResults',
          ...(field === undefined && { entry: index + 1 }),
          kind: input.kind,
          retryable: false,
        },
      );
    const metadata = await workflow.scan('gene', {
      filters: [{ column: 'symbol', operator: 'eq', value: gene }],
    });
    if (metadata.length === 0) throw unsupported();
    const method = metadata.length === 1 ? metadata[0]?.lookupmethod : undefined;
    if (method !== 'PHENOTYPE' && method !== 'ACTIVITY_SCORE' && method !== 'ALLELE_STATUS')
      throw serializationError('CPIC gene metadata lacks unambiguous supported result semantics.', {
        retryable: false,
      });
    const compatible =
      method === 'ACTIVITY_SCORE'
        ? input.kind === 'phenotype' || input.kind === 'activityScore'
        : method === 'PHENOTYPE'
          ? input.kind === 'phenotype'
          : input.kind === 'alleleStatus';
    if (!compatible) throw unsupported();
    const references = await workflow.scan('gene_result', {
      filters: [{ column: 'genesymbol', operator: 'eq', value: gene }],
    });
    const values = [
      ...new Set(
        references.flatMap((row) =>
          input.kind === 'activityScore'
            ? row.activityscore == null
              ? []
              : [row.activityscore]
            : [row.result],
        ),
      ),
    ];
    const supplied = input.kind === 'alleleStatus' ? statusAlias(gene, input.value) : input.value;
    if (input.kind === 'activityScore') {
      let matches = values.filter((score) => equalScore(score, supplied));
      if (!matches.length) {
        const bound = threshold(supplied);
        if (bound === null) throw unsupported();
        matches = values.filter((score) => threshold(score) === bound);
        if (matches.length > 1) throw unsupported();
      }
      const [value] = matches;
      if (value === undefined) throw unsupported();
      resolved[gene] = { kind: input.kind, value };
      for (const score of matches)
        candidates.push({
          column: 'activityscore',
          operator: 'contains',
          value: { [gene]: score },
        });
      continue;
    }
    const folded = supplied.toLowerCase();
    const matches = values.filter((value) => value.toLowerCase() === folded);
    const exact = matches.find((value) => value === supplied);
    const value = exact ?? (matches.length === 1 ? matches[0] : undefined);
    if (value === undefined) throw unsupported();
    resolved[gene] = { kind: input.kind, value };
    if (input.kind === 'alleleStatus') {
      candidates.push(lookupFilter(gene, value));
      continue;
    }
    // Some alerts identify a phenotype only through the source score. Others name it directly.
    if (alertsView && method === 'ACTIVITY_SCORE') {
      const scores = new Set<string>();
      for (const row of references)
        if (row.result === value && row.activityscore != null) scores.add(row.activityscore);
      if (scores.size) {
        const alertScores = [...scores];
        resolved[gene].alertScores = alertScores;
        candidates.push({ alertPhenotype: { gene, phenotype: value, scores: alertScores } });
        continue;
      }
    }
    candidates.push({
      column: alertsView ? 'phenotype' : 'phenotypes',
      operator: 'contains',
      value: { [gene]: value },
    });
  }
  return { resolved, candidates };
}

async function collectCandidates(
  workflow: CpicWorkflow,
  filters: CpicFilter[],
  candidates: Candidate[],
  byId = new Map<number, Recommendation>(),
  endpoint: 'recommendation' | 'test_alert' = 'recommendation',
) {
  for (const candidate of candidates) {
    const rows =
      'alertPhenotype' in candidate
        ? await workflow.scan('test_alert', { filters, ...candidate })
        : await workflow.scan(endpoint, { filters: [...filters, candidate] });
    for (const row of rows) {
      byId.set(row.id, row);
      if (byId.size > 2000) throw queryTooBroad(2000);
    }
  }
  return [...byId.values()].sort((left, right) => left.id - right.id);
}
function matchesResult(
  row: Recommendation,
  gene: string,
  result: ResolvedResult,
  phenotype: Recommendation['phenotypes'],
): boolean {
  if (result.kind === 'phenotype' && phenotype && Object.hasOwn(phenotype, gene))
    return phenotype[gene] === result.value;
  if (result.kind !== 'alleleStatus') {
    const score = row.activityscore?.[gene];
    const key = row.lookupkey?.[gene];
    if (score === undefined || key === undefined || !equalScore(score, key)) return false;
    return result.kind === 'activityScore'
      ? equalScore(score, result.value)
      : result.alertScores?.some((value) => equalScore(score, value)) === true;
  }
  const status = row.allelestatus?.[gene];
  return (
    row.lookupkey?.[gene] === result.value &&
    status !== undefined &&
    statusAlias(gene, status) === result.value
  );
}

/**
 * Look up drug names, which only label rows that are already complete. CPIC fails on a list of 200
 * IDs, so each request takes at most 100. A failed request loses only its own names and adds its IDs
 * to `unavailable`. An ID that CPIC answers without a record has no name and is not counted.
 */
async function findDrugNames(workflow: CpicWorkflow, ids: string[]) {
  const names = new Map<string, string>();
  let unavailable = 0;
  await Promise.all(
    toLists(ids, 100).map(async (value) => {
      const drugs = await workflow.optional((side) =>
        side.scan('drug', { filters: [{ column: 'drugid', operator: 'in', value }] }),
      );
      if (!drugs) unavailable += value.length;
      else for (const drug of drugs) names.set(drug.drugid, drug.name);
    }),
  );
  return { names, unavailable };
}

/** Retrieve exploratory source rows or require every genetic prerequisite before matching. */
export async function getRecommendations(workflow: CpicWorkflow, input: RecommendationQuery) {
  // A scalar result's gene reaches CPIC only after the drug's own requests, so check it first.
  if (input.phenotype !== undefined || input.activityScore !== undefined)
    rejectNul('gene', 'symbol', input.geneSymbol);
  const alertsView = input.view === 'test_alerts';
  const endpoint = alertsView ? 'test_alert' : 'recommendation';
  const noMatchNotice = alertsView
    ? 'No test alerts matched. Call pgx_list_reference with topic phenotypes for source gene results or browse the drug without genetic filters.'
    : noMatch;
  const incompleteResultNotice = alertsView
    ? 'Test alerts require additional gene results. Supply results for the listed missingGenes or missingAlleles; omitted results are never assumed normal, negative or No Result.'
    : incompleteNotice;
  const exploratoryResultNotice = alertsView
    ? 'Exploratory source test alerts: no genetic match has been established. Example CDS language is distinct from prescribing recommendations.'
    : exploratoryNotice;
  function validateRows(rows: Recommendation[]) {
    if (!alertsView) rows.forEach(requireRelations);
    else if (
      input.mode === 'genotype' ||
      input.phenotype !== undefined ||
      input.activityScore !== undefined ||
      input.geneResults !== undefined
    ) {
      for (const row of rows) {
        const keys = row.lookupkey;
        if (
          !keys ||
          Object.keys(keys).length === 0 ||
          (row as TestAlert).genes?.some((gene) => !Object.hasOwn(keys, gene))
        )
          throw serializationError('CPIC test alert lacks complete genetic lookup prerequisites.', {
            retryable: false,
          });
      }
    }
  }
  function tableNotice(drug: Drug) {
    return alertsView
      ? 'This CPIC drug has no tabulated test alerts. Call pgx_get_guideline by drug to inspect source guideline coverage.'
      : noTableNotice(workflow, drug);
  }
  let drugNames = new Map<string, string>();
  /** Name each alert from the CPIC drug record with its drugid, keeping the alert's row version. */
  function nameAlerts(rows: Recommendation[]): (TestAlert & { drugName?: string })[] {
    // The selected endpoint schema validates these records before matching.
    return (rows as TestAlert[]).map((row) => {
      const drugName = row.drugid == null ? undefined : drugNames.get(row.drugid);
      return drugName === undefined ? row : workflow.join(row, { drugName });
    });
  }
  const geneResolutions: Resolution[] = [];
  const incompleteMatches: IncompleteMatch[] = [];
  const notices: string[] = [];
  let populationMiss = false;
  function selectPopulation(rows: Recommendation[]) {
    if (input.population === undefined) return rows;
    const population = input.population.toLowerCase();
    const selected = rows.filter((row) => row.population?.trim().toLowerCase() === population);
    if (rows.length && !selected.length) {
      populationMiss = true;
      const values = [
        ...new Set(
          rows.filter((row) => Object.hasOwn(row, 'population')).map((row) => row.population),
        ),
      ];
      notices.push(
        `No rows match the supplied population. Available source populations: ${JSON.stringify(values)}.${rows.some((row) => !Object.hasOwn(row, 'population')) ? ' Some source rows omit population.' : ''}`,
      );
    }
    return selected;
  }
  function finish(
    status: 'exploratory' | 'matched' | 'no_match' | 'incomplete' | 'unresolved',
    rows: Recommendation[],
  ) {
    const matchedPage = pageRows(rows, input);
    if (matchedPage.page.total > 0 && !matchedPage.items.length)
      notices.push(emptyPageNotice(matchedPage.page, noMatchNotice));
    const incompletePage = pageRows(incompleteMatches, {
      limit: input.incompleteLimit,
      offset: input.incompleteOffset,
    });
    if (incompletePage.page.total > 0 && !incompletePage.items.length)
      notices.push(
        `Incomplete diagnostics: ${emptyPageNotice(incompletePage.page, incompleteResultNotice)}`,
      );
    return {
      status,
      ...matchedPage,
      ...(alertsView && {
        items: [],
        alerts: nameAlerts(matchedPage.items),
        incompleteAlerts: incompletePage.items.map(({ recommendationId, ...rest }) => ({
          testAlertId: recommendationId,
          ...rest,
        })),
      }),
      incompleteMatches: alertsView ? [] : incompletePage.items,
      incompleteDrugs: summarizeIncompleteMatches(incompleteMatches),
      incompletePage: incompletePage.page,
      geneResolutions,
      clinicalCaveat,
      provenance: workflow.provenance(),
      notices,
    };
  }
  const hasDrug = input.drugId !== undefined || input.drugName !== undefined;
  const drugs = hasDrug ? await resolveDrug(workflow, input) : [];
  if (drugs.length > 1)
    throw validationError(
      `The exact drug name identifies multiple source drugs. Candidates: ${JSON.stringify(drugs)}.`,
      { reason: 'ambiguous_drug', candidates: drugs, retryable: false },
      { literals: drugs.map(({ drugid }) => drugid) },
    );
  if (hasDrug && drugs.length === 0) {
    notices.push(
      'No exact CPIC drug resolved. Call pgx_search_pairs with a drugName substring to discover source names and identifiers.',
    );
    return finish('no_match', []);
  }
  const drug = drugs[0];
  if (drug) drugNames.set(drug.drugid, drug.name);
  const filters: CpicFilter[] = drug
    ? [{ column: 'drugid', operator: 'eq', value: drug.drugid }]
    : [];
  /** Tell a drug with no rows at all from one the genetic search missed. The no-match stands either way. */
  async function emptyMatchNotice(drug: Drug): Promise<string | undefined> {
    const table = await workflow.optional((side) => side.page(endpoint, { filters, limit: 1 }));
    if (!table)
      return `${noMatchNotice} Whether this drug has any tabulated rows could not be checked during this call.`;
    return table.page.total === 0 ? tableNotice(drug) : undefined;
  }
  const hasResult =
    input.phenotype !== undefined ||
    input.activityScore !== undefined ||
    input.geneResults !== undefined;
  if (
    input.mode === 'drug' &&
    !hasResult &&
    input.geneSymbol === undefined &&
    input.population === undefined
  ) {
    const result = await workflow.page(endpoint, {
      filters,
      limit: input.limit,
      offset: input.offset,
    });
    validateRows(result.items);
    notices.push(exploratoryResultNotice);
    if (result.items.length === 0)
      notices.push(
        result.page.total === 0 && drug
          ? await tableNotice(drug)
          : emptyPageNotice(result.page, noMatchNotice),
      );
    return {
      status: 'exploratory' as const,
      items: result.items,
      ...(alertsView && { items: [], alerts: nameAlerts(result.items), incompleteAlerts: [] }),
      page: result.page,
      incompleteMatches,
      incompleteDrugs: [],
      incompletePage: pageRows(incompleteMatches, {
        limit: input.incompleteLimit,
        offset: input.incompleteOffset,
      }).page,
      geneResolutions,
      clinicalCaveat,
      provenance: workflow.provenance(),
      notices,
    };
  }
  let rows: Recommendation[];
  const genotypeKeys: Record<string, string> = {};
  if (input.mode === 'genotype') {
    const entries = Object.entries(input.genotype ?? {});
    for (let start = 0; start < entries.length; start += 3) {
      const batch = await Promise.all(
        entries
          .slice(start, start + 3)
          .map(([gene, diplotype]) => resolveDiplotype(workflow, gene, diplotype)),
      );
      geneResolutions.push(
        ...batch.map(({ provenance: _provenance, ...resolution }) => resolution),
      );
    }
    if (geneResolutions.some((result) => result.records.length !== 1)) {
      notices.push(
        ...geneResolutions.flatMap((result) => (result.guidance ? [result.guidance] : [])),
      );
      return finish('unresolved', []);
    }
    const diplotypeLookup: DiplotypeKey = {};
    for (const resolution of geneResolutions) {
      const record = resolution.records[0];
      if (
        !record?.lookupkey?.[resolution.geneSymbol] ||
        (!alertsView && !record.diplotypekey?.[resolution.geneSymbol])
      )
        throw serializationError(
          'CPIC diplotype lacks its required source genotype or lookup key.',
          { retryable: false },
        );
      for (const [gene, key] of Object.entries(alertsView ? {} : (record.diplotypekey ?? {}))) {
        if (
          !entries.some(([supplied]) => supplied === gene) ||
          (diplotypeLookup[gene] !== undefined &&
            JSON.stringify(diplotypeLookup[gene]) !== JSON.stringify(key))
        )
          throw serializationError(
            'CPIC diplotype contains conflicting or unsupplied genetic prerequisites.',
            { retryable: false },
          );
        diplotypeLookup[gene] = key;
      }
      for (const [gene, key] of Object.entries(record.lookupkey)) {
        if (
          !entries.some(([supplied]) => supplied === gene) ||
          (genotypeKeys[gene] !== undefined && genotypeKeys[gene] !== key)
        )
          throw serializationError(
            'CPIC diplotype contains conflicting or unsupplied lookup keys.',
            { retryable: false },
          );
        genotypeKeys[gene] = key;
      }
    }
    const candidates = alertsView
      ? []
      : await workflow.scan('rpc/recommendation_lookup', { diplotypeLookup });
    const ids = [...new Set(candidates.map((row) => row.recommendationid))];
    const byId = new Map<number, Recommendation>();
    for (let start = 0; start < ids.length; start += 100) {
      const batch = await workflow.scan('recommendation', {
        filters: [{ column: 'id', operator: 'in', value: ids.slice(start, start + 100) }],
      });
      for (const row of batch) byId.set(row.id, row);
    }
    rows = ids.map((id) => {
      const row = byId.get(id);
      if (!row)
        throw serializationError('CPIC lookup refers to a missing recommendation record.', {
          retryable: false,
        });
      return row;
    });
    rows = await collectCandidates(
      workflow,
      filters,
      Object.entries(genotypeKeys).map(([gene, value]) => lookupFilter(gene, value)),
      byId,
      endpoint,
    );
    if (drug) rows = rows.filter((row) => row.drugid === drug.drugid);
  } else rows = input.mode === 'drug' ? await workflow.scan(endpoint, { filters }) : [];
  validateRows(rows);
  if (drug && rows.length === 0 && input.mode !== 'results') {
    const notice = await (input.mode === 'drug' ? tableNotice(drug) : emptyMatchNotice(drug));
    if (notice) notices.push(notice);
  }
  const availableGenes = [...new Set(rows.flatMap((row) => Object.keys(row.lookupkey ?? {})))];
  rows = selectPopulation(rows);
  if (input.mode === 'drug' && !hasResult) {
    if (input.geneSymbol)
      rows = rows.filter((row) => Object.hasOwn(row.lookupkey ?? {}, input.geneSymbol as string));
    notices.push(exploratoryResultNotice);
    if (rows.length === 0 && !populationMiss && notices.length === 1) notices.push(noMatchNotice);
    return finish('exploratory', rows);
  }
  let supplied = input.geneResults ?? {};
  if (input.phenotype !== undefined || input.activityScore !== undefined) {
    const gene = input.geneSymbol ?? (availableGenes.length === 1 ? availableGenes[0] : undefined);
    if (gene)
      supplied = {
        [gene]:
          input.phenotype !== undefined
            ? { kind: 'phenotype', value: input.phenotype }
            : { kind: 'activityScore', value: input.activityScore as string },
      };
    // An empty table has no gene to choose, and its notice already answers the call.
    else if (availableGenes.length > 0)
      throw validationError(
        `An explicit gene is required for this result. Available genes: ${JSON.stringify(availableGenes)}.`,
        { reason: 'gene_required', availableGenes, retryable: false },
      );
  }
  const resolution =
    input.mode !== 'genotype'
      ? await resolveResults(
          workflow,
          supplied,
          alertsView,
          input.phenotype !== undefined
            ? 'phenotype'
            : input.activityScore !== undefined
              ? 'activityScore'
              : undefined,
        )
      : { resolved: {}, candidates: [] };
  const resolved = resolution.resolved;
  if (input.mode === 'results') {
    rows = await collectCandidates(workflow, filters, resolution.candidates, new Map(), endpoint);
    validateRows(rows);
    if (drug && rows.length === 0) {
      const notice = await emptyMatchNotice(drug);
      if (notice) notices.push(notice);
    }
    rows = selectPopulation(rows);
  }
  const matched: Recommendation[] = [];
  candidates: for (const row of rows) {
    const missingGenes: string[] = [];
    const missingAlleles: NonNullable<IncompleteMatch['missingAlleles']> = [];
    let overlaps = false;
    for (const [gene, value] of Object.entries(row.lookupkey ?? {})) {
      const result = Object.hasOwn(resolved, gene) ? resolved[gene] : undefined;
      const genotypeKey = Object.hasOwn(genotypeKeys, gene) ? genotypeKeys[gene] : undefined;
      if (result === undefined && genotypeKey === undefined) {
        missingGenes.push(gene);
        continue;
      }
      overlaps = true;
      if (result) {
        if (
          matchesResult(
            row,
            gene,
            result,
            alertsView ? (row as TestAlert).phenotype : row.phenotypes,
          )
        )
          continue;
      } else if (genotypeKey === value) continue;

      const sourceAllele = hlaAllele(gene, value);
      const providedStatus = result?.kind === 'alleleStatus' ? result.value : genotypeKey;
      const providedAllele =
        providedStatus === undefined ? undefined : hlaAllele(gene, providedStatus);
      if (!sourceAllele || !providedAllele || sourceAllele === providedAllele) continue candidates;
      missingAlleles.push({ geneSymbol: gene, allele: sourceAllele });
    }
    if (!overlaps) continue;
    if (missingGenes.length > 0 || missingAlleles.length > 0) {
      const drugName = alertsView ? undefined : row.drug?.name;
      incompleteMatches.push({
        recommendationId: row.id,
        drugId: row.drugid ?? null,
        missingGenes,
        ...(missingAlleles.length > 0 && { missingAlleles }),
        ...(drugName !== undefined && { drugName }),
      });
      continue;
    }
    matched.push(row);
  }
  if (incompleteMatches.length) notices.push(incompleteResultNotice);
  if (!matched.length && !incompleteMatches.length && !notices.length) notices.push(noMatchNotice);
  if (alertsView) {
    if (!drug) {
      // Every alert is settled by now, so this lookup can only spend what the alerts left over.
      const ids = new Set<string>();
      for (const { drugid } of pageRows(matched, input).items) if (drugid != null) ids.add(drugid);
      for (const { drugId } of incompleteMatches) if (drugId !== null) ids.add(drugId);
      const { names, unavailable } = await findDrugNames(workflow, [...ids]);
      drugNames = names;
      if (unavailable > 0)
        notices.push(
          `CPIC drug names could not be retrieved for ${unavailable} of ${ids.size} drug IDs in this result. Those records keep their drug IDs without drugName. Repeat the call to look the names up again.`,
        );
    }
    for (const diagnostic of incompleteMatches) {
      const name = diagnostic.drugId === null ? undefined : drugNames.get(diagnostic.drugId);
      if (name !== undefined) diagnostic.drugName = name;
    }
  }
  return finish(
    matched.length ? 'matched' : incompleteMatches.length ? 'incomplete' : 'no_match',
    matched,
  );
}
