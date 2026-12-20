/**
 * @fileoverview Discovery contracts through real schemas, HTTP workflows and CommonMark output.
 * @module tests/unit/discovery/discovery-contract.test
 */
import { z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { runToolContract } from '@cyanheads/mcp-ts-core/testing';
import { Parser } from 'commonmark';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getRecommendationsTool } from '@/mcp-server/tools/definitions/get-recommendations.tool.js';
import { pgxGetGuideline } from '@/mcp-server/tools/definitions/pgx-get-guideline.tool.js';
import { pgxListReference } from '@/mcp-server/tools/definitions/pgx-list-reference.tool.js';
import { pgxSearchPairs } from '@/mcp-server/tools/definitions/pgx-search-pairs.tool.js';
import { initCpicService } from '@/services/cpic/cpic-service.js';
import { stall } from '../stall.js';

type Result = Awaited<ReturnType<typeof runToolContract>>;
function twin(result: Result) {
  expect(result.isError).not.toBe(true);
  const fences: unknown[] = [];
  let text = '';
  for (const block of result.content) {
    if (block.type !== 'text') continue;
    const walker = new Parser().parse(block.text).walker();
    for (let event = walker.next(); event; event = walker.next()) {
      if (event.entering && event.node.type === 'code_block' && event.node.info === 'json')
        fences.push(JSON.parse(event.node.literal ?? ''));
      if (event.entering && event.node.type === 'text') text += event.node.literal;
    }
  }
  const structured = result.structuredContent as Record<string, unknown>;
  const { effectiveQuery, notices, truncated, shown, cap, ...domain } = structured;
  expect(fences).toEqual([domain, effectiveQuery, notices]);
  expect(notices).toEqual(expect.any(Array));
  if (cap !== undefined) {
    expect(text).toContain(`cap: ${cap}`);
    expect(text).toContain(`shown: ${shown}`);
    expect(text).toContain(`truncated: ${truncated}`);
  }
  return structured;
}
function source(rows: unknown[], total = rows.length, offset = 0) {
  return Response.json(rows, {
    headers: {
      'content-range': rows.length
        ? `${offset}-${offset + rows.length - 1}/${total}`
        : `*/${total}`,
    },
  });
}
function network(route: (url: URL) => Response) {
  const requests: URL[] = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: string) => {
      const url = new URL(input);
      expect(url.origin).toBe('https://api.cpicpgx.org');
      requests.push(url);
      return route(url);
    }),
  );
  return requests;
}
const clinicalText = '  **source**\r\n```json\n{}\n```\n\nRead https://example.org/a_(b).  ';
const drug = {
  drugid: 'D1',
  name: 'Drug',
  rxnormid: null,
  atcid: ['B01AC04'],
  guidelineid: 1,
  version: 2,
  future: { nested: [null, clinicalText] },
};
const guideline = {
  id: 1,
  name: 'Guideline',
  url: 'https://example.org/g1',
  notesonusage: clinicalText,
  version: 3,
  future: { raw: '' },
};
const pair = {
  pairid: 1,
  drugid: 'D1',
  genesymbol: 'G',
  guidelineurl: guideline.url,
  cpiclevel: 'A',
  future: { clinicalText },
};

