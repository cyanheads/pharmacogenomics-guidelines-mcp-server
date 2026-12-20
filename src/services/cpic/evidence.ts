/**
 * @fileoverview Bounded source diplotype resolution and allele evidence joins.
 * @module services/cpic/evidence
 */
import type { CpicWorkflow } from './cpic-service.js';
import { findByBatches } from './discovery.js';
import type { CpicFilter } from './query.js';
import type { Diplotype } from './records.js';

/** Only a leading gene label may introduce a non-star sequence. */
function normalizeAllele(gene: string, value: string, allowLabel: boolean) {
  let allele = value.trim();
  if (allele.slice(0, gene.length).toUpperCase() === gene) {
    const suffix = allele.slice(gene.length);
    const trimmed = suffix.trimStart();
    if (trimmed.startsWith('*') || (allowLabel && trimmed && trimmed !== suffix)) allele = trimmed;
  }
  return allele.replace(/^(\*\d+x)\s*>=\s*(\d+)$/, '$1≥$2');
}

/** Resolve only source-supported notation; keep every matching source row. */
export async function resolveDiplotype(
  workflow: CpicWorkflow,
  geneSymbol: string,
  diplotype: string,
) {
  const inputDiplotype = diplotype.trim();
  const attempted = new Set<string>();
  let records: Diplotype[] = [];
  let matchedDiplotype: string | null = null;
  async function attempt(value: string): Promise<boolean> {
    if (attempted.has(value)) return false;
    attempted.add(value);
    records = await workflow.scan(
      'diplotype',
      {
        filters: [
          { column: 'genesymbol', operator: 'eq', value: geneSymbol },
          { column: 'diplotype', operator: 'eq', value },
        ],
      },
      2000,
    );
    if (records.length === 0) return false;
    matchedDiplotype = value;
    return true;
  }
  if (!(await attempt(inputDiplotype))) {
    const parts = inputDiplotype.split('/');
    const [first, second] = parts;
    if (parts.length === 2 && first?.trim() && second?.trim()) {
      const left = normalizeAllele(geneSymbol, first, true);
      const right = normalizeAllele(geneSymbol, second, false);
      if (!(await attempt(`${left}/${right}`))) await attempt(`${right}/${left}`);
    } else if (parts.length === 1) {
      const suffix = normalizeAllele(geneSymbol, inputDiplotype, true);
      if (!(await attempt(suffix)) && geneSymbol.startsWith('HLA-') && suffix.startsWith('*')) {
        const status = suffix.match(/^(\*\S+)\s+(positive|negative)$/i);
        if (status) await attempt(`${status[1]} ${status[2]?.toLowerCase()}`);
      }
    }
  }
  const guidance =
    records.length === 0
      ? 'Use pgx_search_alleles with nameContains to find full allele names for this gene and pgx_list_reference with topic phenotypes to check supported results. Supply a supported diplotype or allele-status result.'
      : records.length > 1
        ? 'Call pgx_list_reference with topic phenotypes for this gene; do not infer one gene result from an ambiguous diplotype.'
        : '';
  return {
    found: records.length > 0,
    geneSymbol,
    inputDiplotype,
    matchedDiplotype,
    records,
    guidance,
    provenance: workflow.provenance(),
  };
}

/** Normalized allele selectors and public page bounds. */
export interface AlleleSearch {
  clinicalFunctionalStatus?: string;
  dbsnpId?: string;
  geneSymbol: string;
  includeDefinitionVariants: boolean;
  includePopulationFrequencies: boolean;
  limit: number;
  name?: string;
  nameContains?: string;
  offset: number;
}

/** Every allele-definition entry CPIC keeps for a gene, or `undefined` when it cannot be read. */
function definitionEntries<E extends 'file_note' | 'change_log'>(
  workflow: CpicWorkflow,
  endpoint: E,
  geneSymbol: string,
) {
  return workflow.optional((side) =>
    side.scan(endpoint, {
      filters: [
        { column: 'entityid', operator: 'eq', value: geneSymbol },
        { column: 'type', operator: 'eq', value: 'ALLELE_DEFINITION' },
      ],
    }),
  );
}

