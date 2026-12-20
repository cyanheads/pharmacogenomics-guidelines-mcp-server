/**
 * @fileoverview Caller aliases against literal source labels in both views.
 * @module tests/unit/recommendations/selector-aliases.test
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { initCpicService } from '@/services/cpic/cpic-service.js';
import { diplotype, failure, recommendation, reference, success, upstream } from './fixtures.js';

beforeEach(() => initCpicService());
afterEach(() => vi.unstubAllGlobals());

function row(id: number, gene: string, value: string) {
  return {
    ...recommendation(id, { [gene]: value }),
    cdscontext: 'Post-test',
    phenotype: { [gene]: value },
    alerttext: ['Source'],
  };
}

function scores(labels: string[]) {
  const rows = labels.map((value, i) => ({
    ...row(i + 1, 'CYP2D6', value),
    activityscore: { CYP2D6: value },
  }));
  upstream({
    recommendations: rows,
    alerts: rows,
    references: labels.map((score, i) => reference('CYP2D6', 'Ultrarapid', score, i + 1)),
  });
}

it('selects exact thresholds and rejects ambiguous or different labels', async () => {
  scores(['≥3.0', '≥3', '3.0', '>3', '3–4']);
  const query = { mode: 'drug', drugId: 'D1', geneSymbol: 'CYP2D6' } as const;
  expect(await success({ ...query, activityScore: '≥3' })).toMatchObject({ items: [{ id: 2 }] });
  for (const activityScore of ['>=3', '≥03.00', '>=3–4', '>=', '>=5'])
    await failure({ ...query, activityScore }, 'unsupported_gene_result');
});

it.each(['HLA-A*57:01 positive', 'hla-b*99:99 positive', 'positive'])(
  'rejects unsupported or incomplete status %s',
  async (value) => {
    upstream({ references: [reference('HLA-B', '*57:01 positive')] });
    await failure(
      { mode: 'results', geneResults: { 'HLA-B': { kind: 'alleleStatus', value } } },
      'unsupported_gene_result',
    );
  },
);

describe.each(['recommendations', 'test_alerts'] as const)('%s selectors', (view) => {
  const collection = view === 'test_alerts' ? 'alerts' : 'items';
  const diagnostics = view === 'test_alerts' ? 'incompleteAlerts' : 'incompleteMatches';
  const modes = [{ mode: 'results' }, { mode: 'drug', drugId: 'D1' }] as const;

  it.each([
    ['HLA-A', 'hLa-A *31:01 NEGATIVE', '*31:01 negative'],
    ['HLA-B', 'hla-b*57:01 positive', '*57:01 positive'],
  ])('matches only the named %s allele', async (gene, value, label) => {
    const rows = [label, '*15:02 negative'].map((status, i) => ({
      ...row(i + 1, gene, status),
      allelestatus: { [gene]: gene + status },
    }));
    upstream({ recommendations: rows, alerts: rows, references: [reference(gene, label)] });
    for (const mode of modes) {
      const result = await success({
        ...mode,
        view,
        geneResults: { [gene]: { kind: 'alleleStatus', value } },
      });
      expect(result).toMatchObject({
        [collection]: [{ id: 1, allelestatus: { [gene]: gene + label } }],
        [diagnostics]: [{ missingAlleles: [{ geneSymbol: gene, allele: '*15:02' }] }],
      });
    }
  });

  it.each([
    ['>=3', '≥3.0'],
    ['≥3', '≥3.0'],
    ['>= 3.250', '≥3.25'],
    ['>=3.5', '≥3.5'],
    ['>=3.75', '≥3.75'],
    ['>=4', '≥4.0'],
    ['>=5.0', '≥5.0'],
    ['>=6', '≥6.0'],
  ])('resolves %s only against its reference threshold', async (value, label) => {
    scores([label, '3.0', '>3', '3–4']);
    for (const mode of modes) {
      for (const selector of [
        { geneSymbol: 'CYP2D6', activityScore: value },
        { geneResults: { CYP2D6: { kind: 'activityScore', value } } },
      ] as const) {
        const result = await success({ ...mode, view, ...selector });
        expect(result).toMatchObject({
          [collection]: [{ id: 1, activityscore: { CYP2D6: label } }],
          page: { total: 1 },
        });
      }
    }
  });

  it.each([
    ['G6PD', 'g6pd A- 202A_376G', 'A- 202A_376G'],
    ['MT-RNR1', 'MT-RNR1 m.1555A>G', 'm.1555A>G'],
    ['CYP2D6', '*4 / CYP2D6*1x >= 3', '*1x≥3/*4'],
  ])('uses the shared %s resolution in genotype mode', async (gene, input, matched) => {
    const rows = [row(1, gene, 'Normal')];
    upstream({ recommendations: rows, alerts: rows, diplotypes: [diplotype(gene, matched)] });
    const result = await success({
      mode: 'genotype',
      view,
      genotype: { [gene]: input },
      population: 'General',
    });
    expect(result).toMatchObject({
      [collection]: [{ id: 1 }],
      geneResolutions: [{ inputDiplotype: input, matchedDiplotype: matched }],
    });
  });

  it('retains raw case variants before paging and preserves a genuine miss', async () => {
    const rows = ['CVI ACS PCI ', ' cvi acs pci', '', null, undefined].map((population, i) => ({
      ...row(i + 1, 'G', 'Normal'),
      population,
    }));
    upstream({ recommendations: rows, alerts: rows, references: [reference('G', 'Normal')] });
    for (const mode of modes) {
      const query = { ...mode, view, geneSymbol: 'G', phenotype: 'Normal', limit: 1 };
      const miss = await success({ ...query, population: 'CVI' });
      expect(miss.notices).toContain(
        'No rows match the supplied population. Available source populations: ["CVI ACS PCI "," cvi acs pci","",null]. Some source rows omit population.',
      );
      for (const offset of [0, 1, 2]) {
        const result = await success({ ...query, population: ' Cvi Acs Pci ', offset });
        expect(result).toMatchObject({
          [collection]: offset < 2 ? [{ population: rows[offset]?.population }] : [],
          page: { total: 2, nextOffset: offset === 0 ? 1 : null },
        });
      }
    }
  });
});
