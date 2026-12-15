/**
 * @fileoverview Page caps in both modes: the advertised bound, the clamp and what it records.
 * @module tests/unit/tool-shared/page-limits.test
 */
import { z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { createMockContext, runToolContract } from '@cyanheads/mcp-ts-core/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { add } = vi.hoisted(() => ({ add: vi.fn() }));
vi.mock('@cyanheads/mcp-ts-core/utils', async (importOriginal) => {
  const utils = await importOriginal<typeof import('@cyanheads/mcp-ts-core/utils')>();
  return {
    ...utils,
    createCounter: (name: string, description: string, unit?: string) =>
      name === 'pgx.limit_clamps' ? { add } : utils.createCounter(name, description, unit),
  };
});

/** Load the tools as a server started with this setting does. */
async function load(clampLimits?: string) {
  vi.resetModules();
  vi.stubEnv('PGX_CLAMP_LIMITS', clampLimits);
  const [{ allToolDefinitions }, limits, { initCpicService }] = await Promise.all([
    import('@/mcp-server/tools/definitions/index.js'),
    import('@/mcp-server/tools/shared/page-limits.js'),
    import('@/services/cpic/cpic-service.js'),
  ]);
  initCpicService();
  const tool = (name: string) => {
    const found = allToolDefinitions.find((definition) => definition.name === name);
    if (!found) throw new Error(`Unknown tool ${name}`);
    return found as (typeof allToolDefinitions)[0];
  };
  return { ...limits, tool };
}
/** Serve one drug and one guideline, nothing else, and record each request. */
function network() {
  const rows = new Map<string, object[]>([
    ['drug', [{ drugid: 'D1', name: 'example' }]],
    ['guideline', [{ id: 1, name: 'Guideline' }]],
    ...['allele', 'gene', 'pair_view', 'recommendation', 'test_alert'].map(
      (endpoint) => [endpoint, []] as [string, object[]],
    ),
  ]);
  const requests: URL[] = [];
  vi.stubGlobal('fetch', async (input: string) => {
    const url = new URL(input);
    requests.push(url);
    const served = rows.get(url.pathname.slice('/v1/'.length));
    if (!served) throw new Error(`Unexpected source path ${url.pathname}`);
    return Response.json(served, {
      headers: { 'content-range': served.length ? '0-0/1' : '*/0' },
    });
  });
  return requests;
}
const properties = (shape: Parameters<typeof z.object>[0], io: 'input' | 'output') =>
  z.toJSONSchema(z.object(shape), { io }).properties as Record<string, any>;

beforeEach(() => add.mockClear());
afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const cases = [
  { name: 'pgx_search_pairs', field: 'limit', cap: 1000, usual: 25, input: {} },
  {
    name: 'pgx_get_guideline',
    field: 'limit',
    cap: 100,
    usual: 25,
    input: { by: 'id', guidelineId: 1 },
  },
  { name: 'pgx_search_alleles', field: 'limit', cap: 400, usual: 25, input: { geneSymbol: 'G' } },
  {
    name: 'pgx_get_recommendations',
    field: 'limit',
    cap: 400,
    usual: 10,
    input: { mode: 'drug', drugId: 'D1' },
  },
  {
    name: 'pgx_get_recommendations',
    field: 'incompleteLimit',
    cap: 2000,
    usual: 25,
    input: { mode: 'drug', drugId: 'D1', view: 'test_alerts' },
  },
  { name: 'pgx_list_reference', field: 'limit', cap: 1000, usual: 25, input: { topic: 'genes' } },
] as const;

it.each(cases)(
  'clamps $name $field above $cap with one notice, log line and count',
  async ({ name, field, cap }) => {
    const { clampLimit, pageLimits } = await load();
    const limit = Object.values(pageLimits).find(
      (entry) => entry.tool === name && entry.field === field,
    )!;
    const ctx = createMockContext();
    const info = vi.spyOn(ctx.log, 'info');
    for (const requested of [1, cap - 1, cap])
      expect(clampLimit(limit, requested, ctx)).toEqual({ applied: requested, notices: [] });
    expect(info).not.toHaveBeenCalled();
    expect(add).not.toHaveBeenCalled();
    for (const requested of [cap + 1, Number.MAX_SAFE_INTEGER]) {
      info.mockClear();
      add.mockClear();
      expect(clampLimit(limit, requested, ctx)).toEqual({
        applied: cap,
        notices: [
          `Requested ${field} ${requested} was reduced to ${cap}, the most this tool returns per call.`,
        ],
      });
      expect(info.mock.calls).toEqual([
        ['Page limit clamped', { tool: name, field, requested, applied: cap }],
      ]);
      expect(add.mock.calls).toEqual([[1, { 'mcp.tool.name': name, field }]]);
    }
  },
);

describe.each(cases)('$name $field', ({ name, field, cap, usual, input }) => {
  const text = cap.toLocaleString('en-US');
  it.each([undefined, 'true'] as const)('reduces a larger value with setting %s', async (mode) => {
    const { tool } = await load(mode);
    const requests = network();
    const definition = tool(name);
    expect(properties(definition.input.shape, 'input')[field]).toMatchObject({
      type: 'integer',
      minimum: 1,
      maximum: Number.MAX_SAFE_INTEGER,
      default: usual,
      description: expect.stringContaining(
        `(default ${usual}). Values above ${text} are reduced to ${text} with a notice.`,
      ),
    });

    const exact = await runToolContract(definition, { ...input, [field]: cap } as object);
    expect(exact.isError).not.toBe(true);
    expect(JSON.stringify(exact)).not.toContain('was reduced to');
    expect(add).not.toHaveBeenCalled();

    requests.length = 0;
    const clamped = await runToolContract(definition, { ...input, [field]: cap + 1 } as object);
    const notice = `Requested ${field} ${cap + 1} was reduced to ${cap}, the most this tool returns per call.`;
    expect(clamped.structuredContent).toMatchObject({
      effectiveQuery: { [field]: cap },
      notices: expect.arrayContaining([notice]),
      ...(field === 'limit'
        ? { cap, page: { limit: cap } }
        : { cap: 10, page: { limit: 10 }, incompletePage: { limit: cap } }),
    });
    expect(JSON.stringify(clamped.content)).toContain(notice);
    expect(add.mock.calls).toEqual([[1, { 'mcp.tool.name': name, field }]]);
    expect(requests.length).toBeGreaterThan(0);
    const longest = Math.max(...requests.map((url) => Number(url.searchParams.get('limit'))));
    expect(longest).toBeLessThanOrEqual(cap + 1);
  });
  it('advertises the cap and refuses a larger value before any request when clamping is off', async () => {
    const { tool } = await load('false');
    const requests = network();
    const definition = tool(name);
    const schema = properties(definition.input.shape, 'input')[field];
    expect(schema).toMatchObject({ type: 'integer', minimum: 1, maximum: cap, default: usual });
    expect(schema.description).toContain(`up to ${text} (default ${usual}).`);
    expect(schema.description).not.toContain('reduced');

    const refused = await runToolContract(definition, { ...input, [field]: cap + 1 } as object);
    expect(refused.isError).toBe(true);
    expect(refused.structuredContent).toMatchObject({
      error: { code: JsonRpcErrorCode.InvalidParams, message: expect.stringContaining(field) },
    });
    expect(JSON.stringify(refused.content)).toContain(String(cap));
    expect(requests).toEqual([]);
    for (const value of [0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1])
      expect(definition.input.safeParse({ ...input, [field]: value }).success).toBe(false);

    const exact = await runToolContract(definition, { ...input, [field]: cap } as object);
    expect(exact.structuredContent).toMatchObject({ effectiveQuery: { [field]: cap } });
    expect(add).not.toHaveBeenCalled();
  });
});

it('leaves an invalid setting for startup to report by name', async () => {
  await load('maybe');
  const { getServerConfig } = await import('@/config/server-config.js');
  expect(getServerConfig).toThrow(
    expect.objectContaining({
      code: JsonRpcErrorCode.ConfigurationError,
      message: expect.stringContaining('PGX_CLAMP_LIMITS'),
    }),
  );
});

it('records both recommendation fields when both are clamped', async () => {
  const { tool } = await load();
  network();
  const result = await runToolContract(tool('pgx_get_recommendations'), {
    mode: 'drug',
    drugId: 'D1',
    limit: 5000,
    incompleteLimit: 6000,
  } as object);
  expect(result.structuredContent).toMatchObject({
    notices: expect.arrayContaining([
      'Requested limit 5000 was reduced to 400, the most this tool returns per call.',
      'Requested incompleteLimit 6000 was reduced to 2000, the most this tool returns per call.',
    ]),
  });
  expect(add.mock.calls.map(([, attributes]) => attributes.field)).toEqual([
    'limit',
    'incompleteLimit',
  ]);
});

it('publishes the same output schema in both modes, with no cap in it', async () => {
  const published = async (mode: 'true' | 'false') => {
    const { tool } = await load(mode);
    return cases.map(({ name }) => {
      const { enrichment, output } = tool(name);
      return properties({ ...output.shape, ...enrichment }, 'output');
    });
  };
  const clamping = await published('true');
  expect(await published('false')).toEqual(clamping);
  for (const schema of clamping) {
    const bounds = [
      schema.cap,
      schema.page.properties.limit,
      schema.effectiveQuery.properties.limit,
      ...(schema.incompletePage
        ? [schema.incompletePage.properties.limit, schema.effectiveQuery.properties.incompleteLimit]
        : []),
    ];
    for (const bound of bounds)
      expect(bound).toMatchObject({ minimum: 1, maximum: Number.MAX_SAFE_INTEGER });
  }
});

it('keeps static reference topics at 100 without a clamp', async () => {
  const { tool } = await load();
  const requests = network();
  const reference = tool('pgx_list_reference');
  const result = await runToolContract(reference, { topic: 'cpic_levels', limit: 5000 } as object);
  expect(result.structuredContent).toMatchObject({
    cap: 100,
    page: { limit: 100, returned: 8 },
    effectiveQuery: { limit: 100 },
    notices: [expect.stringContaining('Static vocabulary verified')],
  });
  expect(add).not.toHaveBeenCalled();
  expect(requests).toEqual([]);
});

it.each(['true', 'false'] as const)(
  'states every cap in the input formats with clamping %s',
  async (mode) => {
    const { tool } = await load(mode);
    const result = await runToolContract(tool('pgx_list_reference'), {
      topic: 'input_formats',
    } as object);
    const { items } = result.structuredContent as { items: { value: string; meaning: string }[] };
    const meaning = (value: string) => items.find((item) => item.value === value)?.meaning;
    const rule =
      'A larger value is reduced to the cap with a notice, or fails validation when the input schema states the cap as its maximum.';
    expect(meaning('allele and guideline paging')).toContain(
      `One call returns at most 400 alleles or 100 guideline rows. ${rule}`,
    );
    expect(meaning('pair, reference and recommendation paging')).toContain(
      `One call returns at most 1,000 pairs or live reference rows, 400 recommendations or alerts, and independently 2,000 incomplete diagnostics. ${rule}`,
    );
  },
);
