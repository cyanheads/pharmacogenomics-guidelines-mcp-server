/** @fileoverview Empty recommendation causes and diagnostic lookup boundaries.
 * @module tests/unit/recommendations/notices.test
 */
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { initCpicService } from '@/services/cpic/cpic-service.js';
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
afterEach(() => vi.unstubAllGlobals());

it('characterizes unresolved drugs as successful no_match', async () => {
  upstream({ drugs: [] });
  expect(await success({ mode: 'drug', drugName: 'typo' })).toMatchObject({
    status: 'no_match',
    items: [],
  });
});

it('explains unresolved drugs rather than suggesting phenotype retries', async () => {
  upstream({ drugs: [] });
  expect(await success({ mode: 'drug', drugName: 'typo' })).toMatchObject({
    notices: [expect.stringContaining('No exact CPIC drug')],
  });
});

it('names source guideline coverage only when the diagnostic relation exists', async () => {
  upstream({ recommendations: [], guidelines: [recommendation().guideline] });
  const result = await success({ mode: 'drug', drugId: 'D1' });
  expect(JSON.stringify(result.notices)).toContain('Source guideline');
  expect(JSON.stringify(result.notices)).toContain('https://example.org/a_(b)?x=1&y=2');
});

it('names pair-linked source guidelines in the no-table notice', async () => {
  const direct = recommendation().guideline!;
  const linked = { ...direct, id: 8, name: 'Pair guideline', url: 'https://example.org/pair' };
  upstream({
    recommendations: [],
    guidelines: [direct, linked],
    pairs: [
      { pairid: 1, drugid: 'D1', guidelineurl: linked.url },
      { pairid: 2, drugid: 'D1', guidelineurl: linked.url },
    ],
  });
  const result = await success({ mode: 'drug', drugId: 'D1' });
  expect(result.notices).toEqual(
    expect.arrayContaining([
      expect.stringContaining('Source guideline'),
      expect.stringContaining('Pair guideline'),
      expect.stringContaining(linked.url),
    ]),
  );
});

it('names exact source populations and distinguishes past-end from missing rows', async () => {
  upstream({ recommendations: [recommendation(), { ...recommendation(2), population: null }] });
  const result = await success({ mode: 'drug', drugId: 'D1', population: 'wrong' });
  expect(JSON.stringify(result.notices)).toContain('Available source populations');
  expect(JSON.stringify(result.notices)).toContain(' general ');
  expect(JSON.stringify(result.notices)).toContain('null');
  expect(await success({ mode: 'drug', drugId: 'D1', offset: 5000 })).toMatchObject({
    notices: expect.arrayContaining([expect.stringContaining('past the last row')]),
  });
});

it.each([
  { view: 'recommendations', activityScore: 1 },
  { view: 'recommendations', phenotype: 'Poor', population: 'general' },
  { view: 'test_alerts', activityScore: 1 },
  { view: 'test_alerts', phenotype: 'Poor', population: 'general' },
] as const)('explains an empty table for a result without a gene: %j', async (result) => {
  const { calls } = upstream({
    recommendations: [],
    alerts: [],
    guidelines: [recommendation().guideline],
    references: [reference('G', 'Poor', '1')],
  });
  const bare = await success({ mode: 'drug', drugId: 'D1', ...result });
  expect(bare).toMatchObject({
    status: 'no_match',
    items: [],
    page: { offset: 0, returned: 0, total: 0, nextOffset: null },
    incompletePage: { total: 0 },
    notices: [
      result.view === 'test_alerts'
        ? 'This CPIC drug has no tabulated test alerts. Call pgx_get_guideline by drug to inspect source guideline coverage.'
        : expect.stringMatching(
            /no tabulated recommendation rows.*Source guideline.*https:\/\/example\.org\/a_\(b\)\?x=1&y=2/,
          ),
    ],
  });
  expect(calls.map((url) => url.pathname)).not.toContain('/v1/gene');
  expect(calls.map((url) => url.pathname)).not.toContain('/v1/gene_result');
  const named = await success({ mode: 'drug', drugId: 'D1', geneSymbol: 'G', ...result });
  const answer = ({ effectiveQuery: _query, provenance: _source, ...rest }: typeof bare) => rest;
  expect(answer(bare)).toEqual(answer(named));
});

