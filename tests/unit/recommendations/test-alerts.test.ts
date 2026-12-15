/** @fileoverview Opt-in source alerts and unchanged default recommendation contract.
 * @module tests/unit/recommendations/test-alerts.test
 */

import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { createMockContext, runToolContract } from '@cyanheads/mcp-ts-core/testing';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { getRecommendationsTool } from '@/mcp-server/tools/definitions/get-recommendations.tool.js';
import { CpicService, initCpicService } from '@/services/cpic/cpic-service.js';
import { getRecommendations } from '@/services/cpic/recommendations.js';
import { stall } from '../stall.js';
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

function alert(id = 1, keys: Record<string, string> = { CYP2C19: 'Poor' }) {
  return {
    id,
    drugid: 'D1',
    population: 'general',
    cdscontext: 'Post-test',
    genes: Object.keys(keys),
    phenotype: keys,
    lookupkey: keys,
    activityscore: {},
    allelestatus: {},
    alerttext: ['First **source**\r\n', 'Second\n\nordered  ', 'n/a'],
    version: 3,
  };
}

it('returns ordered complete alert records without recommendation joins', async () => {
  const row = alert();
  const { calls } = upstream({ alerts: [row] });
  const result = await success({ mode: 'drug', drugId: 'D1', view: 'test_alerts' });
  expect(result).toMatchObject({
    status: 'exploratory',
    alerts: [row],
    items: [],
    incompleteMatches: [],
    incompleteAlerts: [],
    shown: 1,
  });
  expect(calls.map((url) => url.pathname)).toEqual(['/v1/drug', '/v1/test_alert']);
  expect(result.provenance).toMatchObject({
    rowVersions: [{ path: '/alerts/0', requestIndex: 1, version: 3 }],
  });
});

it('matches singular phenotypes with row-local conflicts and independent incomplete pages', async () => {
  const rows = [
    alert(1),
    alert(2, { CYP2C19: 'Poor', TPMT: 'Normal' }),
    alert(3, { CYP2C19: 'Poor', TPMT: 'Poor' }),
    alert(4, { CYP2C19: 'Normal', TPMT: 'Normal' }),
    alert(5, { OTHER: 'Poor' }),
  ];
  upstream({
    alerts: rows,
    references: [reference('CYP2C19', 'Poor'), reference('TPMT', 'Normal')],
  });
  const input = {
    mode: 'results' as const,
    view: 'test_alerts' as const,
    geneResults: { CYP2C19: { kind: 'phenotype' as const, value: 'Poor' } },
    incompleteLimit: 1,
  };
  const first = await success(input);
  expect(first).toMatchObject({
    status: 'matched',
    alerts: [rows[0]],
    items: [],
    incompleteMatches: [],
    incompleteAlerts: [{ testAlertId: 2, drugId: 'D1', missingGenes: ['TPMT'] }],
    incompletePage: { total: 2, nextOffset: 1 },
  });
  expect(JSON.stringify(first)).not.toContain('testAlertId":4');
  const second = await success({ ...input, incompleteOffset: 1, offset: 99 });
  expect(second).toMatchObject({
    alerts: [],
    page: { total: 1, nextOffset: null },
    incompleteAlerts: [{ testAlertId: 3 }],
    incompletePage: { total: 2, nextOffset: null },
  });
  expect(second.notices).toEqual(expect.arrayContaining([expect.stringContaining('offset')]));
  expect(
    await success({
      ...input,
      geneResults: { ...input.geneResults, TPMT: { kind: 'phenotype', value: 'Normal' } },
    }),
  ).toMatchObject({ alerts: [rows[0], rows[1]], incompleteAlerts: [] });
});

it('discovers genotype alerts directly, deduplicates shared candidates and never infers omitted genes', async () => {
  const rows = [
    alert(1),
    alert(2, { CYP2C19: 'Poor', TPMT: 'Normal' }),
    alert(3, { CYP2C19: 'Poor', TPMT: 'No Result' }),
  ];
  const { calls } = upstream({
    alerts: rows,
    diplotypes: [diplotype('CYP2C19', '*1/*2', 'Poor'), diplotype('TPMT', '*1/*1', 'Normal')],
  });
  expect(
    await success({ mode: 'genotype', view: 'test_alerts', genotype: { CYP2C19: '*1/*2' } }),
  ).toMatchObject({
    alerts: [rows[0]],
    incompleteAlerts: [{ testAlertId: 2 }, { testAlertId: 3 }],
  });
  expect(
    await success({
      mode: 'genotype',
      view: 'test_alerts',
      genotype: { CYP2C19: '*1/*2', TPMT: '*1/*1' },
    }),
  ).toMatchObject({ alerts: [rows[0], rows[1]], incompleteAlerts: [] });
  expect(calls.some((url) => url.pathname.includes('recommendation'))).toBe(false);
});