/** Filter and page the source tables a guideline lookup joins. */
function guidelineTables(tables: {
  drug: Record<string, unknown>[];
  guideline: Record<string, unknown>[];
  pair_view: Record<string, unknown>[];
}) {
  return network((url) => {
    const endpoint = url.pathname.slice('/v1/'.length);
    if (!Object.hasOwn(tables, endpoint)) throw new Error(`Unexpected source endpoint ${endpoint}`);
    const selected = tables[endpoint as keyof typeof tables].filter((row) =>
      [...url.searchParams].every(([key, value]) => {
        if (value.startsWith('eq.')) return String(row[key]) === value.slice(3);
        if (value.startsWith('in.('))
          return JSON.parse(`[${value.slice(4, -1)}]`).includes(row[key]);
        if (value.startsWith('cs.{'))
          return (row[key] as string[]).includes(JSON.parse(value.slice(4, -1)));
        return true;
      }),
    );
    const offset = Number(url.searchParams.get('offset'));
    const limit = Number(url.searchParams.get('limit'));
    return source(selected.slice(offset, offset + limit), selected.length, offset);
  });
}
function joinedGuidelineSource() {
  const secondGuideline = { ...guideline, id: 2, url: 'https://example.org/g2' };
  const secondDrug = { ...drug, drugid: 'D2', guidelineid: null };
  const requests = guidelineTables({
    guideline: [guideline, secondGuideline],
    drug: [drug, secondDrug],
    pair_view: [
      pair,
      { ...pair, pairid: 2, guidelineurl: secondGuideline.url },
      { ...pair, pairid: 3, drugid: secondDrug.drugid, guidelineurl: secondGuideline.url },
      { ...pair, pairid: 4, drugid: secondDrug.drugid, guidelineurl: secondGuideline.url },
      { ...pair, pairid: 5, guidelineurl: null },
      { ...pair, pairid: 6, guidelineurl: 'https://example.org/unmatched' },
    ],
  });
  return { requests, secondDrug, secondGuideline };
}
beforeEach(() => initCpicService());
afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe('pgx_search_pairs', () => {
  it('matches any ATC entry once, including class records but excluding NA', async () => {
    const member = { ...drug, atcid: ['A01AA01', 'N06AB04', 'N06AB05'] };
    const requests = network((url) => {
      if (url.pathname === '/v1/pair_view') return source([pair], 3, 1);
      if (url.searchParams.has('drugid')) return source([member]);
      return source([
        { drugid: 'C', name: 'class', atcid: ['N'] },
        member,
        { drugid: 'E', name: 'empty', atcid: [] },
        { drugid: 'M', name: 'missing' },
        { drugid: 'X', name: 'null', atcid: null },
        { drugid: 'Y', name: 'other', atcid: ['NA', 'A01AA01'] },
      ]);
    });
    const output = twin(
      await runToolContract(pgxSearchPairs, { atcId: ' aTc:n ', limit: 1, offset: 1 }),
    );
    expect(Object.fromEntries(requests[0]!.searchParams)).toMatchObject({
      select: 'drugid,name,atcid',
      atcid: 'not.is.null',
      offset: '0',
    });
    expect(Object.fromEntries(requests[1]!.searchParams)).toMatchObject({
      drugid: 'in.("C","D1")',
      offset: '1',
      cpiclevel: 'neq.Retired',
    });
    expect(requests[2]?.searchParams.get('select')).toBe('*');
    expect(output).toMatchObject({
      effectiveQuery: { atcId: 'N', atcMatch: 'prefix' },
      items: [{ ...pair, drug: member }],
      page: { total: 3, returned: 1, nextOffset: 2 },
      provenance: { rowVersions: [{ path: '/items/0/drug', requestIndex: 2, version: 2 }] },
    });
  });
  it('intersects identifiers before prefix matching and never falls back to the name', async () => {
    const requests = network(() => source([drug]));
    const output = twin(
      await runToolContract(pgxSearchPairs, {
        atcId: 'N06AB0',
        drugId: 'D1',
        rxnormId: 'RxNorm:2556',
        drugName: 'Drug',
      }),
    );
    expect(requests).toHaveLength(1);
    expect(Object.fromEntries(requests[0]!.searchParams)).toMatchObject({
      drugid: 'eq.D1',
      rxnormid: 'eq.2556',
      atcid: 'not.is.null',
    });
    expect(output).toMatchObject({
      items: [],
      effectiveQuery: { atcMatch: 'prefix' },
      page: { total: 0, nextOffset: null },
      notices: expect.arrayContaining([expect.stringContaining('No gene–drug pairs matched')]),
    });
  });
  it('matches the last drug at the scan cap and preserves past-end pair totals', async () => {
    const requests = network((url) => {
      if (url.pathname === '/v1/pair_view') return source([], 2);
      const offset = Number(url.searchParams.get('offset'));
      return source(
        Array.from({ length: Math.min(101, 500 - offset) }, (_, i) => ({
          drugid: String(offset + i),
          name: 'drug',
          atcid: [offset + i === 499 ? 'N06AB04' : 'A01AA01'],
        })),
        500,
        offset,
      );
    });
    const output = twin(await runToolContract(pgxSearchPairs, { atcId: 'N06AB', offset: 2 }));
    expect(requests.at(-1)?.searchParams.get('drugid')).toBe('in.("499")');
    expect(output).toMatchObject({
      page: { total: 2, returned: 0, nextOffset: null },
      notices: expect.arrayContaining([expect.stringContaining('past the last row')]),
    });
  });
  it('keeps literal NA membership and blank identifiers distinct', async () => {
    const requests = network(() => source([]));
    const literal = twin(await runToolContract(pgxSearchPairs, { atcId: ' ATC:na ' }));
    expect(literal.effectiveQuery).toMatchObject({ atcId: 'NA', atcMatch: 'exact' });
    expect(requests[0]?.searchParams.get('atcid')).toBe('cs.{"NA"}');
    const blank = twin(await runToolContract(pgxSearchPairs, { atcId: ' ' }));
    expect(requests[1]?.pathname).toBe('/v1/pair_view');
    expect(blank.effectiveQuery).not.toHaveProperty('atcId');
    expect(blank.effectiveQuery).not.toHaveProperty('atcMatch');
  });
  it('combines identifiers with AND, normalizes prefixes, escapes literal patterns and batches drugs', async () => {
    const requests = network((url) =>
      url.pathname.endsWith('/drug') ? source([drug]) : source([pair, { ...pair, pairid: 2 }]),
    );
    const output = twin(
      await runToolContract(pgxSearchPairs, {
        geneSymbol: ' g ',
        drugName: 'a.*(b)[c]$|?',
        drugId: ' D1 ',
        rxnormId: ' rxnorm:32968 ',
        atcId: ' atc:b01ac04 ',
        cpicLevel: 'A/B',
        pgxTesting: 'Testing Required',
        usedForRecommendation: 'Yes',
        provisional: false,
      }),
    );
    expect(requests).toHaveLength(3);
    expect(Object.fromEntries(requests[0]?.searchParams ?? [])).toMatchObject({
      drugid: 'eq.D1',
      rxnormid: 'eq.32968',
      atcid: 'cs.{"B01AC04"}',
    });
    expect(Object.fromEntries(requests[1]?.searchParams ?? [])).toMatchObject({
      genesymbol: 'eq.G',
      drugname: 'imatch.a\\.\\*\\(b\\)\\[c\\]\\$\\|\\?',
      cpiclevel: 'neq.Retired',
      provisional: 'eq.false',
      pgxtesting: 'eq.Testing Required',
      usedforrecommendation: 'eq.Yes',
      drugid: 'in.("D1")',
    });
    expect(requests[1]?.searchParams.getAll('cpiclevel')).toEqual(['eq.A/B', 'neq.Retired']);
    expect(output.items).toEqual([
      { ...pair, drug },
      { ...pair, pairid: 2, drug },
    ]);
    expect(output).toMatchObject({
      shown: 2,
      cap: 25,
      truncated: false,
      effectiveQuery: { geneSymbol: 'G', rxnormId: '32968', atcId: 'B01AC04', atcMatch: 'exact' },
    });
  });
  it.each([{ includeRetired: true }, { cpicLevel: 'Retired' }] as const)(
    'includes retired rows for %j',
    async (input) => {
      const requests = network(() => source([{ pairid: 1, drugid: null, cpiclevel: 'Retired' }]));
      const output = twin(await runToolContract(pgxSearchPairs, input));
      expect(requests[0]?.searchParams.getAll('cpiclevel')).not.toContain('neq.Retired');
      expect(output.notices).toEqual([]);
      expect(output.items).toEqual([{ pairid: 1, drugid: null, cpiclevel: 'Retired', drug: null }]);
    },
  );
  it('does not fall back when an identifier has no matching drug', async () => {
    const requests = network(() => source([]));
    const output = twin(
      await runToolContract(pgxSearchPairs, { rxnormId: '999', drugName: 'Drug' }),
    );
    expect(requests).toHaveLength(1);
    expect(output).toMatchObject({ items: [], shown: 0, page: { total: 0, nextOffset: null } });
  });
  it('fails closed when a pair names a missing drug', async () => {
    network((url) => source(url.pathname.endsWith('/pair_view') ? [pair] : []));
    const result = await runToolContract(pgxSearchPairs, {});
    expect(result.structuredContent).toMatchObject({
      error: { code: JsonRpcErrorCode.SerializationError },
    });
  });
  it('requests no drugs for a page whose pairs name none', async () => {
    const requests = guidelineTables({
      drug: [drug],
      guideline: [],
      pair_view: [1, 2].map((pairid) => ({ pairid, drugid: null, cpiclevel: 'C' })),
    });
    const output = twin(await runToolContract(pgxSearchPairs, {}));
    expect(output.items).toMatchObject([
      { pairid: 1, drug: null },
      { pairid: 2, drug: null },
    ]);
    expect(requests.map((url) => url.pathname)).toEqual(['/v1/pair_view']);
  });

  /** The drug IDs each request to `endpoint` filtered on. */
  const idLists = (requests: URL[], endpoint: string) =>
    requests.flatMap((url): string[][] => {
      const list = url.searchParams.get('drugid');
      return url.pathname === `/v1/${endpoint}` && list?.startsWith('in.')
        ? [JSON.parse(`[${list.slice(4, -1)}]`)]
        : [];
    });
  const classDrugs = (count: number) =>
    Array.from({ length: count }, (_, i) => ({ ...drug, drugid: `D${i}`, atcid: ['N06AB04'] }));

  it.each([
    { count: 100, lists: [100] },
    { count: 101, lists: [100, 1] },
    { count: 230, lists: [100, 100, 30] },
  ])('joins $count drugs to one page in lists of at most 100 IDs', async ({ count, lists }) => {
    const drugs = classDrugs(count);
    const pairs = [null, ...drugs, null, ...drugs].map((record, pairid) => ({
      pairid,
      drugid: record?.drugid ?? null,
      cpiclevel: 'C',
    }));
    const requests = guidelineTables({ drug: drugs, guideline: [], pair_view: pairs });
    const output = twin(await runToolContract(pgxSearchPairs, { limit: pairs.length }));
    expect(output.items).toEqual(
      pairs.map((row) => ({ ...row, drug: drugs.find((d) => d.drugid === row.drugid) ?? null })),
    );
    expect(output).toMatchObject({
      cap: pairs.length,
      truncated: false,
      page: { returned: pairs.length, total: pairs.length, nextOffset: null },
    });
    expect(idLists(requests, 'drug').map((ids) => ids.length)).toEqual(lists);
    expect(requests).toHaveLength(1 + lists.length);
  });
  it('fails closed when the second list of drugs is missing one', async () => {
    const drugs = classDrugs(150);
    guidelineTables({
      drug: drugs.filter(({ drugid }) => drugid !== 'D120'),
      guideline: [],
      pair_view: drugs.map(({ drugid }, pairid) => ({ pairid, drugid, cpiclevel: 'C' })),
    });
    const result = await runToolContract(pgxSearchPairs, { limit: 150 });
    expect(result.structuredContent).toMatchObject({
      error: {
        code: JsonRpcErrorCode.SerializationError,
        message: 'CPIC pair refers to a missing drug record.',
      },
    });
  });
  it.each([
    { count: 100, lists: [100] },
    { count: 101, lists: [100, 1] },
    { count: 230, lists: [100, 100, 30] },
  ])('pages the pairs of an ATC class of $count drugs in pair order', async ({ count, lists }) => {
    const drugs = classDrugs(count);
    // Pair order runs against drug order, so the last list holds the first pairs.
    const pairs = drugs.map((_, pairid) => ({
      pairid,
      drugid: `D${count - 1 - pairid}`,
      genesymbol: pairid % 10 === 9 ? 'OTHER' : 'G',
      cpiclevel: 'C',
      version: 5,
    }));
    const expected = pairs.filter(({ genesymbol }) => genesymbol === 'G');
    const tables = { drug: drugs, guideline: [], pair_view: pairs };
    const requests = guidelineTables(tables);
    const query = { atcId: 'N06', geneSymbol: 'g', limit: 40 };
    const output = twin(await runToolContract(pgxSearchPairs, { ...query, offset: 5 }));
    expect(output.items).toMatchObject(
      expected.slice(5, 45).map((row) => ({ ...row, drug: { drugid: row.drugid } })),
    );
    expect(output.page).toEqual({
      limit: 40,
      offset: 5,
      returned: 40,
      total: expected.length,
      nextOffset: 45,
    });
    expect(idLists(requests, 'pair_view').map((ids) => ids.length)).toEqual(lists);
    const { requestUrls, rowVersions } = output.provenance as {
      requestUrls: string[];
      rowVersions: { path: string; requestIndex: number; version: number }[];
    };
    const first = rowVersions.find(({ path }) => path === '/items/0');
    expect(first?.version).toBe(5);
    expect(requestUrls[first?.requestIndex ?? -1]).toContain('/v1/pair_view?');

    guidelineTables(tables);
    expect(twin(await runToolContract(pgxSearchPairs, { ...query, offset: 999 }))).toMatchObject({
      items: [],
      page: { returned: 0, total: expected.length, nextOffset: null },
      notices: [
        `Offset 999 is past the last row (total ${expected.length}); retry with a smaller offset.`,
        expect.stringContaining('Retired pairs are excluded'),
      ],
    });
  });
});

