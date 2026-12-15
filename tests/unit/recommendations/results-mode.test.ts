/** @fileoverview Cross-drug explicit results and independent missing-gene pages.
 * @module tests/unit/recommendations/results-mode.test
 */

import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { runToolContract } from '@cyanheads/mcp-ts-core/testing';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { getRecommendationsTool } from '@/mcp-server/tools/definitions/get-recommendations.tool.js';
import { initCpicService } from '@/services/cpic/cpic-service.js';
import {
  diplotype,
  failure,
  intercept,
  recommendation,
  reference,
  success,
  thrown,
  upstream,
} from './fixtures.js';

beforeEach(() => initCpicService());
afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

it('rejects an incompatible kind before querying source values', async () => {
  const { calls } = upstream({
    genes: [{ symbol: 'G', lookupmethod: 'PHENOTYPE' }],
    references: [reference('G', 'Poor')],
  });
  await failure(
    { mode: 'results', geneResults: { G: { kind: 'alleleStatus', value: 'Poor' } } },
    'unsupported_gene_result',
  );
  expect(calls.map((url) => url.pathname)).toEqual(['/v1/gene']);
});

it.each(['drug', 'results'] as const)(
  'rejects source-supported values under incompatible kinds in %s mode',
  async (mode) => {
    upstream({
      genes: [
        { symbol: 'G', lookupmethod: 'PHENOTYPE' },
        { symbol: 'STATUS', lookupmethod: 'ALLELE_STATUS' },
      ],
      references: [reference('G', 'Poor'), reference('STATUS', '*57:01 positive')],
    });
    for (const [gene, kind, value] of [
      ['G', 'alleleStatus', 'Poor'],
      ['STATUS', 'phenotype', '*57:01 positive'],
      ['G', 'activityScore', 'n/a'],
    ] as const) {
      const result = await failure(
        {
          mode,
          ...(mode === 'drug' ? { drugId: 'D1' } : {}),
          geneResults: { [gene]: { kind, value } },
        },
        'unsupported_gene_result',
      );
      expect(result.structuredContent).toMatchObject({
        error: { data: { field: 'geneResults', entry: 1, kind } },
      });
    }
    expect(
      await failure(
        {
          mode,
          ...(mode === 'drug' ? { drugId: 'D1' } : {}),
          geneSymbol: 'STATUS',
          phenotype: '*57:01 positive',
        },
        'unsupported_gene_result',
      ),
    ).toMatchObject({
      structuredContent: { error: { data: { field: 'phenotype', kind: 'phenotype' } } },
    });
  },
);

it.each([undefined, null, 'UNKNOWN'])(
  'fails closed on missing or unknown source semantics %j',
  async (lookupmethod) => {
    upstream({ genes: [{ symbol: 'G', lookupmethod }], references: [reference('G', 'Poor')] });
    const result = await runToolContract(getRecommendationsTool, {
      mode: 'results',
      geneResults: { G: { kind: 'phenotype', value: 'Poor' } },
    });
    expect(result.structuredContent).toMatchObject({
      error: { code: JsonRpcErrorCode.SerializationError },
    });
    expect(JSON.stringify(result)).not.toContain('unsupported_gene_result');
  },
);

it.each([
  {
    genes: [
      { symbol: 'G', lookupmethod: 'PHENOTYPE' },
      { symbol: 'G', lookupmethod: 'PHENOTYPE' },
    ],
  },
])('rejects duplicate gene metadata', async ({ genes }) => {
  upstream({ genes, references: [reference('G', 'Poor')] });
  const result = await runToolContract(getRecommendationsTool, {
    mode: 'results',
    geneSymbol: 'G',
    phenotype: 'Poor',
  });
  expect(result.structuredContent).toMatchObject({
    error: { code: JsonRpcErrorCode.SerializationError },
  });
  expect(JSON.stringify(result.content)).toContain(
    'CPIC gene metadata lacks unambiguous supported result semantics.',
  );
});