it('preserves sparse fields, No CDS, explicit No Result and n/a during browsing', async () => {
  const sparse = {
    id: 1,
    drugid: 'D1',
    cdscontext: 'No CDS',
    alerttext: ['n/a'],
    genes: null,
    lookupkey: null,
    version: null,
  };
  const noResult = alert(2, { CYP2C19: 'No Result' });
  upstream({ alerts: [sparse, noResult] });
  expect(await success({ mode: 'drug', drugId: 'D1', view: 'test_alerts' })).toMatchObject({
    alerts: [sparse, noResult],
  });
});

it('retains HLA allele identity and rejects unsupported result kinds', async () => {
  const row = {
    ...alert(1, { 'HLA-B': '*57:01 positive' }),
    phenotype: {},
    allelestatus: { 'HLA-B': '*57:01 positive' },
  };
  upstream({
    alerts: [row],
    references: [reference('HLA-B', '*57:01 positive'), reference('HLA-B', '*15:02 positive')],
  });
  expect(
    await success({
      mode: 'results',
      view: 'test_alerts',
      geneResults: { 'HLA-B': { kind: 'alleleStatus', value: 'HLA-B *57:01 positive' } },
    }),
  ).toMatchObject({ alerts: [row] });
  expect(
    await success({
      mode: 'results',
      view: 'test_alerts',
      geneResults: { 'HLA-B': { kind: 'alleleStatus', value: '*15:02 positive' } },
    }),
  ).toMatchObject({
    alerts: [],
    status: 'incomplete',
    incompleteAlerts: [{ missingAlleles: [{ geneSymbol: 'HLA-B', allele: '*57:01' }] }],
  });
  await failure(
    {
      mode: 'results',
      view: 'test_alerts',
      geneResults: { 'HLA-B': { kind: 'phenotype', value: '*57:01 positive' } },
    },
    'unsupported_gene_result',
  );
});

it('characterizes the default response without an injected view or alert fields', async () => {
  const row = recommendation();
  upstream({ recommendations: [row] });
  const result = await success({ mode: 'drug', drugId: 'D1' });
  expect(Object.keys(result).sort()).toEqual([
    'cap',
    'clinicalCaveat',
    'effectiveQuery',
    'geneResolutions',
    'incompleteDrugs',
    'incompleteMatches',
    'incompletePage',
    'items',
    'notices',
    'page',
    'provenance',
    'shown',
    'status',
    'truncated',
  ]);
  expect(result.effectiveQuery).toEqual({
    mode: 'drug',
    drugId: 'D1',
    limit: 10,
    offset: 0,
    incompleteLimit: 25,
    incompleteOffset: 0,
  });
  expect(result.items).toEqual([row]);
  expect(result.page).toEqual({ limit: 10, offset: 0, returned: 1, total: 1, nextOffset: null });
  const explicit = await success({ mode: 'drug', drugId: 'D1', view: 'recommendations' });
  expect(explicit.items).toEqual(result.items);
  expect(explicit).not.toHaveProperty('alerts');
});

