/**
 * @fileoverview Real CPIC workflow behavior with the outbound fetch boundary faked.
 * @module tests/unit/cpic/service.test
 */
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { createMockContext, type MockContextLogger } from '@cyanheads/mcp-ts-core/testing';
import { ErrorHandler, logger } from '@cyanheads/mcp-ts-core/utils';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { CpicService } from '@/services/cpic/cpic-service.js';
import { recordSchemas } from '@/services/cpic/records.js';
import { sanitizeLogBindings } from '../../../node_modules/@cyanheads/mcp-ts-core/dist/utils/internal/logger.js';
import { stall } from '../stall.js';

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.useRealTimers();
});
const service = new CpicService();

describe('CPIC workflow paging', () => {
  it('attributes only returned nested records with escaped JSON pointers', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        Response.json([
          { id: 1, version: 2, 'a/b~c': [{ version: 3, provenance: { version: 4 } }] },
          { id: 2, version: 9 },
        ]),
      ),
    );
    const result = await service.workflow(createMockContext(), async (workflow) => {
      const rows = await workflow.scan('recommendation');
      return { items: [rows[0]], provenance: workflow.provenance() };
    });
    expect(result.items[0]).toEqual({
      id: 1,
      version: 2,
      'a/b~c': [{ version: 3, provenance: { version: 4 } }],
    });
    expect(result.provenance.requestUrls).toHaveLength(1);
    expect(result.provenance.rowVersions).toEqual([
      { path: '/items/0', requestIndex: 0, version: 2 },
      { path: '/items/0/a~1b~0c/0', requestIndex: 0, version: 3 },
      { path: '/items/0/a~1b~0c/0/provenance', requestIndex: 0, version: 4 },
    ]);
  });
  it('follows two exact-count pages and captures nested row versions', async () => {
    const fetch = vi.fn(async (input: string, init: RequestInit) => {
      expect(init.redirect).toBe('error');
      expect(init.headers).toMatchObject({ Prefer: 'count=exact' });
      const offset = Number(new URL(input).searchParams.get('offset'));
      return Response.json(
        offset === 0
          ? [{ id: 1, version: 2, guideline: { id: 3, name: 'G', version: 4 } }, { id: 2 }]
          : [{ id: 3 }],
        { status: 206, headers: { 'content-range': offset === 0 ? '0-1/3' : '2-2/3' } },
      );
    });
    vi.stubGlobal('fetch', fetch);
    await service.workflow(createMockContext(), async (workflow) => {
      const first = await workflow.page('recommendation', { limit: 2 });
      expect(first.page).toEqual({ limit: 2, offset: 0, returned: 2, total: 3, nextOffset: 2 });
      const second = await workflow.page('recommendation', { limit: 2, offset: 2 });
      expect(second.page.nextOffset).toBeNull();
      expect(workflow.provenance({ items: first.items }).rowVersions).toEqual([
        { path: '/items/0', requestIndex: 0, version: 2 },
        { path: '/items/0/guideline', requestIndex: 0, version: 4 },
      ]);
      expect(workflow.provenance().requestUrls).toEqual([first.requestUrl, second.requestUrl]);
    });
    expect(fetch).toHaveBeenCalledTimes(2);
  });
  it('uses an extra row for unknown counts and fails on scan overflow', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => Response.json([{ symbol: 'A' }, { symbol: 'B' }, { symbol: 'C' }])),
    );
    await service.workflow(createMockContext(), async (workflow) => {
      expect((await workflow.page('gene', { limit: 2 })).page).toEqual({
        limit: 2,
        offset: 0,
        returned: 2,
        total: null,
        nextOffset: 2,
      });
      await expect(workflow.scan('gene', {}, 2)).rejects.toMatchObject({
        data: { reason: 'query_too_broad', cap: 2 },
      });
    });
  });
  it('reads a page of up to 1,000 rows, while a scan keeps reading 100 at a time', async () => {
    const genes = Array.from({ length: 1001 }, (_, i) => ({ symbol: `G${i}` }));
    const limits: (string | null)[] = [];
    vi.stubGlobal('fetch', async (input: string) => {
      const { searchParams } = new URL(input);
      limits.push(searchParams.get('limit'));
      const offset = Number(searchParams.get('offset'));
      const rows = genes.slice(offset, offset + Number(searchParams.get('limit')));
      return Response.json(rows, {
        headers: { 'content-range': `${offset}-${offset + rows.length - 1}/${genes.length}` },
      });
    });
    await service.workflow(createMockContext(), async (workflow) => {
      const page = await workflow.page('gene', { limit: 1000 });
      expect(page.items).toEqual(genes.slice(0, 1000));
      expect(page.page).toMatchObject({ returned: 1000, total: 1001, nextOffset: 1000 });
      expect(limits).toEqual(['1001']);
      await expect(workflow.page('gene', { limit: 1001 })).rejects.toMatchObject({
        message: 'CPIC pages are limited to 1000 rows.',
        data: { reason: 'invalid_selector' },
      });
      expect(limits).toEqual(['1001']);
      expect(await workflow.scan('gene')).toEqual(genes);
    });
    expect(limits.slice(1)).toEqual(Array.from({ length: 11 }, () => '101'));
  });
  it.each([0, 8])('translates only verified past-end responses with total %i', async (total) => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        Response.json(
          { code: 'PGRST103' },
          { status: 416, headers: { 'content-range': `*/${total}` } },
        ),
      ),
    );
    const result = await service.workflow(createMockContext(), (workflow) =>
      workflow.page('gene', { offset: 100 }),
    );
    expect(result.items).toEqual([]);
    expect(result.page).toEqual({ limit: 25, offset: 100, returned: 0, total, nextOffset: null });
  });
  it('keeps other 416 responses as failures', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        Response.json({ code: 'other' }, { status: 416, headers: { 'content-range': '*/8' } }),
      ),
    );
    await expect(
      service.workflow(createMockContext(), (workflow) => workflow.page('gene', { offset: 100 })),
    ).rejects.toMatchObject({ data: { status: 416 } });
  });
  it('preserves sparse nested source records without inventing defaults', () => {
    const row = {
      id: 1,
      comments: '\r\n ',
      activityscore: { CYP2D6: 'n/a' },
      guideline: { id: 2, name: 'G', url: null, extension: { values: [null, ''] } },
      drug: null,
    };
    expect(recordSchemas.recommendation.parse(row)).toEqual(row);
    expect(recordSchemas.gene.parse({ symbol: 'HLA-B' })).toEqual({ symbol: 'HLA-B' });
    expect(
      recordSchemas.recommendation.safeParse({ id: 1, guideline: { id: 'bad' } }).success,
    ).toBe(false);
  });
});