describe('pgx_get_guideline', () => {
  it.each([
    { by: 'id', guidelineId: 1 },
    { by: 'id', guidelineId: 1, view: 'pairs', offset: 2 },
    { by: 'id', guidelineId: 1, view: 'drugs' },
    { by: 'gene', geneSymbol: 'G' },
    { by: 'drug', drugId: 'D1' },
  ] as const)('keeps paper links and supplement origins for %j', async (input) => {
    const publications = [
      { id: 8, fulltextfile: null, supplements: null },
      {
        id: 9,
        url: null,
        fulltextfile: 'https://example.org/full.pdf',
        supplements: [
          { id: 1, url: 'https://example.org/appendix.pdf', description: clinicalText },
          { id: 2, url: 'https://example.org/calc.xls', description: null, version: 12 },
        ],
      },
      { id: 10, supplements: [] },
      { id: 11 },
    ];
    const requests = guidelineTables({
      guideline: [{ ...guideline, genes: ['G'], publications }],
      drug: [drug],
      pair_view: [pair],
    });
    const result = await runToolContract(pgxGetGuideline, input);
    const output = twin(result);
    expect(output.guidelines).toStrictEqual([
      { record: { ...guideline, genes: ['G'] }, publications, drugCount: 1, pairCount: 1 },
    ]);
    // On duplicate drug coverage, discovery keeps the pair-linked copy.
    const requestIndex = requests.findLastIndex((url) => url.pathname === '/v1/guideline');
    expect(requests[requestIndex]?.searchParams.get('select')).toContain(
      'supplements:publication_supplement(',
    );
    expect(output.provenance).toMatchObject({
      rowVersions: expect.arrayContaining([
        { path: '/guidelines/0/publications/1/supplements/1', version: 12, requestIndex },
      ]),
    });
    for (const file of ['full.pdf', 'appendix.pdf', 'calc.xls'])
      expect(JSON.stringify(result.content)).toContain(`](<https://example.org/${file}>)`);
  });
  it.each(['summary', 'drugs', 'pairs'] as const)(
    'retains ordered sparse citations and their origins in %s',
    async (view) => {
      const publications = [
        { id: 8, year: 2016, pmid: '002', doi: null, title: clinicalText, version: 7 },
        { id: 9, year: 2013, url: 'https://example.org/paper.pdf', version: 4 },
      ];
      const requests = network((url) =>
        source(url.pathname === '/v1/guideline' ? [{ ...guideline, publications }] : []),
      );
      const result = await runToolContract(pgxGetGuideline, { by: 'id', guidelineId: 1, view });
      const output = twin(result);
      expect(requests[0]?.searchParams.get('select')).toContain('publications:publication(');
      expect(output.guidelines).toEqual([
        { record: guideline, publications, drugCount: 0, pairCount: 0 },
      ]);
      expect(output.provenance).toMatchObject({
        rowVersions: expect.arrayContaining([
          { path: '/guidelines/0/record', version: 3, requestIndex: 0 },
          { path: '/guidelines/0/publications/0', version: 7, requestIndex: 0 },
          { path: '/guidelines/0/publications/1', version: 4, requestIndex: 0 },
        ]),
      });
      expect(JSON.stringify(result.content)).toContain('](<https://example.org/paper.pdf>)');
    },
  );
  it('keeps missing, null and empty publication lists distinct on gene lookups', async () => {
    const requests = network((url) =>
      source(
        url.pathname === '/v1/guideline'
          ? [
              guideline,
              { ...guideline, id: 2, publications: null },
              { ...guideline, id: 3, publications: [] },
            ]
          : [],
      ),
    );
    const output = twin(await runToolContract(pgxGetGuideline, { by: 'gene', geneSymbol: 'G' }));
    expect(requests[0]?.searchParams.get('select')).toContain('publications:publication(');
    expect(output.guidelines).toStrictEqual([
      { record: guideline, drugCount: 0, pairCount: 0 },
      { record: { ...guideline, id: 2 }, publications: null, drugCount: 0, pairCount: 0 },
      { record: { ...guideline, id: 3 }, publications: [], drugCount: 0, pairCount: 0 },
    ]);
  });
  it('keeps both no-table diagnostic lookups free of citation joins', async () => {
    const requests = network((url) => {
      switch (url.pathname) {
        case '/v1/drug':
          return source([drug]);
        case '/v1/pair_view':
          return source([pair]);
        case '/v1/guideline':
          return source([guideline]);
        default:
          return source([]);
      }
    });
    const result = await runToolContract(getRecommendationsTool, { mode: 'drug', drugId: 'D1' });
    expect(result.structuredContent).toMatchObject({
      notices: expect.arrayContaining([expect.stringContaining(guideline.url)]),
    });
    const lookups = requests.filter((url) => url.pathname === '/v1/guideline');
    expect(lookups.map((url) => url.searchParams.get('select'))).toEqual(['*', '*']);
  });
  it('unions exact drug relations before paging guideline summaries', async () => {
    const { secondGuideline } = joinedGuidelineSource();
    for (const [offset, record] of [guideline, secondGuideline].entries()) {
      expect(
        twin(
          await runToolContract(pgxGetGuideline, {
            by: 'drug',
            drugId: 'D1',
            limit: 1,
            offset,
          }),
        ),
      ).toMatchObject({
        found: true,
        guidelines: [{ record, drugCount: offset + 1 }],
        page: { total: 2, returned: 1, nextOffset: offset === 0 ? 1 : null },
      });
    }
    expect(
      twin(await runToolContract(pgxGetGuideline, { by: 'drug', drugId: 'D2' })),
    ).toMatchObject({
      found: true,
      guidelines: [{ record: secondGuideline, drugCount: 2, pairCount: 3 }],
    });
  });
  it('requests publications on both direct and pair-linked drug lookups', async () => {
    const { requests } = joinedGuidelineSource();
    twin(await runToolContract(pgxGetGuideline, { by: 'drug', drugId: 'D1' }));
    const lookups = requests.filter((url) => url.pathname === '/v1/guideline');
    expect(lookups).toHaveLength(2);
    for (const url of lookups)
      expect(url.searchParams.get('select')).toContain('publications:publication(');
  });
  it('counts canonical drugs once and pages pair-only drugs in stable ID order', async () => {
    const { secondDrug, secondGuideline, requests } = joinedGuidelineSource();
    expect(
      twin(
        await runToolContract(pgxGetGuideline, {
          by: 'id',
          guidelineId: 2,
          view: 'drugs',
          limit: 1,
          offset: 1,
        }),
      ),
    ).toMatchObject({
      found: true,
      guidelines: [{ record: secondGuideline, drugCount: 2, pairCount: 3 }],
      drugs: [secondDrug],
      page: { total: 2, returned: 1, nextOffset: null },
    });
    expect(requests.filter((url) => url.pathname.endsWith('/drug'))).toHaveLength(2);
  });
  describe('retired pairs', () => {
    const active = { ...guideline, id: 1, genes: ['G'], url: 'https://example.org/active' };
    const mixed = { ...guideline, id: 2, genes: ['H'], url: 'https://example.org/mixed' };
    const retired = { ...guideline, id: 3, genes: ['R'], url: 'https://example.org/retired' };
    const link = (pairid: number, record: { url: string }, level: object, drugid = 'D1') => {
      const { cpiclevel: _level, ...rest } = pair;
      return { ...rest, pairid, drugid, guidelineurl: record.url, ...level };
    };
    // The last mixed pair sits on the second page of the pair scan.
    const mixedPairs = [
      ...Array.from({ length: 100 }, (_, i) => link(100 + i, mixed, { cpiclevel: 'A' })),
      link(200, mixed, { cpiclevel: 'Retired' }, 'D2'),
      link(201, mixed, { cpiclevel: 'Retired' }, 'D2'),
    ];
    function tables() {
      return guidelineTables({
        guideline: [active, mixed, retired],
        drug: [
          { ...drug, guidelineid: 1 },
          { ...drug, drugid: 'D2', guidelineid: null },
          { ...drug, drugid: 'D3', guidelineid: 3 },
        ],
        pair_view: [
          link(1, active, { cpiclevel: 'A' }),
          link(2, active, { cpiclevel: null }),
          link(3, active, {}),
          link(4, retired, { cpiclevel: 'Retired' }, 'D2'),
          link(5, { url: 'https://example.org/unmatched' }, { cpiclevel: 'Retired' }),
          { ...pair, pairid: 6, guidelineurl: null, cpiclevel: 'Retired' },
          ...mixedPairs,
        ],
      });
    }
    const descriptors = {
      active: { record: active, drugCount: 1, pairCount: 3 },
      mixed: { record: mixed, drugCount: 2, pairCount: 102, retiredPairCount: 2 },
      retired: { record: retired, drugCount: 2, pairCount: 1, retiredPairCount: 1 },
    };
    it.each([
      [{ by: 'id', guidelineId: 1 }, ['active']],
      [{ by: 'id', guidelineId: 2 }, ['mixed']],
      [{ by: 'id', guidelineId: 2, view: 'drugs' }, ['mixed']],
      [{ by: 'id', guidelineId: 2, view: 'pairs' }, ['mixed']],
      [{ by: 'gene', geneSymbol: 'R' }, ['retired']],
      [{ by: 'drug', drugId: 'D2' }, ['mixed', 'retired']],
      [{ by: 'drug', drugId: 'D3' }, ['retired']],
    ] as const)(
      'counts every retired pair linked to the guidelines of %j',
      async (input, names) => {
        tables();
        expect(twin(await runToolContract(pgxGetGuideline, input)).guidelines).toStrictEqual(
          names.map((name) => descriptors[name]),
        );
      },
    );
    it('keeps the pairs view in source order and reads only the guideline’s own relations', async () => {
      const requests = tables();
      const output = twin(
        await runToolContract(pgxGetGuideline, {
          by: 'id',
          guidelineId: 2,
          view: 'pairs',
          limit: 100,
          offset: 3,
        }),
      );
      expect(output.pairs).toEqual(mixedPairs.slice(3));
      expect(requests.map((url) => url.pathname).sort()).toEqual([
        '/v1/drug',
        '/v1/drug',
        '/v1/guideline',
        '/v1/pair_view',
        '/v1/pair_view',
      ]);
    });
    it('describes the count as linked pairs, omitted when none is retired', () => {
      const schema = z.toJSONSchema(pgxGetGuideline.output) as any;
      const descriptor = schema.properties.guidelines.items;
      expect(descriptor.properties.retiredPairCount).toMatchObject({
        type: 'integer',
        description:
          'Number of linked pairs CPIC marks Retired, counted within pairCount. Omitted when no linked pair is Retired.',
      });
      expect(descriptor.required).toEqual(['record', 'drugCount', 'pairCount']);
    });
  });
  it('pages direct guideline drugs without changing the descriptor or provenance', async () => {
    const drugs = [drug, { ...drug, drugid: 'D2' }];
    network((url) => {
      const rows = url.pathname.endsWith('/guideline')
        ? [guideline]
        : url.pathname.endsWith('/drug')
          ? drugs
          : [pair];
      const offset = Number(url.searchParams.get('offset'));
      return source(
        rows.slice(offset, offset + Number(url.searchParams.get('limit'))),
        rows.length,
        offset,
      );
    });
    for (const offset of [0, 1, 2]) {
      const output = twin(
        await runToolContract(pgxGetGuideline, {
          by: 'id',
          guidelineId: 1,
          view: 'drugs',
          limit: 1,
          offset,
        }),
      );
      expect(output).toMatchObject({
        found: true,
        guidelines: [{ record: guideline, drugCount: 2, pairCount: 1 }],
        drugs: drugs.slice(offset, offset + 1),
        page: { total: 2, returned: offset < 2 ? 1 : 0, nextOffset: offset === 0 ? 1 : null },
        provenance: {
          rowVersions: expect.arrayContaining([
            expect.objectContaining({ path: '/guidelines/0/record', version: guideline.version }),
            ...(offset < 2
              ? [expect.objectContaining({ path: '/drugs/0', version: drug.version })]
              : []),
          ]),
        },
      });
    }
  });
  it.each([
    { by: 'id', guidelineId: 1 },
    { by: 'gene', geneSymbol: ' g ' },
    { by: 'drug', drugId: ' D1 ' },
    { by: 'drug', drugName: ' Drug.* ' },
  ] as const)('resolves %j and preserves full related data', async (input) => {
    const requests = network((url) =>
      source(
        url.pathname.endsWith('/guideline')
          ? [guideline]
          : url.pathname.endsWith('/drug')
            ? [drug]
            : [pair],
      ),
    );
    const output = twin(await runToolContract(pgxGetGuideline, input));
    expect(output).toMatchObject({
      found: true,
      guidelines: [{ record: guideline, drugCount: 1, pairCount: 1 }],
      candidates: [],
      notices: [],
    });
    if ('drugName' in input)
      expect(requests[0]?.searchParams.get('name')).toBe('imatch.^Drug\\.\\*$');
    if (input.by === 'gene') expect(requests[0]?.searchParams.get('genes')).toBe('cs.{"G"}');
  });
  it('joins multiple guidelines and related pages beyond the first hundred rows', async () => {
    const records = [guideline, { ...guideline, id: 2, url: 'https://example.org/g2' }];
    const drugs = Array.from({ length: 102 }, (_, i) => ({
      ...drug,
      drugid: `D${i}`,
      guidelineid: i === 101 ? 2 : 1,
    }));
    const pairs = Array.from({ length: 102 }, (_, i) => ({
      ...pair,
      pairid: i,
      guidelineurl: records[i === 101 ? 1 : 0]?.url,
    }));
    const requests = network((url) => {
      const ids = url.searchParams.get('guidelineid');
      const urls = url.searchParams.get('guidelineurl');
      const rows = url.pathname.endsWith('/guideline')
        ? records
        : url.pathname.endsWith('/drug')
          ? drugs.filter((d) => ids && JSON.parse(`[${ids.slice(4, -1)}]`).includes(d.guidelineid))
          : pairs.filter(
              (p) => urls && JSON.parse(`[${urls.slice(4, -1)}]`).includes(p.guidelineurl),
            );
      const offset = Number(url.searchParams.get('offset'));
      const limit = Number(url.searchParams.get('limit'));
      return source(rows.slice(offset, offset + limit), rows.length, offset);
    });
    const output = twin(await runToolContract(pgxGetGuideline, { by: 'gene', geneSymbol: 'G' }));
    expect(output.guidelines).toEqual(
      records.map((record) => ({
        record,
        drugCount: record === guideline ? 101 : 2,
        pairCount: pairs.filter((p) => p.guidelineurl === record.url).length,
      })),
    );
    expect(requests).toHaveLength(5);
  });
  it.each([
    { rows: [] },
    { rows: [{ ...drug, guidelineid: null }] },
    { rows: [drug, { ...drug, drugid: 'D2' }] },
  ])('retains missing/ambiguous drug candidates $rows', async ({ rows }) => {
    network((url) => source(url.pathname.endsWith('/drug') ? rows : []));
    const output = twin(await runToolContract(pgxGetGuideline, { by: 'drug', drugName: 'Drug' }));
    expect(output).toMatchObject({
      found: false,
      guidelines: [],
      candidates: rows.length > 1 ? rows : [],
    });
    expect(output.notices).toEqual([output.guidance]);
  });
  it('returns missing numeric guideline as successful absence', async () => {
    network(() => source([]));
    expect(
      twin(await runToolContract(pgxGetGuideline, { by: 'id', guidelineId: 100420 })),
    ).toMatchObject({ found: false, guidelines: [], candidates: [] });
  });
  it.each([
    { by: 'id' },
    { by: 'gene', geneSymbol: ' ' },
    { by: 'drug', drugId: 'D1', drugName: 'Drug' },
    { by: 'id', guidelineId: 1, geneSymbol: 'G' },
    { by: 'gene', geneSymbol: 'G', drugId: 'D1' },
    { by: 'drug', drugName: 'Drug', guidelineId: 1 },
  ] as const)('rejects mixed or missing selectors %j before fetch', async (input) => {
    const requests = network(() => source([]));
    const result = await runToolContract(pgxGetGuideline, input);
    expect(result.structuredContent).toMatchObject({
      error: {
        data: {
          reason: 'invalid_selector',
          recovery: { hint: pgxGetGuideline.errors?.[0]?.recovery },
        },
      },
    });
    expect(requests).toEqual([]);
  });
});