it('pages first, second, last and past-end alerts and keeps population/cap notices truthful', async () => {
  const rows = Array.from({ length: 51 }, (_, i) => alert(i + 1));
  upstream({ alerts: rows });
  const query = {
    mode: 'drug' as const,
    drugId: 'D1',
    view: 'test_alerts' as const,
    population: 'general',
    limit: 25,
  };
  for (const [offset, count, next] of [
    [0, 25, 25],
    [25, 25, 50],
    [50, 1, null],
    [51, 0, null],
  ] as const) {
    expect(await success({ ...query, offset })).toMatchObject({
      alerts: rows.slice(offset, offset + count),
      page: { offset, returned: count, total: 51, nextOffset: next },
      shown: count,
      truncated: next !== null,
    });
  }
  expect(await success({ ...query, limit: 999, incompleteLimit: 9999 })).toMatchObject({
    page: { limit: 400, returned: 51 },
    incompletePage: { limit: 2000 },
    notices: expect.arrayContaining([
      'Requested limit 999 was reduced to 400, the most this tool returns per call.',
      'Requested incompleteLimit 9999 was reduced to 2000, the most this tool returns per call.',
    ]),
  });
  expect(await success({ ...query, population: 'absent' })).toMatchObject({
    alerts: [],
    notices: [
      expect.stringContaining('Available source populations'),
      expect.stringContaining('Exploratory source test alerts'),
    ],
  });
});

it('distinguishes empty alert tables and invalid selectors before querying alerts', async () => {
  const { calls } = upstream({});
  const empty = await success({ mode: 'drug', drugId: 'D1', view: 'test_alerts' });
  expect(empty).toMatchObject({
    alerts: [],
    page: { total: 0 },
    notices: expect.arrayContaining([expect.stringContaining('no tabulated test alerts')]),
  });
  expect(JSON.stringify(empty.notices)).not.toContain('recommendation rows');
  await failure({ mode: 'drug', view: 'test_alerts' }, 'invalid_selector');
  const invalid = await runToolContract(getRecommendationsTool, {
    mode: 'drug',
    drugId: 'D1',
    view: 'test_alerts',
    limit: 0,
  });
  expect(invalid.isError).toBe(true);
  expect(calls.map((url) => url.pathname)).toEqual(['/v1/drug', '/v1/test_alert']);
});

it('supports phenotype and decimal score matching for source ACTIVITY_SCORE genes without conversion', async () => {
  const rows = ['0.5', '1.0'].map((score, i) => ({
    ...alert(i + 1, { CYP2D6: score }),
    phenotype: { CYP2D6: 'Intermediate' },
    activityscore: { CYP2D6: score },
  }));
  upstream({
    alerts: rows,
    references: [
      reference('CYP2D6', 'Intermediate', '0.5'),
      reference('CYP2D6', 'Intermediate', '1.0'),
    ],
  });
  expect(
    await success({
      mode: 'results',
      view: 'test_alerts',
      geneSymbol: 'CYP2D6',
      phenotype: 'Intermediate',
    }),
  ).toMatchObject({ alerts: rows });
  expect(
    await success({
      mode: 'results',
      view: 'test_alerts',
      geneSymbol: 'CYP2D6',
      activityScore: '+01.00',
    }),
  ).toMatchObject({ alerts: [rows[1]] });
});

it('honors an explicit alert phenotype even when the score label is absent from gene results', async () => {
  const direct = {
    ...alert(1, { CYP2D6: '>2.25' }),
    phenotype: { CYP2D6: 'Ultrarapid Metabolizer' },
    activityscore: { CYP2D6: '>2.25' },
  };
  upstream({
    alerts: [direct],
    references: [reference('CYP2D6', 'Ultrarapid Metabolizer', '≥3.0')],
  });
  expect(
    await success({
      mode: 'results',
      view: 'test_alerts',
      geneSymbol: 'CYP2D6',
      phenotype: 'Ultrarapid Metabolizer',
    }),
  ).toMatchObject({ alerts: [direct] });
});

