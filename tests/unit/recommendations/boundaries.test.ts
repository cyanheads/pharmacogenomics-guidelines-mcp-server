/**
 * @fileoverview Recommendation selectors, pagination and declared recoveries at the HTTP seam.
 * @module tests/unit/recommendations/boundaries.test
 */
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { runToolContract } from '@cyanheads/mcp-ts-core/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getRecommendationsTool } from '@/mcp-server/tools/definitions/get-recommendations.tool.js';
import { initCpicService } from '@/services/cpic/cpic-service.js';
import { diplotype, failure, recommendation, reference, success, upstream } from './fixtures.js';

beforeEach(() => initCpicService());
afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe('recommendation selector boundaries', () => {
  it.each([11, 25])(
    'accepts %i genes in either panel without losing multi-gene matches',
    async (size) => {
      const genes = Array.from({ length: size }, (_, i) => `G${i}`);
      const row = recommendation(1, { G0: 'Normal', G10: 'Normal' });
      upstream({
        references: genes.map((gene) => reference(gene, 'Normal')),
        diplotypes: genes.map((gene) => diplotype(gene)),
        recommendations: [row],
        rpc: [{ recommendationid: 1 }],
      });
      const genotype = Object.fromEntries(genes.map((gene) => [gene, '*1/*2']));
      const geneResults = Object.fromEntries(
        genes.map((gene) => [gene, { kind: 'phenotype' as const, value: 'Normal' }]),
      );
      for (const input of [
        { mode: 'genotype' as const, genotype },
        { mode: 'results' as const, geneResults },
      ]) {
        const result = await success(input);
        expect(result).toMatchObject({ status: 'matched', items: [row], incompleteMatches: [] });
      }
    },
  );
  it.each([
    { mode: 'drug' as const },
    { mode: 'drug' as const, drugName: ' ', drugId: '' },
    { mode: 'drug' as const, drugName: 'example', drugId: 'D1' },
    { mode: 'drug' as const, drugId: 'D1', phenotype: 'Normal', activityScore: 1 },
    { mode: 'drug' as const, drugId: 'D1', genotype: { G: '*1/*1' } },
    { mode: 'drug' as const, drugId: 'D1', geneResults: {} },
    {
      mode: 'drug' as const,
      drugId: 'D1',
      geneResults: { ' ': { kind: 'phenotype' as const, value: 'Normal' } },
    },
    {
      mode: 'drug' as const,
      drugId: 'D1',
      geneResults: { G: { kind: 'phenotype' as const, value: ' ' } },
    },
    {
      mode: 'drug' as const,
      drugId: 'D1',
      geneResults: {
        g: { kind: 'phenotype' as const, value: 'Normal' },
        ' G ': { kind: 'phenotype' as const, value: 'Poor' },
      },
    },
    {
      mode: 'drug' as const,
      drugId: 'D1',
      geneSymbol: 'G',
      geneResults: { G: { kind: 'phenotype' as const, value: 'Normal' } },
    },
    { mode: 'genotype' as const },
    { mode: 'genotype' as const, genotype: {} },
    { mode: 'genotype' as const, genotype: { ' ': '*1/*1' } },
    { mode: 'genotype' as const, genotype: { G: ' ' } },
    { mode: 'genotype' as const, genotype: { g: '*1/*1', ' G ': '*1/*2' } },
    { mode: 'genotype' as const, genotype: { G: '*1/*1' }, phenotype: 'Normal' },
    { mode: 'genotype' as const, genotype: { G: '*1/*1' }, geneSymbol: 'G' },
    {
      mode: 'genotype' as const,
      genotype: Object.fromEntries(Array.from({ length: 26 }, (_, i) => [`G${i}`, '*1/*1'])),
    },
  ])('rejects conflicting/empty selectors before fetch: %j', async (input) => {
    const fetch = vi.fn();
    vi.stubGlobal('fetch', fetch);
    await failure(input, 'invalid_selector');
    expect(fetch).not.toHaveBeenCalled();
  });
  it.each([
    { limit: 0 },
    { limit: Number.MAX_SAFE_INTEGER + 1 },
    { incompleteLimit: 0 },
    { incompleteLimit: 1.5 },
    { incompleteLimit: Number.MAX_SAFE_INTEGER + 1 },
    { offset: -1 },
    { offset: Number.MAX_SAFE_INTEGER + 1 },
    { geneResults: { G: { kind: 'unknown', value: 'Normal' } } },
  ])('rejects schema-invalid inputs %j', async (fields) => {
    const fetch = vi.fn();
    vi.stubGlobal('fetch', fetch);
    const result = await runToolContract(getRecommendationsTool, {
      mode: 'drug',
      drugId: 'D1',
      ...fields,
    } as Parameters<typeof runToolContract<typeof getRecommendationsTool>>[1]);
    expect(result.structuredContent).toMatchObject({
      error: { code: JsonRpcErrorCode.InvalidParams },
    });
    expect(fetch).not.toHaveBeenCalled();
  });
});