describe('pgx_list_reference', () => {
  it.each(['cpic_levels', 'pgx_testing', 'classifications', 'input_formats'] as const)(
    'returns complete static %s without network or fabricated access time',
    async (topic) => {
      const requests = network(() => {
        throw new Error('static topic fetched');
      });
      const output = twin(
        await runToolContract(pgxListReference, {
          topic,
          geneSymbol: ' ',
          offset: 999,
          limit: 1001,
        }),
      );
      const verificationDate = topic === 'input_formats' ? '2026-12-20' : '2026-10-19';
      expect(output).toMatchObject({
        page: { offset: 0, limit: 100, nextOffset: null },
        provenance: { verificationDate, requestUrls: [] },
        notices: [expect.stringContaining(verificationDate)],
        truncated: false,
      });
      expect(output.provenance).not.toHaveProperty('accessedAt');
      expect(requests).toEqual([]);
      if (topic === 'classifications')
        expect(output.items).toEqual(
          expect.arrayContaining(
            ['Strong', 'Moderate', 'Optional', 'No Recommendation', 'n/a'].map((value) =>
              expect.objectContaining({ value }),
            ),
          ),
        );
      if (topic === 'cpic_levels') expect(output.items).toHaveLength(8);
    },
  );
  it.each(['genes', 'phenotypes'] as const)(
    'preserves sparse, nested, nullable %s source rows',
    async (topic) => {
      const rows =
        topic === 'genes'
          ? [
              {
                symbol: 'G',
                notesondiplotype: clinicalText,
                lookupmethod: 'ACTIVITY_SCORE',
                future: { x: [null, ''] },
              },
            ]
          : [
              {
                id: 1,
                genesymbol: 'G',
                result: 'Intermediate Metabolizer',
                activityscore: '0.25',
                frequency: { A: null, B: 0 },
                consultationtext: clinicalText,
              },
              { id: 2, genesymbol: 'G', result: 'Intermediate Metabolizer', activityscore: '0.5' },
            ];
      const requests = network(() => source(rows));
      const output = twin(await runToolContract(pgxListReference, { topic, geneSymbol: ' g ' }));
      expect(output.items).toEqual(rows);
      expect(requests[0]?.searchParams.get(topic === 'genes' ? 'symbol' : 'genesymbol')).toBe(
        'eq.G',
      );
    },
  );
  it.each([
    { topic: 'phenotypes' },
    { topic: 'phenotypes', geneSymbol: ' ' },
    { topic: 'cpic_levels', geneSymbol: 'G' },
  ] as const)('rejects invalid selector %j', async (input) => {
    const requests = network(() => source([]));
    const result = await runToolContract(pgxListReference, input);
    expect(result.structuredContent).toMatchObject({
      error: { data: { reason: 'invalid_selector' } },
    });
    expect(requests).toEqual([]);
  });
});