it.each(['recommendations', 'test_alerts'] as const)(
  'infers or asks for the gene of a result only from the rows a drug has in %s',
  async (view) => {
    const row = (id: number, keys: Record<string, string>) => ({
      ...recommendation(id, keys),
      cdscontext: 'Post-test',
      alerttext: ['alert'],
      genes: Object.keys(keys),
      phenotype: keys,
    });
    const source = (rows: ReturnType<typeof row>[]) =>
      upstream({ recommendations: rows, alerts: rows, references: [reference('G', 'Poor')] });
    const query = { mode: 'drug', drugId: 'D1', view } as const;

    source([row(1, { G: 'Poor', H: 'Poor' })]);
    expect(
      (await failure({ ...query, phenotype: 'Poor' }, 'gene_required')).structuredContent,
    ).toMatchObject({ error: { data: { availableGenes: ['G', 'H'] } } });

    source([row(1, { G: 'Poor' })]);
    expect(
      (await failure({ ...query, activityScore: 1 }, 'unsupported_gene_result')).structuredContent,
    ).toMatchObject({ error: { data: { field: 'activityScore', kind: 'activityScore' } } });
    expect(await success({ ...query, phenotype: 'Poor', population: 'absent' })).toMatchObject({
      status: 'no_match',
      notices: [expect.stringContaining('Available source populations')],
    });

    source([]);
    await failure({ ...query, geneSymbol: 'G', phenotype: 'Unlisted' }, 'unsupported_gene_result');

    upstream({ drugs: [] });
    const unresolved = await success({ mode: 'drug', drugName: 'typo', view, activityScore: 1 });
    expect(unresolved).toMatchObject({
      status: 'no_match',
      notices: [expect.stringContaining('No exact CPIC drug resolved.')],
    });
  },
);

it('does not invent missing guideline names or make diagnostic failures fatal', async () => {
  for (const guideline of [null, 7]) {
    const { fetch } = upstream({
      recommendations: [],
      drugs: [{ drugid: 'D1', name: 'example', guidelineid: guideline }],
      guidelines: [],
    });
    if (guideline !== null) {
      const original = fetch.getMockImplementation();
      fetch.mockImplementation(async (url: string) =>
        new URL(url).pathname.endsWith('/guideline') ? new Response('not JSON') : original!(url),
      );
    }
    const result = await success({ mode: 'drug', drugId: 'D1' });
    expect(result).toMatchObject({ status: 'exploratory', items: [] });
    expect(JSON.stringify(result.notices)).not.toContain('Source guideline');
    expect(JSON.stringify(result.notices)).toContain('no tabulated recommendation rows');
  }
});

const sourceGuideline = recommendation().guideline!;
const pairGuideline = {
  ...sourceGuideline,
  id: 8,
  name: 'Pair guideline',
  url: 'https://example.org/pair',
};
it('keeps the no-table notice unchanged when no pair links the drug to a guideline as Retired', async () => {
  upstream({
    recommendations: [],
    guidelines: [{ ...sourceGuideline, url: null }, pairGuideline],
    pairs: [
      { pairid: 1, drugid: 'D1', guidelineurl: pairGuideline.url, cpiclevel: 'A' },
      { pairid: 2, drugid: 'D1', guidelineurl: pairGuideline.url, cpiclevel: null },
      { pairid: 3, drugid: 'D1', guidelineurl: pairGuideline.url },
      { pairid: 4, drugid: 'D2', guidelineurl: pairGuideline.url, cpiclevel: 'Retired' },
      { pairid: 5, drugid: 'D1', guidelineurl: null, cpiclevel: 'Retired' },
      { pairid: 6, drugid: 'D1', guidelineurl: 'https://example.org/none', cpiclevel: 'Retired' },
    ],
  });
  expect((await success({ mode: 'drug', drugId: 'D1' })).notices).toContain(
    'This CPIC drug has no tabulated recommendation rows. Consult the source guidelines. Source guideline (pgx_get_guideline by ID 7) | Pair guideline (https://example.org/pair)',
  );
});