it.each(['drug', 'results'] as const)(
  'matches every source score only for missing per-gene alert phenotypes in %s mode',
  async (mode) => {
    const scoreRow = (id: number, score: string, key = score) => ({
      ...alert(id, { CYP2C9: key }),
      phenotype: {},
      activityscore: { CYP2C9: score },
    });
    const zero = scoreRow(1, '0.0', '0');
    const half = { ...scoreRow(2, '0.5'), phenotype: null };
    const partial = {
      ...alert(3, { CYP2C9: '0.5', SLCO1B1: 'Normal' }),
      phenotype: { SLCO1B1: 'Normal' },
      activityscore: { CYP2C9: '0.5' },
      alerttext: ['withheld'],
    };
    const { calls } = upstream({
      alerts: [
        zero,
        half,
        partial,
        scoreRow(4, '0.5', '0.0'),
        { ...scoreRow(5, '0.5'), phenotype: { CYP2C9: 'Normal' } },
        scoreRow(6, 'No Result'),
        scoreRow(7, '1.5'),
        { ...scoreRow(8, '0.0'), activityscore: {} },
        { ...zero, id: 9, drugid: 'D2' },
      ],
      references: [
        reference('CYP2C9', 'Poor', '0.0'),
        reference('CYP2C9', 'Poor', '0.5'),
        reference('CYP2C9', 'Normal', '1.5'),
        reference('SLCO1B1', 'Normal'),
        reference('SLCO1B1', 'Low'),
      ],
    });
    const query = { mode, view: 'test_alerts' as const, drugId: 'D1' };
    const scalar = { ...query, geneSymbol: 'CYP2C9', phenotype: 'poor' };
    const result = await success({ ...scalar, limit: 1 });
    expect(result).toMatchObject({
      status: 'matched',
      effectiveQuery: scalar,
      alerts: [zero],
      page: { total: 2, nextOffset: 1 },
      incompleteAlerts: [{ testAlertId: 3, missingGenes: ['SLCO1B1'] }],
      incompletePage: { total: 1 },
      provenance: { rowVersions: [{ path: '/alerts/0', version: 3 }] },
    });
    expect(JSON.stringify(result)).not.toContain('withheld');
    const scans = calls.filter((url) => url.pathname.endsWith('/test_alert'));
    expect(scans).toHaveLength(1);
    expect(scans[0]?.searchParams.has('or')).toBe(mode === 'results');
    expect(await success({ ...scalar, offset: 1, incompleteOffset: 1 })).toMatchObject({
      alerts: [half],
      incompleteAlerts: [],
      incompletePage: { total: 1, nextOffset: null },
    });
    for (const value of ['Normal', 'Low']) {
      const panel = await success({
        ...query,
        geneResults: {
          CYP2C9: { kind: 'phenotype', value: 'Poor' },
          SLCO1B1: { kind: 'phenotype', value },
        },
      });
      expect(panel).toMatchObject({
        alerts: value === 'Normal' ? [zero, half, partial] : [zero, half],
        incompleteAlerts: [],
      });
    }
  },
);

it('keeps threshold and n/a labels literal and only matches scores linked to the phenotype', async () => {
  const rows = ['≥3.0', '3.0', '≥3', 'n/a', 'No Result'].map((score, i) => ({
    ...alert(i + 1, { CYP2D6: score }),
    phenotype: {},
    activityscore: { CYP2D6: score },
  }));
  upstream({
    alerts: rows,
    references: [
      reference('CYP2D6', 'Ultrarapid', '≥3.0'),
      reference('CYP2D6', 'Indeterminate', 'n/a'),
      reference('CYP2D6', 'Unscored'),
    ],
  });
  const query = { mode: 'results' as const, view: 'test_alerts' as const, geneSymbol: 'CYP2D6' };
  expect(await success({ ...query, phenotype: 'Ultrarapid' })).toMatchObject({ alerts: [rows[0]] });
  expect(await success({ ...query, phenotype: 'Indeterminate' })).toMatchObject({
    alerts: [rows[3]],
  });
  expect(await success({ ...query, phenotype: 'Unscored' })).toMatchObject({ status: 'no_match' });
  await failure({ ...query, phenotype: 'No Result' }, 'unsupported_gene_result');
});

it('fails closed on scan overflow and source shape failures at the HTTP seam', async () => {
  upstream({
    alerts: Array.from({ length: 2001 }, (_, i) => alert(i + 1)),
    references: [reference('CYP2C19', 'Poor')],
  });
  await failure(
    { mode: 'results', view: 'test_alerts', geneSymbol: 'CYP2C19', phenotype: 'Poor' },
    'query_too_broad',
  );
  upstream({
    alerts: [{ id: 1, drugid: 'D1', cdscontext: 'Post-test', alerttext: 'wrong shape' }],
  });
  const result = await runToolContract(getRecommendationsTool, {
    mode: 'drug',
    drugId: 'D1',
    view: 'test_alerts',
  });
  expect(result.structuredContent).toMatchObject({
    error: { code: JsonRpcErrorCode.SerializationError },
  });
});