describe.each([
  { tool: pgxSearchPairs, input: {} },
  { tool: pgxListReference, input: { topic: 'genes' } },
])('$tool.name page boundaries', ({ tool, input }) => {
  it.each([0, 10000])('returns empty offset %i with complete enrichment', async (offset) => {
    network(() =>
      offset
        ? Response.json({ code: 'PGRST103' }, { status: 416, headers: { 'content-range': '*/3' } })
        : source([]),
    );
    expect(
      twin(
        await runToolContract(tool, {
          ...input,
          offset,
          limit: 1001,
          geneSymbol: ' ',
          ...(tool.name === 'pgx_search_pairs'
            ? { drugName: '', drugId: '', rxnormId: '', atcId: '' }
            : {}),
        }),
      ),
    ).toMatchObject({
      items: [],
      shown: 0,
      cap: 1000,
      truncated: false,
      page: { offset, total: offset ? 3 : 0, nextOffset: null, limit: 1000 },
      effectiveQuery: { limit: 1000 },
    });
  });
  it('returns all 1,000 rows and a valid nextOffset without a source count', async () => {
    const rows = Array.from({ length: 1001 }, (_, i) =>
      tool.name === 'pgx_search_pairs' ? { pairid: i, drugid: null } : { symbol: `G${i}` },
    );
    network(() => Response.json(rows));
    const output = twin(await runToolContract(tool, { ...input, limit: 1001 }));
    expect(output).toMatchObject({
      shown: 1000,
      cap: 1000,
      truncated: true,
      page: { total: null, returned: 1000, nextOffset: 1000 },
      effectiveQuery: { limit: 1000 },
      notices: expect.arrayContaining([
        'Requested limit 1001 was reduced to 1000, the most this tool returns per call.',
      ]),
    });
    expect(output.items).toHaveLength(1000);
  });
});