describe('CPIC failures and work bounds', () => {
  it.each(['scan', 'attempts'])(
    'omits genetic query URLs from %s budget failures',
    async (mode) => {
      const ctx = createMockContext();
      vi.stubGlobal(
        'fetch',
        vi.fn(async () =>
          Response.json(mode === 'scan' ? [{ recommendationid: 1 }, { recommendationid: 2 }] : []),
        ),
      );
      const error = await service
        .workflow(ctx, async (workflow) => {
          const query = { diplotypeLookup: { CYP2D6: { '*1': 1, '*4': 1 } } };
          if (mode === 'scan') await workflow.scan('rpc/recommendation_lookup', query, 1);
          else
            for (let i = 0; i < 101; i++) await workflow.page('rpc/recommendation_lookup', query);
        })
        .catch((error: unknown) => error);
      expect(error).toMatchObject({
        code: JsonRpcErrorCode.ValidationError,
        data: { reason: 'query_too_broad', cap: mode === 'scan' ? 1 : 100 },
      });
      expect(JSON.stringify(error)).not.toMatch(/requestUrl|CYP2D6|cpicpgx|diplotypelookup/);
      const logs: unknown[] = [];
      vi.spyOn(logger, 'error').mockImplementation((message, context) => {
        logs.push(
          sanitizeLogBindings({ message, ...(context && 'extra' in context ? context.extra : {}) }),
        );
      });
      ErrorHandler.handleError(error, {
        operation: 'pgx_get_recommendations',
        includeStack: false,
      });
      expect(logs).toHaveLength(1);
      expect(JSON.stringify(logs)).not.toMatch(/requestUrl|CYP2D6|cpicpgx|diplotypelookup/);
      expect(JSON.stringify((ctx.log as MockContextLogger).calls)).not.toMatch(
        /CYP2D6|cpicpgx|diplotypelookup/,
      );
    },
  );
  it('times out body consumption and stops the retry ladder at its attempt bound', async () => {
    vi.useFakeTimers();
    const fetch = vi.fn(async (_url: string, init: RequestInit) => {
      const stream = new ReadableStream({
        start(controller) {
          init.signal?.addEventListener('abort', () => controller.error(init.signal?.reason), {
            once: true,
          });
        },
      });
      return new Response(stream);
    });
    vi.stubGlobal('fetch', fetch);
    const pending = service
      .workflow(createMockContext(), (workflow) => workflow.page('gene'))
      .catch((error: unknown) => error);
    await vi.runAllTimersAsync();
    expect(await pending).toMatchObject({ code: JsonRpcErrorCode.Timeout });
    expect(fetch).toHaveBeenCalledTimes(3);
  });
  it('retries HTML maintenance pages without accepting them as empty JSON', async () => {
    vi.useFakeTimers();
    const fetch = vi.fn(async () => new Response('<!doctype html><html>maintenance</html>'));
    vi.stubGlobal('fetch', fetch);
    const pending = service
      .workflow(createMockContext(), (workflow) => workflow.page('gene'))
      .catch((error: unknown) => error);
    await vi.runAllTimersAsync();
    expect(await pending).toMatchObject({ data: { reason: 'upstream_unavailable' } });
    expect(fetch).toHaveBeenCalledTimes(3);
  });
  it('sanitizes raw network failures before retry logging', async () => {
    vi.useFakeTimers();
    const ctx = createMockContext();
    const fetch = vi
      .fn()
      .mockRejectedValue(
        new Error(
          'SECRET CYP2D6 https://api.cpicpgx.org/v1/rpc/recommendation_lookup?genotype=private',
        ),
      );
    vi.stubGlobal('fetch', fetch);
    const pending = service
      .workflow(ctx, (workflow) => workflow.page('gene'))
      .catch((error: unknown) => error);
    await vi.runAllTimersAsync();
    expect(await pending).toMatchObject({ data: { reason: 'upstream_unavailable' } });
    expect(fetch).toHaveBeenCalledTimes(3);
    expect(JSON.stringify((ctx.log as MockContextLogger).calls)).not.toMatch(
      /SECRET|CYP2D6|api\.cpicpgx/,
    );
  });
  it.each([
    [400, 'upstream_query_rejected'],
    [404, 'upstream_unavailable'],
    [403, undefined],
  ] as const)(
    'sanitizes source status %i without retaining clinical bodies or URLs',
    async (status, reason) => {
      const ctx = createMockContext();
      vi.stubGlobal(
        'fetch',
        vi.fn(async () =>
          Response.json({ message: 'SECRET clinical genotype CYP2D6 *1/*4' }, { status }),
        ),
      );
      const error = await service
        .workflow(ctx, (workflow) =>
          workflow.page('rpc/recommendation_lookup', {
            diplotypeLookup: { CYP2D6: { '*1': 1, '*4': 1 } },
          }),
        )
        .catch((error: unknown) => error);
      expect(error).toMatchObject({ data: { status, ...(reason && { reason }) } });
      expect(JSON.stringify(error)).not.toMatch(/SECRET|CYP2D6|api\.cpicpgx/);
      expect(JSON.stringify((ctx.log as MockContextLogger).calls)).not.toMatch(
        /SECRET|CYP2D6|api\.cpicpgx/,
      );
    },
  );
  it.each(['{bad', '{}', '[{"symbol":7}]'])(
    'rejects malformed or incompatible successful body %s',
    async (body) => {
      vi.stubGlobal(
        'fetch',
        vi.fn(async () => new Response(body)),
      );
      await expect(
        service.workflow(createMockContext(), (workflow) => workflow.page('gene')),
      ).rejects.toMatchObject({ code: JsonRpcErrorCode.SerializationError });
    },
  );
  it('retries rate limiting with Retry-After and does not leak retry logs', async () => {
    vi.useFakeTimers();
    const ctx = createMockContext();
    const fetch = vi
      .fn()
      .mockResolvedValueOnce(
        Response.json(
          { message: 'SECRET genotype' },
          { status: 429, headers: { 'retry-after': '2' } },
        ),
      )
      .mockResolvedValueOnce(Response.json([]));
    vi.stubGlobal('fetch', fetch);
    const pending = service.workflow(ctx, (workflow) => workflow.page('gene'));
    await vi.advanceTimersByTimeAsync(1999);
    expect(fetch).toHaveBeenCalledTimes(1);
    await vi.runAllTimersAsync();
    await expect(pending).resolves.toMatchObject({ items: [] });
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(JSON.stringify((ctx.log as MockContextLogger).calls)).not.toContain('SECRET');
  });
  it('stops pending work and later requests on cancellation', async () => {
    const controller = new AbortController();
    const fetch = vi.fn(
      async (_input: string, init: RequestInit) =>
        new Promise<Response>((_resolve, reject) => {
          init.signal?.addEventListener('abort', () => reject(init.signal?.reason), { once: true });
          controller.abort();
        }),
    );
    vi.stubGlobal('fetch', fetch);
    await expect(
      service.workflow(createMockContext({ signal: controller.signal }), async (workflow) => {
        await workflow.page('gene');
        await workflow.page('drug');
      }),
    ).rejects.toMatchObject({ code: JsonRpcErrorCode.RequestCancelled });
    expect(fetch).toHaveBeenCalledTimes(1);
  });
  it.each(['request', 'retry wait'])(
    'ends a sibling read in a %s when the workflow fails without it',
    async (stage) => {
      vi.useFakeTimers();
      const aborted = vi.fn();
      const fetch = vi.fn((input: string, init: RequestInit) => {
        if (input.includes('/gene?')) return Promise.resolve(Response.json({}, { status: 400 }));
        if (stage === 'retry wait') return Promise.resolve(Response.json({}, { status: 503 }));
        return new Promise<Response>((_resolve, reject) => {
          const end = () => {
            aborted();
            reject(init.signal?.reason);
          };
          init.signal?.addEventListener('abort', end, { once: true });
        });
      });
      vi.stubGlobal('fetch', fetch);
      const pending = service
        .workflow(createMockContext(), async (workflow) => {
          const sibling = workflow.page('drug');
          if (stage === 'retry wait') await vi.advanceTimersByTimeAsync(10);
          await Promise.all([workflow.page('gene'), sibling]);
        })
        .catch((error: unknown) => error);
      await vi.advanceTimersByTimeAsync(20);
      expect(await pending).toMatchObject({ data: { reason: 'upstream_query_rejected' } });
      expect(aborted).toHaveBeenCalledTimes(stage === 'request' ? 1 : 0);
      await vi.runAllTimersAsync();
      expect(fetch).toHaveBeenCalledTimes(2);
    },
  );
  it('enforces the workflow deadline across sequential pages', async () => {
    vi.useFakeTimers();
    const fetch = vi.fn(async () => Response.json([]));
    vi.stubGlobal('fetch', fetch);
    await expect(
      service.workflow(createMockContext(), async (workflow) => {
        await workflow.page('gene');
        vi.setSystemTime(Date.now() + 45_001);
        await workflow.page('gene');
      }),
    ).rejects.toMatchObject({ code: JsonRpcErrorCode.Timeout });
    expect(fetch).toHaveBeenCalledTimes(1);
  });
  it.each([
    ['an upstream failure', async () => Response.json({}, { status: 503 }), 3],
    ['a stalled source', stall, 1],
  ])(
    'keeps completed rows when %s ends an optional read',
    async (_case, optionalRead, attempts) => {
      vi.useFakeTimers();
      const fetch = vi.fn((input: string, init: RequestInit) =>
        input.includes('/gene?')
          ? Promise.resolve(Response.json([{ symbol: 'TPMT' }]))
          : optionalRead(input, init),
      );
      vi.stubGlobal('fetch', fetch);
      const pending = service.workflow(createMockContext(), async (workflow) => ({
        genes: (await workflow.page('gene')).items,
        drugs: await workflow.optional((side) => side.scan('drug')),
      }));
      await vi.runAllTimersAsync();
      expect(await pending).toEqual({ genes: [{ symbol: 'TPMT' }], drugs: undefined });
      expect(fetch).toHaveBeenCalledTimes(1 + attempts);
    },
  );
  it('keeps completed rows when the workflow deadline or attempt ceiling ends an optional read', async () => {
    vi.useFakeTimers();
    const fetch = vi.fn(async () => Response.json([]));
    vi.stubGlobal('fetch', fetch);
    const expired = await service.workflow(createMockContext(), async (workflow) => {
      vi.setSystemTime(Date.now() + 45_001);
      return { drugs: await workflow.optional((side) => side.scan('drug')) };
    });
    expect(expired).toEqual({ drugs: undefined });
    expect(fetch).not.toHaveBeenCalled();
    vi.stubGlobal('fetch', vi.fn(stall));
    const started = Date.now();
    const ends: number[] = [];
    const overrun = service.workflow(createMockContext(), async (workflow) => {
      for (let i = 0; i < 5; i++) {
        expect(await workflow.optional((side) => side.scan('drug'))).toBeUndefined();
        ends.push(Date.now() - started);
      }
      return 'answered';
    });
    await vi.runAllTimersAsync();
    expect(await overrun).toBe('answered');
    expect(ends).toEqual([10_000, 20_000, 30_000, 40_000, 45_000]);
    vi.stubGlobal('fetch', fetch);
    const exhausted = await service.workflow(createMockContext(), async (workflow) => {
      for (let i = 0; i < 100; i++) await workflow.page('gene');
      return { drugs: await workflow.optional((side) => side.scan('drug')) };
    });
    expect(exhausted).toEqual({ drugs: undefined });
    expect(fetch).toHaveBeenCalledTimes(100);
  });
  it('answers other calls at once while the optional reads of many calls stall', async () => {
    vi.useFakeTimers();
    let active = 0;
    let peak = 0;
    vi.stubGlobal('fetch', (input: string, init: RequestInit) => {
      active++;
      peak = Math.max(peak, active);
      const answer = input.includes('/gene?')
        ? new Promise<Response>((resolve) => setTimeout(() => resolve(Response.json([])), 100))
        : stall(input, init);
      return answer.finally(() => active--);
    });
    const started = Date.now();
    const elapsed = (ended: unknown) => [Date.now() - started, ended];
    const supplemented = Array.from({ length: 8 }, () =>
      service
        .workflow(createMockContext(), (workflow) =>
          Promise.all([
            workflow.optional((side) => side.scan('file_note')),
            workflow.optional((side) => side.scan('change_log')),
          ]),
        )
        .then(elapsed),
    );
    const other = service
      .workflow(createMockContext(), async (workflow) => {
        for (let i = 0; i < 3; i++) await workflow.page('gene');
      })
      .then(elapsed);
    await vi.runAllTimersAsync();
    expect(await other).toEqual([300, undefined]);
    expect(await Promise.all(supplemented)).toEqual(
      Array.from({ length: 8 }, () => [10_000, [undefined, undefined]]),
    );
    expect(peak).toBe(3);
  });
  it('rethrows an unexpected exception from an optional read', async () => {
    const bug = new TypeError('boom');
    await expect(
      service.workflow(createMockContext(), (workflow) =>
        workflow.optional(async () => {
          throw bug;
        }),
      ),
    ).rejects.toBe(bug);
  });
  it('fails an optional read when the caller cancels during a request or a retry wait', async () => {
    vi.useFakeTimers();
    for (const stage of ['request', 'retry wait']) {
      const controller = new AbortController();
      const reason = new Error(`caller left during the ${stage}`);
      const fetch = vi.fn((_input: string, init: RequestInit) => {
        if (stage === 'retry wait') {
          setTimeout(() => controller.abort(reason), 100);
          return Promise.resolve(Response.json({}, { status: 503 }));
        }
        return new Promise<Response>((_resolve, reject) => {
          init.signal?.addEventListener('abort', () => reject(init.signal?.reason), { once: true });
          controller.abort(reason);
        });
      });
      vi.stubGlobal('fetch', fetch);
      let returned = false;
      const pending = service
        .workflow(createMockContext({ signal: controller.signal }), async (workflow) => {
          await workflow.optional((side) => side.scan('drug'));
          returned = true;
        })
        .catch((error: unknown) => error);
      await vi.runAllTimersAsync();
      expect(await pending).toBeInstanceOf(Error);
      expect(returned).toBe(false);
      expect(fetch).toHaveBeenCalledTimes(1);
    }
  });
  it.each([
    {
      failure: '429 with a short Retry-After',
      respond: async () =>
        Response.json({ message: 'SECRET' }, { status: 429, headers: { 'retry-after': '1' } }),
      message: 'CPIC rate limited the request. (failed after 3 attempts)',
      data: { reason: 'upstream_rate_limited', status: 429, retryAfter: '1', retryable: true },
    },
    {
      failure: '503',
      respond: async () => Response.json({ message: 'SECRET' }, { status: 503 }),
      message: 'CPIC endpoint is unavailable. (failed after 3 attempts)',
      data: { reason: 'upstream_unavailable', status: 503, retryable: true },
    },
    {
      failure: 'a network failure',
      respond: async () => {
        throw new Error('SECRET');
      },
      message: 'CPIC could not complete the request. (failed after 3 attempts)',
      data: { reason: 'upstream_unavailable', retryable: true },
    },
    {
      failure: 'a request timeout',
      respond: stall,
      message: 'CPIC request timed out. (failed after 3 attempts)',
      data: { errorSource: 'FetchTimeout' },
    },
  ])('counts the HTTP attempts once after $failure', async ({ respond, message, data }) => {
    vi.useFakeTimers();
    const logs: unknown[] = [];
    vi.spyOn(logger, 'error').mockImplementation((text, context) => {
      logs.push(
        sanitizeLogBindings({
          message: text,
          ...(context && 'extra' in context ? context.extra : {}),
        }),
      );
    });
    const fetch = vi.fn(respond);
    vi.stubGlobal('fetch', fetch);
    const pending = service
      .workflow(createMockContext(), async (workflow) => {
        await workflow.page('rpc/recommendation_lookup', {
          diplotypeLookup: { CYP2D6: { '*1': 1, '*4': 1 } },
        });
      })
      .catch((error: unknown) => error);
    await vi.runAllTimersAsync();
    const error = await pending;
    expect(fetch).toHaveBeenCalledTimes(3);
    expect(error).toMatchObject({ message });
    expect(error).toHaveProperty('data', { ...data, retryAttempts: 3, operation: 'CPIC request' });
    ErrorHandler.handleError(error, { operation: 'pgx_search_pairs', includeStack: false });
    expect(logs).toMatchObject([
      {
        message: `Error in pgx_search_pairs: ${message}`,
        errorData: { retryAttempts: 3, operation: 'CPIC request' },
      },
    ]);
    expect(JSON.stringify([error, logs])).not.toMatch(/SECRET|CYP2D6|cpicpgx|CPIC workflow/);
  });
  it('counts only the attempts of the request that failed', async () => {
    vi.useFakeTimers();
    const fetch = vi.fn(async (input: string) =>
      input.includes('/drug?') ? Response.json([]) : Response.json({}, { status: 503 }),
    );
    vi.stubGlobal('fetch', fetch);
    const pending = service
      .workflow(createMockContext(), async (workflow) => {
        await workflow.page('drug');
        await workflow.page('gene');
      })
      .catch((error: unknown) => error);
    await vi.runAllTimersAsync();
    expect(await pending).toMatchObject({
      message: 'CPIC endpoint is unavailable. (failed after 3 attempts)',
      data: { retryAttempts: 3 },
    });
    expect(fetch).toHaveBeenCalledTimes(4);
  });
  it.each(['10', '30', '31'])(
    'returns a Retry-After of %s seconds at once, without an attempt count',
    async (retryAfter) => {
      const fetch = vi.fn(async () =>
        Response.json({}, { status: 429, headers: { 'retry-after': retryAfter } }),
      );
      vi.stubGlobal('fetch', fetch);
      const error = await service
        .workflow(createMockContext(), (workflow) => workflow.page('gene'))
        .catch((error: unknown) => error);
      expect(error).toMatchObject({ message: 'CPIC rate limited the request.' });
      expect(error).toHaveProperty('data', {
        status: 429,
        retryAfter,
        reason: 'upstream_rate_limited',
        retryable: true,
      });
      expect(fetch).toHaveBeenCalledTimes(1);
    },
  );
  it('reports a retry wait longer than the remaining budget as one deadline failure', async () => {
    vi.useFakeTimers();
    const fetch = vi.fn(async (input: string) => {
      await new Promise((resolve) => setTimeout(resolve, 8_900));
      return input.includes('/drug?') ? Response.json({}, { status: 503 }) : Response.json([]);
    });
    vi.stubGlobal('fetch', fetch);
    const pending = service
      .workflow(createMockContext(), async (workflow) => {
        for (let i = 0; i < 4; i++) await workflow.page('gene');
        await workflow.page('drug');
      })
      .catch((error: unknown) => error);
    await vi.runAllTimersAsync();
    expect(await pending).toMatchObject({
      message: 'CPIC request exceeded its 9400ms retry deadline after 1 attempt.',
      data: { reason: 'retry_deadline_exceeded', retryAttempts: 1 },
    });
    expect(fetch).toHaveBeenCalledTimes(5);
  });
  it('rethrows an unexpected workflow exception unchanged', async () => {
    const bug = new TypeError('boom');
    await expect(
      service.workflow(createMockContext(), async () => {
        throw bug;
      }),
    ).rejects.toBe(bug);
  });
  it('reports the shared deadline once when it ends a request in flight', async () => {
    vi.useFakeTimers();
    const fetch = vi.fn(async (input: string, init: RequestInit) => {
      if (input.includes('/drug?')) return stall(input, init);
      await new Promise((resolve) => setTimeout(resolve, 9_000));
      return Response.json([]);
    });
    vi.stubGlobal('fetch', fetch);
    const started = Date.now();
    const pending = service
      .workflow(createMockContext(), async (workflow) => {
        for (let i = 0; i < 4; i++) await workflow.page('gene');
        await workflow.page('drug');
      })
      .catch((error: unknown) => ({ error, elapsed: Date.now() - started }));
    await vi.runAllTimersAsync();
    expect(await pending).toMatchObject({
      elapsed: 45_000,
      error: {
        code: JsonRpcErrorCode.Timeout,
        message: 'CPIC workflow exceeded its 45000ms retry deadline after 1 attempt.',
        data: { reason: 'retry_deadline_exceeded', deadlineMs: 45_000 },
      },
    });
    expect(fetch).toHaveBeenCalledTimes(5);
  });
  it('ends a retry wait on cancellation with the caller’s own reason', async () => {
    vi.useFakeTimers();
    const controller = new AbortController();
    const reason = new Error('caller left');
    const fetch = vi.fn(async () => {
      setTimeout(() => controller.abort(reason), 100);
      return Response.json({}, { status: 503 });
    });
    vi.stubGlobal('fetch', fetch);
    const pending = service
      .workflow(createMockContext({ signal: controller.signal }), (workflow) =>
        workflow.page('gene'),
      )
      .catch((error: unknown) => error);
    await vi.runAllTimersAsync();
    expect(await pending).toBe(reason);
    expect(fetch).toHaveBeenCalledTimes(1);
  });
  it('limits each workflow to 100 HTTP attempts', async () => {
    const fetch = vi.fn(async () => Response.json([]));
    vi.stubGlobal('fetch', fetch);
    await expect(
      service.workflow(createMockContext(), async (workflow) => {
        for (let i = 0; i < 101; i++) await workflow.page('gene');
      }),
    ).rejects.toMatchObject({
      message: 'CPIC lookup exceeded its bounded work budget.',
      data: { reason: 'query_too_broad', cap: 100 },
    });
    expect(fetch).toHaveBeenCalledTimes(100);
  });
  it('allows only three simultaneous HTTP requests', async () => {
    let active = 0;
    let peak = 0;
    const releases: (() => void)[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        active++;
        peak = Math.max(peak, active);
        await new Promise<void>((resolve) => releases.push(resolve));
        active--;
        return Response.json([]);
      }),
    );
    const pending = service.workflow(createMockContext(), (workflow) =>
      Promise.all(Array.from({ length: 7 }, () => workflow.page('gene'))),
    );
    for (let batch = 0; batch < 3; batch++) {
      await vi.waitFor(() => expect(releases.length).toBeGreaterThan(0));
      for (const release of releases.splice(0)) release();
    }
    await pending;
    expect(peak).toBe(3);
  });
});