it('preserves caller cancellation during candidate discovery and does not fetch later genes', async () => {
  const controller = new AbortController();
  const { fetch, calls } = upstream({
    alerts: [alert()],
    references: [reference('CYP2C19', 'Poor'), reference('TPMT', 'Normal')],
  });
  const original = fetch.getMockImplementation()!;
  fetch.mockImplementation(async (url: string) => {
    const result = await original(url);
    if (new URL(url).pathname.endsWith('/test_alert')) controller.abort();
    return result;
  });
  const result = await runToolContract(
    getRecommendationsTool,
    {
      mode: 'results',
      view: 'test_alerts',
      geneResults: {
        CYP2C19: { kind: 'phenotype', value: 'Poor' },
        TPMT: { kind: 'phenotype', value: 'Normal' },
      },
    },
    { context: { signal: controller.signal } },
  );
  expect(result.structuredContent).toMatchObject({
    error: { code: JsonRpcErrorCode.RequestCancelled },
  });
  expect(calls.filter((url) => url.pathname.endsWith('/test_alert'))).toHaveLength(1);
});

it.each([undefined, 'test_alerts'] as const)(
  'reports unknown caller genes as unsupported in view %s',
  async (view) => {
    const { calls } = upstream({ genes: [] });
    await failure(
      { mode: 'results', ...(view && { view }), geneSymbol: 'ZZZNOSUCHGENE', phenotype: 'Poor' },
      'unsupported_gene_result',
    );
    await failure(
      {
        mode: 'results',
        ...(view && { view }),
        geneResults: { ZZZNOSUCHGENE: { kind: 'phenotype', value: 'Poor' } },
      },
      'unsupported_gene_result',
    );
    expect(calls.map((url) => url.pathname)).toEqual(['/v1/gene', '/v1/gene']);
  },
);

it('points unresolved genotypes to the allele name substring selector', async () => {
  upstream({ diplotypes: [] });
  const result = await success({
    mode: 'genotype',
    view: 'test_alerts',
    genotype: { CYP2D6: '*1/*999' },
  });
  expect(result).toMatchObject({
    status: 'unresolved',
    geneResolutions: [{ guidance: expect.stringContaining('nameContains') }],
    notices: [expect.stringContaining('nameContains')],
  });
});

it('uses source lookup keys for genotype alerts without requiring RPC-only allele counts', async () => {
  const resolved = diplotype('CYP2C19', '*1/*2', 'Poor');
  const { diplotypekey: _counts, ...withoutCounts } = resolved;
  upstream({ alerts: [alert()], diplotypes: [withoutCounts] });
  expect(
    await success({ mode: 'genotype', view: 'test_alerts', genotype: { CYP2C19: '*1/*2' } }),
  ).toMatchObject({ alerts: [alert()], status: 'matched' });
});

it('never substitutes the recommendation phenotype column for a missing alert phenotype', async () => {
  const { phenotype: _phenotype, ...row } = { ...alert(), phenotypes: { CYP2C19: 'Poor' } };
  upstream({ alerts: [row], references: [reference('CYP2C19', 'Poor')] });
  expect(
    await success({
      mode: 'drug',
      drugId: 'D1',
      view: 'test_alerts',
      geneSymbol: 'CYP2C19',
      phenotype: 'Poor',
    }),
  ).toMatchObject({ status: 'no_match', alerts: [] });
});

it('withholds every incomplete alert text and preserves diagnostic past-end totals', async () => {
  const row = {
    ...alert(1, { CYP2C19: 'Poor', TPMT: 'Normal' }),
    alerttext: ['WITHHELD source alert'],
  };
  upstream({ alerts: [row], references: [reference('CYP2C19', 'Poor')] });
  const input = {
    mode: 'results' as const,
    view: 'test_alerts' as const,
    geneSymbol: 'CYP2C19',
    phenotype: 'Poor',
  };
  const first = await success(input);
  expect(first).toMatchObject({
    status: 'incomplete',
    alerts: [],
    incompleteAlerts: [{ testAlertId: 1, missingGenes: ['TPMT'] }],
  });
  expect(JSON.stringify(first)).not.toContain('WITHHELD');
  expect(await success({ ...input, incompleteOffset: 999 })).toMatchObject({
    status: 'incomplete',
    alerts: [],
    incompleteAlerts: [],
    incompletePage: { total: 1, nextOffset: null },
  });
});