it.each([
  ['PHENOTYPE', 'phenotype'],
  ['ACTIVITY_SCORE', 'phenotype'],
  ['ACTIVITY_SCORE', 'activityScore'],
  ['ALLELE_STATUS', 'alleleStatus'],
] as const)(
  'accepts the source kind matrix %s / %s without English label inference',
  async (lookupmethod, kind) => {
    const row = {
      ...recommendation(1, { IFNL3: kind === 'phenotype' ? 'opaque label' : '0.5' }),
      phenotypes: { IFNL3: 'opaque label' },
      activityscore: { IFNL3: '0.5' },
      allelestatus: { IFNL3: '0.5' },
    };
    upstream({
      genes: [{ symbol: 'IFNL3', lookupmethod }],
      references: [reference('IFNL3', kind === 'alleleStatus' ? '0.5' : 'opaque label', '0.5')],
      recommendations: [row],
    });
    expect(
      await success({
        mode: 'results',
        geneResults: {
          IFNL3: {
            kind,
            value: kind === 'phenotype' ? 'opaque label' : kind === 'alleleStatus' ? '0.5' : '0.50',
          },
        },
      }),
    ).toMatchObject({ items: [row] });
  },
);

it('fails closed when individually bounded scans exceed the combined candidate cap', async () => {
  upstream({
    recommendations: Array.from({ length: 2200 }, (_, i) =>
      recommendation(i + 1, { [i < 1100 ? 'G' : 'H']: 'Poor' }),
    ),
    references: [reference('G', 'Poor'), reference('H', 'Poor')],
  });
  await failure(
    {
      mode: 'results',
      geneResults: {
        G: { kind: 'phenotype', value: 'Poor' },
        H: { kind: 'phenotype', value: 'Poor' },
      },
    },
    'query_too_broad',
  );
});

it('cancels the shared candidate workflow without scanning later genes', async () => {
  const controller = new AbortController();
  const { fetch, calls } = upstream({
    recommendations: [recommendation(1, { G: 'Poor' })],
    references: [reference('G', 'Poor'), reference('H', 'Poor')],
  });
  const original = fetch.getMockImplementation();
  fetch.mockImplementation(async (url: string) => {
    const response = await original!(url);
    if (new URL(url).pathname.endsWith('/recommendation')) controller.abort();
    return response;
  });
  const result = await runToolContract(
    getRecommendationsTool,
    {
      mode: 'results',
      geneResults: {
        G: { kind: 'phenotype', value: 'Poor' },
        H: { kind: 'phenotype', value: 'Poor' },
      },
    },
    { context: { signal: controller.signal } },
  );
  expect(result.structuredContent).toMatchObject({
    error: { code: JsonRpcErrorCode.RequestCancelled },
  });
  expect(JSON.stringify(result.content)).toMatch(/abort|cancel/i);
  expect(calls.filter((url) => url.pathname.endsWith('/recommendation'))).toHaveLength(1);
});

it('matches row-local prerequisites while ignoring unrelated panel genes', async () => {
  const rows = [
    recommendation(1, { CYP2C19: 'Poor' }),
    recommendation(2, { CYP2C19: 'Poor', TPMT: 'Normal' }),
    recommendation(3, { TPMT: 'Normal' }),
  ];
  upstream({
    recommendations: rows,
    references: [reference('CYP2C19', 'Poor'), reference('OTHER', 'Normal')],
  });
  expect(
    await success({
      mode: 'results',
      geneResults: {
        CYP2C19: { kind: 'phenotype', value: 'Poor' },
        OTHER: { kind: 'phenotype', value: 'Normal' },
      },
    }),
  ).toMatchObject({
    status: 'matched',
    items: [rows[0]],
    incompleteMatches: [{ recommendationId: 2, missingGenes: ['TPMT'] }],
    incompletePage: { total: 1, returned: 1, nextOffset: null },
  });
});