it.each([
  { mode: 'drug' },
  { mode: 'genotype', genotype: { CYP2C19: '*1/*2' } },
  { mode: 'results', geneSymbol: 'CYP2C19', phenotype: 'Normal' },
] as const)(
  'counts the drug’s own Retired pairs behind each guideline in $mode mode',
  async (selectors) => {
    const { calls } = upstream({
      recommendations: [],
      diplotypes: [diplotype()],
      references: [reference('CYP2C19', 'Normal')],
      guidelines: [sourceGuideline, pairGuideline],
      pairs: [
        { pairid: 1, drugid: 'D1', guidelineurl: sourceGuideline.url, cpiclevel: 'Retired' },
        { pairid: 2, drugid: 'D1', guidelineurl: pairGuideline.url, cpiclevel: 'Retired' },
        { pairid: 3, drugid: 'D1', guidelineurl: pairGuideline.url, cpiclevel: 'A' },
        { pairid: 4, drugid: 'D2', guidelineurl: pairGuideline.url, cpiclevel: 'Retired' },
      ],
    });
    expect((await success({ ...selectors, drugId: 'D1' })).notices).toContain(
      'This CPIC drug has no tabulated recommendation rows. Consult the source guidelines. Source guideline (https://example.org/a_(b)?x=1&y=2) [CPIC marks 1 of 1 gene–drug pairs linking this drug to this guideline as Retired] | Pair guideline (https://example.org/pair) [CPIC marks 1 of 2 gene–drug pairs linking this drug to this guideline as Retired]',
    );
    expect(calls.filter((url) => url.pathname === '/v1/pair_view')).toHaveLength(1);
    expect(calls.filter((url) => url.pathname === '/v1/guideline')).toHaveLength(2);
  },
);

it('keeps the fallback sentence when the guideline lookup fails', async () => {
  const source = upstream({ recommendations: [], guidelines: [sourceGuideline] });
  intercept(
    source,
    (url) => url.pathname === '/v1/pair_view',
    async () => new Response('not JSON'),
  );
  expect((await success({ mode: 'drug', drugId: 'D1' })).notices).toContain(
    'This CPIC drug has no tabulated recommendation rows. Call pgx_get_guideline by drug to inspect source guideline coverage. Guideline details could not be retrieved during this call.',
  );
});

it.each(['request', 'retry wait'] as const)(
  'fails the call when the caller cancels the guideline lookup during a %s',
  async (stage) => {
    vi.useFakeTimers();
    try {
      const controller = new AbortController();
      const reason = new Error('caller left');
      const source = upstream({ recommendations: [], guidelines: [sourceGuideline] });
      intercept(
        source,
        (url) => url.pathname === '/v1/pair_view',
        (url, init) => {
          setTimeout(() => controller.abort(reason), 100);
          return stage === 'request'
            ? stall(url, init)
            : Promise.resolve(Response.json({}, { status: 503 }));
        },
      );
      const pending = thrown({ mode: 'drug', drugId: 'D1' }, controller.signal).catch(String);
      await vi.runAllTimersAsync();
      const error = await pending;
      if (stage === 'retry wait') expect(error).toBe(reason);
      else expect(error).toMatchObject({ code: JsonRpcErrorCode.RequestCancelled });
      expect(source.calls.filter((url) => url.pathname === '/v1/pair_view')).toHaveLength(1);
    } finally {
      vi.useRealTimers();
    }
  },
);