it('fails closed when a source trigger gene is missing from the alert lookup key', async () => {
  upstream({
    alerts: [{ ...alert(), genes: ['CYP2C19', 'TPMT'] }],
    references: [reference('CYP2C19', 'Poor')],
  });
  const result = await runToolContract(getRecommendationsTool, {
    mode: 'results',
    view: 'test_alerts',
    geneSymbol: 'CYP2C19',
    phenotype: 'Poor',
  });
  expect(result.structuredContent).toMatchObject({
    error: { code: JsonRpcErrorCode.SerializationError },
  });
});

const panel = {
  mode: 'results',
  view: 'test_alerts',
  geneResults: { CYP2C19: { kind: 'phenotype', value: 'Poor' } },
} as const;
const isNameLookup = (url: URL) =>
  url.pathname === '/v1/drug' && url.searchParams.get('drugid')?.startsWith('in.(') === true;
/** Five matches and one withheld alert: known, shared, unlisted and absent drug IDs. */
function crossDrug() {
  const rows = [
    alert(1),
    { ...alert(2), drugid: 'D2' },
    { ...alert(3), drugid: 'unlisted' },
    { ...alert(4), drugid: null },
    alert(5),
  ];
  const withheld = { ...alert(6, { CYP2C19: 'Poor', TPMT: 'Normal' }), drugid: 'D3' };
  const source = upstream({
    alerts: [...rows, withheld],
    references: [reference('CYP2C19', 'Poor')],
    diplotypes: [diplotype('CYP2C19', '*2/*2', 'Poor')],
    drugs: [
      { drugid: 'D1', name: 'first drug', version: 41 },
      { drugid: 'D2', name: 'Second Drug' },
      { drugid: 'D3', name: 'third drug' },
    ],
  });
  return { rows, ...source };
}
/** 50 alerts on the first page and 180 withheld, each for a drug of its own. */
function manyDrugs() {
  const ids = Array.from({ length: 230 }, (_, i) => `M${i}`);
  return upstream({
    alerts: ids.map((drugid, i) => ({
      ...alert(i + 1, i < 50 ? { CYP2C19: 'Poor' } : { CYP2C19: 'Poor', TPMT: 'Normal' }),
      drugid,
    })),
    references: [reference('CYP2C19', 'Poor')],
    drugs: ids.map((drugid) => ({ drugid, name: `name ${drugid}` })),
  });
}

it.each([
  { mode: 'drug' },
  { mode: 'drug', geneSymbol: 'CYP2C19' },
  { mode: 'drug', geneSymbol: 'CYP2C19', phenotype: 'Poor' },
  { mode: 'results', geneSymbol: 'CYP2C19', phenotype: 'Poor' },
  { mode: 'genotype', genotype: { CYP2C19: '*2/*2' } },
] as const)('names the alerts of one drug from its resolved record: %j', async (input) => {
  const row = alert();
  const { calls } = upstream({
    alerts: [row],
    references: [reference('CYP2C19', 'Poor')],
    diplotypes: [diplotype('CYP2C19', '*2/*2', 'Poor')],
  });
  const result = await success({ ...input, view: 'test_alerts', drugName: 'EXAMPLE' });
  expect(result.alerts).toEqual([{ ...row, drugName: 'example' }]);
  expect(calls.filter((url) => url.pathname === '/v1/drug')).toHaveLength(1);
  const { requestUrls, rowVersions } = result.provenance as {
    requestUrls: string[];
    rowVersions: { path: string; requestIndex: number; version: number }[];
  };
  const version = rowVersions.find(({ path }) => path === '/alerts/0');
  expect(version).toMatchObject({ version: 3 });
  expect(requestUrls[version?.requestIndex ?? -1]).toContain('/v1/test_alert?');
});