it.each(['drug', 'results'] as const)(
  'applies overlap, conflict and completeness per row in %s mode',
  async (mode) => {
    const rows = [
      recommendation(1, { G: 'Poor' }),
      recommendation(2, { G: 'Poor', MISSING: 'Normal' }),
      recommendation(3, { OTHER: 'Normal' }),
      recommendation(4, { G: 'Normal' }),
      recommendation(5, { G: 'Poor', H: 'Normal' }),
    ];
    upstream({
      recommendations: rows,
      references: [reference('G', 'Poor'), reference('H', 'Poor')],
    });
    const input = {
      mode,
      drugId: 'D1',
      geneResults: {
        G: { kind: 'phenotype' as const, value: 'Poor' },
        H: { kind: 'phenotype' as const, value: 'Poor' },
      },
      limit: 1,
      incompleteLimit: 1,
    };
    expect(await success(input)).toMatchObject({
      status: 'matched',
      items: [rows[0]],
      page: { total: 1 },
      incompleteMatches: [{ recommendationId: 2, missingGenes: ['MISSING'] }],
      incompletePage: { total: 1 },
    });
    expect(await success({ ...input, offset: 10, incompleteOffset: 10 })).toMatchObject({
      status: 'matched',
      items: [],
      page: { total: 1, nextOffset: null },
      incompleteMatches: [],
      incompletePage: { total: 1, nextOffset: null },
    });
  },
);

it('pages matched and incomplete results independently without losing global status', async () => {
  const rows = Array.from({ length: 107 }, (_, i) =>
    recommendation(i + 1, i < 3 ? { G: 'Poor' } : { G: 'Poor', MISSING: 'Normal' }),
  );
  const { calls } = upstream({ recommendations: rows, references: [reference('G', 'Poor')] });
  const input = {
    mode: 'results' as const,
    geneSymbol: 'G',
    phenotype: 'Poor',
    limit: 1,
    incompleteLimit: 100,
  };
  expect(await success(input)).toMatchObject({
    items: [rows[0]],
    page: { total: 3, nextOffset: 1 },
    incompletePage: { total: 104, returned: 100, nextOffset: 100 },
  });
  expect(await success({ ...input, offset: 2, incompleteOffset: 100 })).toMatchObject({
    items: [rows[2]],
    page: { nextOffset: null },
    incompletePage: { returned: 4, nextOffset: null },
  });
  expect(await success({ ...input, offset: 1000, incompleteOffset: 1000 })).toMatchObject({
    status: 'matched',
    items: [],
    incompleteMatches: [],
    incompletePage: { total: 104, returned: 0, nextOffset: null },
  });
  expect(calls.some((url) => url.searchParams.get('offset') === '100')).toBe(true);
});

it('clamps both page budgets independently before slicing complete matched and diagnostic sets', async () => {
  const rows = Array.from({ length: 509 }, (_, i) =>
    recommendation(i + 1, i < 405 ? { G: 'Poor' } : { G: 'Poor', MISSING: 'Normal' }),
  );
  upstream({ recommendations: rows, references: [reference('G', 'Poor')] });
  const input = {
    mode: 'results' as const,
    geneSymbol: 'G',
    phenotype: 'Poor',
    limit: 401,
    incompleteLimit: 2001,
  };
  expect(await success(input)).toMatchObject({
    effectiveQuery: { limit: 400, incompleteLimit: 2000 },
    cap: 400,
    items: rows.slice(0, 400),
    page: { limit: 400, total: 405, nextOffset: 400 },
    incompletePage: { limit: 2000, total: 104, returned: 104, nextOffset: null },
    notices: expect.arrayContaining([
      'Requested limit 401 was reduced to 400, the most this tool returns per call.',
      'Requested incompleteLimit 2001 was reduced to 2000, the most this tool returns per call.',
    ]),
  });
  expect(await success({ ...input, offset: 400, incompleteOffset: 100 })).toMatchObject({
    items: rows.slice(400, 405),
    page: { nextOffset: null },
    incompletePage: { returned: 4, nextOffset: null },
  });
  expect(await success({ ...input, offset: 404, incompleteOffset: 103 })).toMatchObject({
    items: [rows[404]],
    incompleteMatches: [{ recommendationId: 509, missingGenes: ['MISSING'] }],
  });
  expect(await success({ ...input, offset: 999, incompleteOffset: 999 })).toMatchObject({
    status: 'matched',
    items: [],
    incompleteMatches: [],
    page: { total: 405 },
    incompletePage: { total: 104 },
  });
});