describe('recommendation paging', () => {
  it('pages matched totals only after scanning beyond the first candidate page', async () => {
    const rows = Array.from({ length: 157 }, (_, i) =>
      recommendation(i + 1, { CYP2C19: i % 2 ? 'Poor' : 'Normal' }),
    );
    const { calls } = upstream({
      recommendations: rows,
      references: [reference('CYP2C19', 'Normal')],
    });
    const output = await success({
      mode: 'drug',
      drugId: 'D1',
      phenotype: 'Normal',
      limit: 50,
      offset: 25,
    });
    expect(output).toMatchObject({
      status: 'matched',
      items: rows.filter((_, i) => i % 2 === 0).slice(25, 75),
      page: { total: 79, returned: 50, nextOffset: 75 },
      truncated: true,
      shown: 50,
      cap: 50,
    });
    expect(
      calls
        .filter((url) => url.pathname.endsWith('/recommendation'))
        .map((url) => url.searchParams.get('offset')),
    ).toEqual(['0', '100']);
    expect(
      getRecommendationsTool.input.safeParse({ mode: 'drug', drugId: 'D1', offset: 75 }).success,
    ).toBe(true);
  });
  it.each([0, 10000])('returns complete empty enrichment at offset %i', async (offset) => {
    upstream({
      recommendations: offset ? [recommendation()] : [],
      references: [reference('CYP2C19', 'Normal')],
    });
    expect(
      await success({
        mode: 'drug',
        drugId: 'D1',
        geneSymbol: 'CYP2C19',
        phenotype: 'Normal',
        offset,
        limit: 401,
        incompleteLimit: 2001,
      }),
    ).toMatchObject({
      items: [],
      page: { total: offset ? 1 : 0, offset, returned: 0, nextOffset: null, limit: 400 },
      incompletePage: { limit: 2000 },
      effectiveQuery: { limit: 400, incompleteLimit: 2000 },
      cap: 400,
      shown: 0,
      truncated: false,
    });
  });
  it.each(['recommendations', 'test_alerts'] as const)(
    'returns a drug’s 207 %s in one page when the limit covers them',
    async (view) => {
      const rows = Array.from({ length: 207 }, (_, i) => recommendation(i + 1));
      const alerts = rows.map(({ id }) => ({
        id,
        drugid: 'D1',
        lookupkey: { CYP2C19: 'Normal' },
        alerttext: [`alert ${id}`],
        cdscontext: 'Post-test',
      }));
      const { calls } = upstream({ recommendations: rows, alerts });
      const output = await success({ mode: 'drug', drugId: 'D1', view, limit: 207 });
      expect(output).toMatchObject({
        page: { limit: 207, returned: 207, total: 207, nextOffset: null },
        truncated: false,
      });
      if (view === 'recommendations') expect(output.items).toEqual(rows);
      else expect(output.alerts).toEqual(alerts.map((row) => ({ ...row, drugName: 'example' })));
      expect(calls).toHaveLength(2);
    },
  );
  it('returns 122 withheld rows in one page when incompleteLimit covers them', async () => {
    const rows = Array.from({ length: 122 }, (_, i) =>
      recommendation(i + 1, { CYP2C19: 'Normal', MISSING: 'Normal' }),
    );
    upstream({ recommendations: rows, references: [reference('CYP2C19', 'Normal')] });
    const output = await success({
      mode: 'results',
      geneSymbol: 'CYP2C19',
      phenotype: 'Normal',
      incompleteLimit: 122,
    });
    expect(output).toMatchObject({
      status: 'incomplete',
      effectiveQuery: { limit: 10, incompleteLimit: 122 },
      incompletePage: { limit: 122, returned: 122, total: 122, nextOffset: null },
    });
    expect(
      (output.incompleteMatches as { recommendationId: number }[]).map(
        (row) => row.recommendationId,
      ),
    ).toEqual(rows.map(({ id }) => id));
  });
  it('translates verified exploratory 416 past-end responses', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: string) =>
        new URL(input).pathname.endsWith('/drug')
          ? Response.json([{ drugid: 'D1', name: 'example' }])
          : Response.json(
              { code: 'PGRST103' },
              { status: 416, headers: { 'content-range': '*/4' } },
            ),
      ),
    );
    expect(await success({ mode: 'drug', drugId: 'D1', offset: 10000 })).toMatchObject({
      status: 'exploratory',
      items: [],
      page: { total: 4, offset: 10000, nextOffset: null },
    });
  });
  it('returns ordinary unknown drug as no_match with recovery notice', async () => {
    upstream({ drugs: [] });
    expect(await success({ mode: 'drug', drugName: 'unknown' })).toMatchObject({
      status: 'no_match',
      items: [],
      notices: [expect.stringContaining('pgx_search_pairs')],
    });
  });
  it('fails scan overflow rather than returning a complete-looking subset', async () => {
    upstream({ recommendations: Array.from({ length: 2001 }, (_, i) => recommendation(i + 1)) });
    await failure({ mode: 'drug', drugId: 'D1', population: 'general' }, 'query_too_broad');
  });
});