it.each([
  panel,
  { mode: 'genotype', view: 'test_alerts', genotype: { CYP2C19: '*2/*2' } },
] as const)(
  'names cross-drug alerts and withheld alerts from one lookup after the alerts: $mode',
  async (input) => {
    const { rows, calls } = crossDrug();
    const result = await success(input);
    expect(result).toMatchObject({
      status: 'matched',
      page: { total: 5 },
      incompleteAlerts: [{ testAlertId: 6, drugId: 'D3', drugName: 'third drug' }],
      incompleteDrugs: [{ drugId: 'D3', drugName: 'third drug', rowCount: 1 }],
    });
    expect(result.alerts).toEqual([
      { ...rows[0], drugName: 'first drug' },
      { ...rows[1], drugName: 'Second Drug' },
      rows[2],
      rows[3],
      { ...rows[4], drugName: 'first drug' },
    ]);
    expect(JSON.stringify(result.notices)).not.toContain('names could not be retrieved');
    expect(calls.at(-1)?.searchParams.get('drugid')).toBe('in.("D1","D2","unlisted","D3")');
    expect(calls.filter((url) => url.pathname === '/v1/drug')).toHaveLength(1);
    expect(
      (result.provenance as { rowVersions: { path: string; version: number }[] }).rowVersions
        .filter(({ path }) => path.startsWith('/alerts/'))
        .map(({ path, version }) => [path, version]),
    ).toEqual([0, 1, 2, 3, 4].map((index) => [`/alerts/${index}`, 3]));

    calls.length = 0;
    expect(await success({ ...input, limit: 1, offset: 1 })).toMatchObject({
      alerts: [{ id: 2, drugName: 'Second Drug' }],
    });
    expect(calls.at(-1)?.searchParams.get('drugid')).toBe('in.("D2","D3")');
  },
);

it('requests no names without a visible or withheld alert, or in the recommendations view', async () => {
  const row = { ...recommendation(1, { CYP2C19: 'Poor' }), drugid: 'D1' };
  const { calls } = upstream({
    alerts: [alert(), { ...alert(2), drugid: null }],
    recommendations: [row, recommendation(2, { CYP2C19: 'Poor', TPMT: 'Normal' })],
    references: [reference('CYP2C19', 'Poor'), reference('CYP2C19', 'Normal')],
  });
  expect(await success({ ...panel, offset: 2 })).toMatchObject({ alerts: [], page: { total: 2 } });
  expect(await success({ ...panel, offset: 1 })).toMatchObject({ alerts: [{ drugid: null }] });
  expect(
    await success({ ...panel, geneResults: { CYP2C19: { kind: 'phenotype', value: 'Normal' } } }),
  ).toMatchObject({ status: 'no_match', alerts: [] });
  const recommendations = await success({ ...panel, view: 'recommendations' });
  expect(recommendations.items).toEqual([row]);
  expect(recommendations).toMatchObject({ incompleteMatches: [{ drugName: 'example' }] });
  expect(calls.filter((url) => url.pathname === '/v1/drug')).toEqual([]);
});

it.each([
  { failure: 'an upstream error', respond: async () => Response.json({}, { status: 503 }) },
  { failure: 'a malformed body', respond: async () => new Response('{bad') },
  { failure: 'request timeouts', respond: stall },
  { failure: 'the workflow deadline', respond: stall, pace: 9_900 },
])('loses only the drug names to $failure', async ({ respond, pace }) => {
  vi.useFakeTimers();
  const { rows, calls, fetch } = crossDrug();
  if (pace !== undefined) {
    const serve = fetch.getMockImplementation()!;
    let stalled = false;
    // One stalled attempt and three slow answers leave the names less than their own time limit.
    fetch.mockImplementation(async (input, init) => {
      if (!stalled) {
        stalled = true;
        return stall(input, init ?? {});
      }
      await new Promise((resolve) => setTimeout(resolve, pace));
      return serve(input, init);
    });
  }
  intercept({ calls, fetch }, isNameLookup, respond);
  const started = Date.now();
  const pending = success(panel).then((result) => ({ result, elapsed: Date.now() - started }));
  await vi.runAllTimersAsync();
  const { result, elapsed } = await pending;
  if (pace !== undefined) expect(elapsed).toBe(45_000);
  expect(calls.filter(isNameLookup).length).toBeGreaterThan(0);
  expect(result).toMatchObject({
    status: 'matched',
    page: { total: 5, returned: 5 },
    incompletePage: { total: 1, returned: 1 },
    notices: [
      'Test alerts require additional gene results. Supply results for the listed missingGenes or missingAlleles; omitted results are never assumed normal, negative or No Result.',
      'CPIC drug names could not be retrieved for 4 of 4 drug IDs in this result. Those records keep their drug IDs without drugName. Repeat the call to look the names up again.',
    ],
  });
  expect(result.alerts).toEqual(rows);
  expect(result.incompleteAlerts).toEqual([
    { testAlertId: 6, drugId: 'D3', missingGenes: ['TPMT'] },
  ]);
  expect(result.incompleteDrugs).toEqual([{ drugId: 'D3', missingGenes: ['TPMT'], rowCount: 1 }]);
});