it('retains decimal-equivalent scores and phenotype distinctions without inferring scores', async () => {
  const rows = ['0', '0.0', '>0'].map((score, i) => ({
    ...recommendation(i + 1, { G: score }),
    activityscore: { G: score },
    phenotypes: { G: 'Poor' },
  }));
  upstream({
    recommendations: rows,
    references: rows.map((row) => reference('G', 'Poor', row.activityscore.G, row.id)),
  });
  expect(await success({ mode: 'results', geneSymbol: 'G', activityScore: 0 })).toMatchObject({
    items: rows.slice(0, 2),
  });
  expect(await success({ mode: 'results', geneSymbol: 'G', phenotype: 'Poor' })).toMatchObject({
    items: rows,
  });
});

it('excludes conflicts, preserves complete HLA identities and honors a drug filter', async () => {
  const row = {
    ...recommendation(1, { 'HLA-B': '*57:01 positive', G: 'Normal' }),
    allelestatus: { 'HLA-B': 'HLA-B*57:01 positive' },
  };
  upstream({
    recommendations: [
      row,
      { ...row, id: 2, drugid: 'D2', drug: { ...row.drug, drugid: 'D2', name: 'other' } },
    ],
    references: [reference('HLA-B', '*57:01 positive'), reference('G', 'Poor')],
  });
  expect(
    await success({
      mode: 'results',
      drugId: 'D1',
      geneResults: { 'HLA-B': { kind: 'alleleStatus', value: 'HLA-B*57:01 positive' } },
    }),
  ).toMatchObject({
    status: 'incomplete',
    items: [],
    incompleteMatches: [{ recommendationId: 1, missingGenes: ['G'] }],
  });
  expect(
    await success({
      mode: 'results',
      geneResults: {
        'HLA-B': { kind: 'alleleStatus', value: '*57:01 positive' },
        G: { kind: 'phenotype', value: 'Poor' },
      },
    }),
  ).toMatchObject({ status: 'no_match', items: [], incompleteMatches: [] });
});

it.each([
  { mode: 'results' as const },
  { mode: 'results' as const, phenotype: 'Poor' },
  { mode: 'results' as const, geneSymbol: 'G' },
  { mode: 'results' as const, genotype: { G: '*1/*1' } },
])('rejects invalid result combinations before fetch: %j', async (input) => {
  const { fetch } = upstream({});
  await failure(input, 'invalid_selector');
  expect(fetch).not.toHaveBeenCalled();
});

it.each(
  (['recommendations', 'test_alerts'] as const).flatMap((view) => [
    { view, mode: 'results' as const, geneSymbol: 'G', phenotype: 'Poor' },
    { view, mode: 'genotype' as const, genotype: { G: '*1/*2' } },
  ]),
)('keeps an established no match when the drug table check fails: %j', async (input) => {
  vi.useFakeTimers();
  const serve = () =>
    upstream({
      references: [reference('G', 'Poor')],
      diplotypes: [diplotype('G', '*1/*2', 'Poor')],
    });
  const table = input.view === 'test_alerts' ? '/v1/test_alert' : '/v1/recommendation';
  const isTableCheck = (url: URL) =>
    url.pathname === table && url.searchParams.get('limit') === '2';

  const checked = serve();
  expect(await success({ ...input, drugId: 'D1' })).toMatchObject({
    status: 'no_match',
    notices: [expect.stringContaining('This CPIC drug has no tabulated')],
  });
  expect(checked.calls.filter(isTableCheck)).toHaveLength(1);

  const failing = serve();
  intercept(failing, isTableCheck, async () => Response.json({}, { status: 503 }));
  const pending = success({ ...input, drugId: 'D1' });
  await vi.runAllTimersAsync();
  expect(await pending).toMatchObject({
    status: 'no_match',
    page: { total: 0 },
    notices: [
      expect.stringMatching(
        /^No (recommendations|test alerts) matched\. .* Whether this drug has any tabulated rows could not be checked during this call\.$/,
      ),
    ],
  });
  expect(failing.calls.filter(isTableCheck)).toHaveLength(3);

  const controller = new AbortController();
  const reason = new Error('caller left');
  intercept(serve(), isTableCheck, async () => {
    setTimeout(() => controller.abort(reason), 100);
    return Response.json({}, { status: 503 });
  });
  const cancelled = thrown({ ...input, drugId: 'D1' }, controller.signal);
  await vi.runAllTimersAsync();
  expect(await cancelled).toBe(reason);
});