describe('upstream declared recoveries', () => {
  it.each([
    ['upstream_query_rejected', 400],
    ['upstream_rate_limited', 429],
    ['upstream_unavailable', 503],
  ] as const)('preserves %s recovery on both surfaces', async (reason, status) => {
    vi.useFakeTimers();
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        Response.json({ message: 'untrusted' }, { status, headers: { 'retry-after': '0' } }),
      ),
    );
    const pending = failure({ mode: 'drug', drugId: 'D1' }, reason);
    await vi.runAllTimersAsync();
    await pending;
  });
  it('states the attempts behind an exhausted request once in text and structured errors', async () => {
    vi.useFakeTimers();
    const fetch = vi.fn(async () =>
      Response.json({ message: 'untrusted' }, { status: 429, headers: { 'retry-after': '1' } }),
    );
    vi.stubGlobal('fetch', fetch);
    const pending = failure({ mode: 'drug', drugId: 'D1' }, 'upstream_rate_limited');
    await vi.runAllTimersAsync();
    const result = await pending;
    expect(fetch).toHaveBeenCalledTimes(3);
    expect(result.structuredContent).toMatchObject({
      error: {
        message: 'CPIC rate limited the request. (failed after 3 attempts)',
        data: { retryAttempts: 3, retryAfter: '1', operation: 'CPIC request' },
      },
    });
    const text = result.content.flatMap((block) => (block.type === 'text' ? [block.text] : []));
    expect(text.join('\n').match(/failed after \d+ attempts?/g)).toEqual([
      'failed after 3 attempts',
    ]);
  });
});