describe.each([
  { tool: pgxSearchPairs, input: {} },
  { tool: pgxGetGuideline, input: { by: 'id', guidelineId: 1 } },
  { tool: pgxListReference, input: { topic: 'genes' } },
] as const)('$tool.name upstream contracts', ({ tool, input }) => {
  it.each([
    ['upstream_query_rejected', 400],
    ['upstream_rate_limited', 429],
    ['upstream_unavailable', 503],
  ] as const)(
    'returns %s with exact declared recovery on both surfaces',
    async (reason, status) => {
      vi.useFakeTimers();
      network(() =>
        Response.json(
          { message: 'untrusted clinical body' },
          { status, headers: { 'retry-after': '1' } },
        ),
      );
      const pending =
        tool.name === 'pgx_search_pairs'
          ? runToolContract(pgxSearchPairs, {})
          : tool.name === 'pgx_get_guideline'
            ? runToolContract(pgxGetGuideline, { by: 'id', guidelineId: 1 })
            : runToolContract(pgxListReference, { topic: 'genes' });
      await vi.runAllTimersAsync();
      const result = await pending;
      const entry = tool.errors?.find((e) => e.reason === reason);
      expect(result.structuredContent).toMatchObject({
        error: { code: entry?.code, data: { reason, recovery: { hint: entry?.recovery } } },
      });
      expect(JSON.stringify(result.content)).toContain(entry?.recovery);
      expect(JSON.stringify(result)).not.toContain('untrusted clinical body');
    },
  );
  it('rejects invalid schema fields before fetch', async () => {
    const requests = network(() => source([]));
    const result = await runToolContract(tool, { ...input, limit: 0 });
    expect(result.isError).toBe(true);
    expect(requests).toEqual([]);
  });
});