it('looks names up in lists of at most 100 IDs and keeps the names of every list that answers', async () => {
  vi.useFakeTimers();
  const query = { ...panel, limit: 50, incompleteLimit: 100 };
  const lists = (calls: URL[]) =>
    calls
      .filter(isNameLookup)
      .map((url) => JSON.parse(`[${url.searchParams.get('drugid')?.slice(4, -1)}]`) as string[]);
  const healthy = manyDrugs();
  const complete = await success(query);
  expect(lists(healthy.calls).map((list) => list.length)).toEqual([100, 100, 30]);
  expect(new Set(lists(healthy.calls).flat()).size).toBe(230);
  expect(complete.incompleteDrugs).toHaveLength(180);
  expect(complete.incompleteDrugs).toEqual(
    Array.from({ length: 180 }, (_, i) =>
      expect.objectContaining({ drugId: `M${i + 50}`, drugName: `name M${i + 50}` }),
    ),
  );

  const partial = manyDrugs();
  intercept(
    partial,
    (url) => isNameLookup(url) && url.searchParams.get('drugid')!.includes('"M100"'),
    async () => Response.json({}, { status: 503 }),
  );
  const pending = success(query);
  await vi.runAllTimersAsync();
  const result = await pending;
  expect(result.alerts).toEqual(complete.alerts);
  expect(
    (result.incompleteDrugs as { drugId: string; drugName?: string }[])
      .filter(({ drugName }) => drugName === undefined)
      .map(({ drugId }) => drugId),
  ).toEqual(Array.from({ length: 100 }, (_, i) => `M${i + 100}`));
  expect(result).toMatchObject({
    page: { total: 50 },
    incompletePage: { total: 180 },
    notices: [
      expect.stringContaining('Test alerts require additional gene results.'),
      'CPIC drug names could not be retrieved for 100 of 230 drug IDs in this result. Those records keep their drug IDs without drugName. Repeat the call to look the names up again.',
    ],
  });
});

it.each([
  { spare: 0, named: 0, notice: '230 of 230' },
  { spare: 1, named: 50, notice: '130 of 230' },
])(
  'spends only the attempts the alerts left on names: $spare remaining',
  async ({ spare, named, notice }) => {
    const { calls } = manyDrugs();
    const result = await new CpicService().workflow(createMockContext(), async (workflow) => {
      // The gene, its results and three alert pages take five of the 100 attempts.
      for (let used = 0; used < 95 - spare; used++) await workflow.page('guideline');
      return getRecommendations(workflow, {
        ...panel,
        limit: 50,
        offset: 0,
        incompleteLimit: 100,
        incompleteOffset: 0,
      });
    });
    expect(calls).toHaveLength(100);
    expect(result).toMatchObject({ page: { total: 50 }, incompletePage: { total: 180 } });
    expect(result.notices.at(-1)).toContain(`could not be retrieved for ${notice} drug IDs`);
    expect('alerts' in result && result.alerts.filter((row) => row.drugName)).toHaveLength(named);
  },
);

it.each(['request', 'retry wait'] as const)(
  'fails the call when the caller cancels during a name lookup %s',
  async (stage) => {
    vi.useFakeTimers();
    const controller = new AbortController();
    const reason = new Error('caller left');
    const source = manyDrugs();
    intercept(source, isNameLookup, (url, init) => {
      setTimeout(() => controller.abort(reason), 100);
      return stage === 'request'
        ? stall(url, init)
        : Promise.resolve(Response.json({}, { status: 503 }));
    });
    const pending = thrown({ ...panel, limit: 50 }, controller.signal);
    await vi.runAllTimersAsync();
    expect(await pending).toBe(reason);
    // Two lists may run at once, so the third is still queued when the caller leaves mid-request.
    expect(source.calls.filter(isNameLookup)).toHaveLength(stage === 'request' ? 2 : 3);
  },
);