/** Page source alleles with independent definition and population evidence. */
export async function searchAlleles(workflow: CpicWorkflow, input: AlleleSearch) {
  const filters: CpicFilter[] = [{ column: 'genesymbol', operator: 'eq', value: input.geneSymbol }];
  if (input.name !== undefined) filters.push({ column: 'name', operator: 'eq', value: input.name });
  const effectiveNameContains = input.nameContains
    ?.split('>=')
    .map((part) => part.trim())
    .join('≥');
  if (effectiveNameContains !== undefined)
    filters.push({ column: 'name', operator: 'substring', value: effectiveNameContains });
  if (input.clinicalFunctionalStatus !== undefined)
    filters.push({
      column: 'clinicalfunctionalstatus',
      operator: 'iexact',
      value: input.clinicalFunctionalStatus,
    });
  let effectiveName = input.name;
  const selection = { filters, ...(input.dbsnpId !== undefined && { dbsnpId: input.dbsnpId }) };
  const pageQuery = {
    ...selection,
    ...(input.includeDefinitionVariants && { projection: 'definitionVariants' as const }),
    limit: input.limit,
    offset: input.offset,
  };
  let result = await workflow.page('allele', pageQuery);
  if (input.name !== undefined && result.items.length === 0) {
    const alias = normalizeAllele(input.geneSymbol, input.name, false);
    if (alias !== input.name) {
      const exactExists =
        result.page.total !== null
          ? result.page.total > 0
          : input.offset > 0 &&
            (await workflow.page('allele', { ...selection, limit: 1 })).items.length > 0;
      if (!exactExists) {
        effectiveName = alias;
        result = await workflow.page('allele', {
          ...pageQuery,
          filters: filters.map((filter) =>
            filter.column === 'name'
              ? { column: 'name', operator: 'eq' as const, value: alias }
              : filter,
          ),
        });
      }
    }
  }
  const { items, page } = result;
  if (!items.length || (!input.includePopulationFrequencies && !input.includeDefinitionVariants))
    return { effectiveName, effectiveNameContains, items, page, provenance: workflow.provenance() };
  const [frequencies, definitionNotes, definitionChanges] = await Promise.all([
    input.includePopulationFrequencies
      ? findByBatches(
          workflow,
          'population_frequency_view',
          'name',
          [...new Set(items.map((row) => row.name))],
          100,
          { filters: [{ column: 'genesymbol', operator: 'eq', value: input.geneSymbol }] },
        )
      : undefined,
    input.includeDefinitionVariants
      ? definitionEntries(workflow, 'file_note', input.geneSymbol)
      : undefined,
    input.includeDefinitionVariants
      ? definitionEntries(workflow, 'change_log', input.geneSymbol)
      : undefined,
  ]);
  const frequenciesByName = frequencies && Map.groupBy(frequencies, (frequency) => frequency.name);
  const joined = items.map((row) => {
    // Move the embed in place so the definition and child versions retain their request origin.
    const definitionVariants = row.allele_definition?.allele_location_value;
    if (row.allele_definition) delete row.allele_definition.allele_location_value;
    const populationFrequencies = frequenciesByName
      ?.get(row.name)
      ?.filter((frequency) => frequency.genesymbol === row.genesymbol);
    return workflow.join(row, {
      ...(input.includeDefinitionVariants &&
        definitionVariants !== undefined && { definitionVariants }),
      ...(frequenciesByName && { populationFrequencies: populationFrequencies ?? [] }),
    });
  });
  return {
    effectiveName,
    effectiveNameContains,
    items: joined,
    ...(definitionNotes && { definitionNotes }),
    ...(definitionChanges && { definitionChanges }),
    page,
    provenance: workflow.provenance(),
  };
}