describe('selectors containing U+0000', () => {
  const nul = String.fromCharCode(0);
  const bad = `PRIVATE${nul}TEXT`;
  it.each([
    { tool: pgxSearchPairs, source: 'pair_view.genesymbol', input: { geneSymbol: bad } },
    { tool: pgxSearchPairs, source: 'pair_view.drugname', input: { drugName: `${nul}PRIVATE` } },
    { tool: pgxSearchPairs, source: 'drug.drugid', input: { drugId: bad } },
    {
      tool: pgxSearchPairs,
      source: 'pair_view.drugname',
      input: { rxnormId: '32968', drugName: bad },
    },
    { tool: pgxGetGuideline, source: 'guideline.genes', input: { by: 'gene', geneSymbol: bad } },
    { tool: pgxGetGuideline, source: 'drug.name', input: { by: 'drug', drugName: bad } },
    { tool: pgxGetGuideline, source: 'drug.drugid', input: { by: 'drug', drugId: bad } },
    { tool: pgxListReference, source: 'gene.symbol', input: { topic: 'genes', geneSymbol: bad } },
    {
      tool: pgxListReference,
      source: 'gene_result.genesymbol',
      input: { topic: 'phenotypes', geneSymbol: bad },
    },
  ] as const)('$tool.name rejects $source before fetching', async ({ tool, source, input }) => {
    const requests = network(() => {
      throw new Error('Unexpected source request');
    });
    const result = await runToolContract(tool as typeof pgxSearchPairs, input as object);
    const entry = tool.errors?.find((error) => error.reason === 'invalid_selector');
    expect(entry?.recovery).toEqual(expect.any(String));
    expect(result.structuredContent).toMatchObject({
      error: {
        code: JsonRpcErrorCode.ValidationError,
        message: `The ${source} selector contains U+0000. Remove it and retry.`,
        data: { reason: 'invalid_selector', recovery: { hint: entry?.recovery } },
      },
    });
    expect(JSON.stringify(result.content)).toContain(`The ${source} selector contains U+0000.`);
    expect(JSON.stringify(result.content)).toContain(entry?.recovery);
    expect(JSON.stringify(result)).not.toContain('PRIVATE');
    expect(requests).toEqual([]);
  });
  it('gives pgx_search_pairs a recovery that names no mode', () => {
    const entry = pgxSearchPairs.errors?.find((error) => error.reason === 'invalid_selector');
    expect(entry).toMatchObject({
      code: JsonRpcErrorCode.ValidationError,
      thrownBy: 'service',
      recovery: 'Remove U+0000 from the selector named in the error, then retry pgx_search_pairs.',
    });
  });
});

describe('bounded discovery scans', () => {
  it.each(['drug', 'pair_view'] as const)(
    'rejects related %s coverage above 2000 rows',
    async (endpoint) => {
      network((url) => {
        if (url.pathname.endsWith('/guideline')) return source([guideline]);
        if (!url.pathname.endsWith(`/${endpoint}`)) return source([]);
        const offset = Number(url.searchParams.get('offset'));
        return Response.json(
          Array.from({ length: 101 }, (_, i) =>
            endpoint === 'drug'
              ? { ...drug, drugid: `D${offset + i}` }
              : { ...pair, pairid: offset + i },
          ),
        );
      });
      const result = await runToolContract(pgxGetGuideline, { by: 'id', guidelineId: 1 });
      expect(result.structuredContent).toMatchObject({
        error: {
          data: {
            reason: 'query_too_broad',
            cap: 2000,
            recovery: {
              hint: pgxGetGuideline.errors?.find((error) => error.reason === 'query_too_broad')
                ?.recovery,
            },
          },
        },
      });
      expect(JSON.stringify(result.content)).toContain(
        pgxGetGuideline.errors?.find((error) => error.reason === 'query_too_broad')?.recovery,
      );
      expect(JSON.stringify(result.content)).not.toContain('"guidelines"');
    },
  );
  it.each([
    { tool: pgxSearchPairs, input: { drugId: 'D1' }, cap: 500, endpoint: 'drug' },
    { tool: pgxSearchPairs, input: { atcId: 'C10AA' }, cap: 500, endpoint: 'drug' },
  ])(
    'fails rather than returning a partial $endpoint scan',
    async ({ tool, input, cap, endpoint }) => {
      network((url) => {
        const offset = Number(url.searchParams.get('offset'));
        return source(
          Array.from({ length: 101 }, (_, i) =>
            endpoint === 'drug'
              ? { ...drug, drugid: `D${offset + i}` }
              : { ...guideline, id: offset + i },
          ),
          cap + 1,
          offset,
        );
      });
      const result = await runToolContract(tool, input);
      expect(result.structuredContent).toMatchObject({
        error: {
          data: {
            reason: 'query_too_broad',
            cap,
          },
        },
      });
      expect(JSON.stringify(result.content)).toContain(
        tool.errors?.find((e) => e.reason === 'query_too_broad')?.recovery,
      );
      expect(JSON.stringify(result)).not.toContain('requestUrl');
      expect(JSON.stringify(result)).not.toContain('source request URL');
    },
  );
});

describe('discovery source failure boundaries', () => {
  it('stops a multi-step join when the request is cancelled', async () => {
    const controller = new AbortController();
    const requests = network(() => {
      controller.abort();
      return source([guideline]);
    });
    const result = await runToolContract(
      pgxGetGuideline,
      { by: 'id', guidelineId: 1 },
      { context: { signal: controller.signal } },
    );
    expect(result.structuredContent).toMatchObject({
      error: { code: JsonRpcErrorCode.RequestCancelled },
    });
    expect(requests).toHaveLength(1);
  });
  it('bounds stalled HTTP attempts without starting related lookups', async () => {
    vi.useFakeTimers();
    const fetch = vi.fn((url: string, init: RequestInit) => stall(url, init));
    vi.stubGlobal('fetch', fetch);
    const pending = runToolContract(pgxGetGuideline, { by: 'id', guidelineId: 1 });
    await vi.runAllTimersAsync();
    const result = await pending;
    expect(result.structuredContent).toMatchObject({ error: { code: JsonRpcErrorCode.Timeout } });
    expect(fetch.mock.calls.length).toBeLessThanOrEqual(3);
    expect(fetch.mock.calls.every(([url]) => new URL(url).pathname.endsWith('/guideline'))).toBe(
      true,
    );
  });
  it.each([
    {
      name: 'malformed JSON',
      response: () => new Response('{'),
      code: JsonRpcErrorCode.SerializationError,
    },
    {
      name: 'incompatible successful shape',
      response: () => Response.json([{ wrong: true }]),
      code: JsonRpcErrorCode.SerializationError,
    },
    {
      name: 'malformed nested citation',
      response: () => source([{ ...guideline, publications: [{ pmid: 123 }] }]),
      code: JsonRpcErrorCode.SerializationError,
    },
    {
      name: 'endpoint 404',
      response: () => Response.json({ code: '42P01' }, { status: 404 }),
      code: JsonRpcErrorCode.ServiceUnavailable,
    },
    {
      name: 'HTML maintenance',
      response: () => new Response('<!doctype html><html>maintenance</html>'),
      code: JsonRpcErrorCode.ServiceUnavailable,
    },
    {
      name: 'unauthorized source',
      response: () => new Response('', { status: 401 }),
      code: JsonRpcErrorCode.Unauthorized,
    },
    {
      name: 'forbidden source',
      response: () => new Response('', { status: 403 }),
      code: JsonRpcErrorCode.Forbidden,
    },
  ])('keeps $name distinct from missing coverage', async ({ response, code }) => {
    vi.useFakeTimers();
    network(response);
    const pending = runToolContract(pgxGetGuideline, { by: 'id', guidelineId: 1 });
    await vi.runAllTimersAsync();
    const result = await pending;
    expect(result.isError).toBe(true);
    expect(result.structuredContent).toMatchObject({ error: { code } });
    expect(JSON.stringify(result)).not.toContain('API key');
  });
  it('documents the complete tool chain in static input formats', async () => {
    network(() => {
      throw new Error('Unexpected source request');
    });
    const output = twin(await runToolContract(pgxListReference, { topic: 'input_formats' }));
    for (const name of [
      'pgx_list_reference',
      'pgx_search_pairs',
      'pgx_get_guideline',
      'pgx_lookup_diplotype',
      'pgx_get_recommendations',
      'pgx_search_alleles',
      'atcId',
      'publications',
      'nameContains',
      'dbsnpId',
      'rs4149056',
      '>=3',
      '≥3.0',
      'fulltextfile',
      'supplements',
      'population',
      'includeDefinitionVariants',
    ])
      expect(JSON.stringify(output.items)).toContain(name);
    const paging = (output.items as { value: string; meaning: string }[]).find(
      ({ value }) => value === 'allele and guideline paging',
    );
    expect(paging?.meaning).toContain(
      'includeDefinitionVariants=true adds definition locations to each allele, plus definitionNotes and definitionChanges for the whole gene. Every page that has alleles returns both lists whole, or a notice names one that could not be retrieved. includePopulationFrequencies=true adds population evidence. Use either or both.',
    );
  });
});
