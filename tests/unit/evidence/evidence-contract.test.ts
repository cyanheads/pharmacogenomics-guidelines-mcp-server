/**
 * @fileoverview Real evidence tool contracts across structured and CommonMark surfaces.
 * @module tests/unit/evidence/evidence-contract.test
 */
import { z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { createMockContext, runToolContract } from '@cyanheads/mcp-ts-core/testing';
import { Parser } from 'commonmark';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getRecommendationsTool } from '@/mcp-server/tools/definitions/get-recommendations.tool.js';
import { lookupDiplotypeTool } from '@/mcp-server/tools/definitions/lookup-diplotype.tool.js';
import { searchAllelesTool } from '@/mcp-server/tools/definitions/search-alleles.tool.js';
import { initCpicService } from '@/services/cpic/cpic-service.js';
import { stall } from '../stall.js';

type ContractResult = Awaited<ReturnType<typeof runToolContract>>;

function assertTwin(result: ContractResult) {
  expect(result.isError).not.toBe(true);
  const fences: unknown[] = [];
  let prose = '';
  for (const block of result.content) {
    if (block.type !== 'text') continue;
    const walker = new Parser().parse(block.text).walker();
    for (let event = walker.next(); event; event = walker.next()) {
      if (event.entering && event.node.type === 'code_block' && event.node.info === 'json') {
        fences.push(JSON.parse(event.node.literal ?? ''));
      }
      if (event.entering && event.node.type === 'text') prose += event.node.literal;
      if (event.entering && (event.node.type === 'softbreak' || event.node.type === 'linebreak'))
        prose += '\n';
      if (!event.entering && event.node.type === 'paragraph') prose += '\n';
    }
  }
  const structured = result.structuredContent as Record<string, unknown>;
  expect(structured).toBeDefined();
  const { effectiveQuery, notices, truncated, shown, cap, ...domain } = structured ?? {};
  expect(fences).toContainEqual(domain);
  expect(fences).toContainEqual(effectiveQuery);
  expect(fences).toContainEqual(notices);
  if (cap !== undefined) {
    expect(prose).toContain(`cap: ${cap}`);
    expect(prose).toContain(`shown: ${shown}`);
    expect(prose).toContain(`truncated: ${truncated}`);
  }
  return structured ?? {};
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

type Answer = (url: URL, init: RequestInit) => Promise<Response>;
/** Answer the endpoints an allele page may read, recording when each request starts. */
function alleleSource(answers: {
  allele: Answer;
  change_log?: Answer;
  file_note?: Answer;
  population_frequency_view?: Answer;
}) {
  const requests: { at: number; endpoint: string; url: URL }[] = [];
  const running = new Set<object>();
  const empty: Answer = async () => source([]);
  const routes = new Map<string, Answer>([
    ['file_note', empty],
    ['change_log', empty],
    ...Object.entries(answers),
  ]);
  vi.stubGlobal('fetch', async (input: string, init: RequestInit) => {
    const url = new URL(input);
    const endpoint = url.pathname.slice('/v1/'.length);
    const request = { at: Date.now(), endpoint, url };
    requests.push(request);
    const answer = routes.get(endpoint);
    if (!answer) throw new Error(`Unexpected source endpoint ${endpoint}`);
    init.signal?.throwIfAborted();
    running.add(request);
    try {
      return await answer(url, init);
    } finally {
      running.delete(request);
    }
  });
  return { requests, running };
}
/** Serve the rows that satisfy every equality filter, one requested page at a time. */
function rowsOf(rows: Record<string, unknown>[]): Answer {
  return async (url) => {
    const selected = rows.filter((row) =>
      [...url.searchParams].every(
        ([key, value]) => !value.startsWith('eq.') || String(row[key]) === value.slice(3),
      ),
    );
    const offset = Number(url.searchParams.get('offset'));
    const page = selected.slice(offset, offset + Number(url.searchParams.get('limit')));
    return source(page, selected.length, offset);
  };
}
/** Answer after a wait, unless the request is aborted first. */
function delayed(ms: number, answer: Answer): Answer {
  return (url, init) =>
    new Promise((resolve, reject) => {
      const timer = setTimeout(() => resolve(answer(url, init)), ms);
      init.signal?.addEventListener(
        'abort',
        () => {
          clearTimeout(timer);
          reject(init.signal?.reason);
        },
        { once: true },
      );
    });
}

beforeEach(() => initCpicService());
afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe('pgx_lookup_diplotype contract', () => {
  it('does not invent aliases for multi-component or mismatched-gene notation', async () => {
    const attempted: string[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => {
        attempted.push(new URL(url).searchParams.get('diplotype') ?? '');
        return source([]);
      }),
    );
    const output = assertTwin(
      await runToolContract(lookupDiplotypeTool, { geneSymbol: 'CYP2C19', diplotype: '*1/*2/*3' }),
    );
    expect(output).toMatchObject({ found: false, matchedDiplotype: null, records: [] });
    expect(attempted).toEqual(['eq.*1/*2/*3']);
  });
  const row = {
    genesymbol: 'CYP2C19',
    diplotype: '*1/*2',
    function1: 'SOURCE SLOT ONE',
    function2: 'SOURCE SLOT TWO',
    activityvalue1: null,
    totalactivityscore: 'n/a',
    description: '```\r\n data  \n\n',
    consultationtext: 'Read https://example.org/guideline_(a).',
    generesult: 'Intermediate Metabolizer',
    diplotypekey: { CYP2C19: { '*1': 1, '*2': 1 } },
    lookupkey: { CYP2C19: 'Intermediate Metabolizer' },
  };
  it.each(['*1/*2', '*2/*1', 'CYP2C19 *2/*1', '*1 / *2', 'cyp2c19*1/CYP2C19*2'])(
    'resolves %s while preserving source slot assignments',
    async (diplotype) => {
      const attempted: string[] = [];
      vi.stubGlobal(
        'fetch',
        vi.fn(async (input: string) => {
          const params = new URL(input).searchParams;
          expect(params.get('genesymbol')).toBe('eq.CYP2C19');
          const notation = params.get('diplotype')?.slice(3) ?? '';
          attempted.push(notation);
          return source(notation === row.diplotype ? [row] : []);
        }),
      );
      const output = assertTwin(
        await runToolContract(lookupDiplotypeTool, { geneSymbol: ' cyp2c19 ', diplotype }),
      );
      expect(output).toMatchObject({
        found: true,
        matchedDiplotype: '*1/*2',
        records: [row],
        notices: [],
        effectiveQuery: { geneSymbol: 'CYP2C19', diplotype },
      });
      expect(attempted[0]).toBe(diplotype);
      expect(attempted.at(-1)).toBe('*1/*2');
    },
  );
  it.each([
    {
      gene: 'HLA-B',
      input: 'HLA-B*57:01 POSITIVE',
      notation: '*57:01 positive',
      key: { 'HLA-B': { '*57:01': 1 } },
    },
    {
      gene: 'CFTR',
      input: 'F508del/F508del',
      notation: 'F508del/F508del',
      key: { CFTR: { F508del: 2 } },
    },
  ])('preserves source maps for $gene notation', async ({ gene, input, notation, key }) => {
    const record = {
      genesymbol: gene,
      diplotype: notation,
      diplotypekey: key,
      consultationtext: null,
    };
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) =>
        source(new URL(url).searchParams.get('diplotype') === `eq.${notation}` ? [record] : []),
      ),
    );
    const output = assertTwin(
      await runToolContract(lookupDiplotypeTool, { geneSymbol: gene, diplotype: input }),
    );
    expect(output).toMatchObject({ found: true, matchedDiplotype: notation, records: [record] });
  });
  it.each([
    ['CYP2C19F508del', ['CYP2C19F508del']],
    ['OTHER F508del', ['OTHER F508del']],
    ['c.1905+1G>A (*2A)', ['c.1905+1G>A (*2A)']],
    ['*1x≥3/*4', ['*1x≥3/*4', '*4/*1x≥3']],
    ['CYP2C19*1/CYP2C19*2', ['CYP2C19*1/CYP2C19*2', '*1/*2', '*2/*1']],
    ['*1 / *1', ['*1 / *1', '*1/*1']],
    ['OTHER*1/CYP2C19*2', ['OTHER*1/CYP2C19*2', 'OTHER*1/*2', '*2/OTHER*1']],
  ] as const)('tries each distinct spelling in order for %s', async (diplotype, attempts) => {
    const seen: string[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => {
        seen.push(new URL(url).searchParams.get('diplotype')?.slice(3) ?? '');
        return source([]);
      }),
    );
    const output = assertTwin(
      await runToolContract(lookupDiplotypeTool, { geneSymbol: 'CYP2C19', diplotype }),
    );
    expect(output).toMatchObject({ found: false, matchedDiplotype: null });
    expect(seen).toEqual(attempts);
  });
  it('retains exact source notation before treating it as an alias', async () => {
    const diplotype = 'CYP2C19*1/CYP2C19*2';
    const exact = { ...row, diplotype };
    const fetch = vi.fn(async () => source([exact]));
    vi.stubGlobal('fetch', fetch);
    expect(
      assertTwin(await runToolContract(lookupDiplotypeTool, { geneSymbol: 'CYP2C19', diplotype })),
    ).toMatchObject({ found: true, matchedDiplotype: diplotype, records: [exact] });
    expect(fetch).toHaveBeenCalledTimes(1);
  });
  it.each([
    ['G6PD', 'g6pd A- 202A_376G', 'A- 202A_376G'],
    ['MT-RNR1', 'MT-RNR1  m.1555A>G', 'm.1555A>G'],
    ['CYP2D6', '*1x>=3/*4', '*1x≥3/*4'],
    ['CYP2D6', 'CYP2D6*4 / cyp2d6 *2x >= 3', '*2x≥3/*4'],
    ['CYP2D6', '*1x>=3/*4x>=3', '*1x≥3/*4x≥3'],
  ])('resolves %s alias %s without losing ambiguity', async (geneSymbol, diplotype, matched) => {
    const records = ['one', 'two'].map((description) => ({
      genesymbol: geneSymbol,
      diplotype: matched,
      description,
    }));
    const seen: string[] = [];
    vi.stubGlobal('fetch', async (url: string) => {
      const value = new URL(url).searchParams.get('diplotype')?.slice(3) ?? '';
      seen.push(value);
      return source(value === matched ? records : []);
    });
    expect(
      assertTwin(await runToolContract(lookupDiplotypeTool, { geneSymbol, diplotype })),
    ).toMatchObject({ found: true, inputDiplotype: diplotype, matchedDiplotype: matched, records });
    expect(seen[0]).toBe(diplotype);
    expect(new Set(seen).size).toBe(seen.length);
  });
  it.each([0, 2])('retains missing or ambiguous source results (%i records)', async (count) => {
    const rows = Array.from({ length: count }, (_, index) => ({
      ...row,
      description: `candidate ${index}`,
    }));
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => source(rows)),
    );
    const output = assertTwin(
      await runToolContract(lookupDiplotypeTool, { geneSymbol: 'CYP2C19', diplotype: '*1/*2' }),
    );
    expect(output.records).toEqual(rows);
    expect(output.found).toBe(count > 0);
    expect(output.guidance).toBe(
      count === 0
        ? 'Use pgx_search_alleles with nameContains to find full allele names for this gene and pgx_list_reference with topic phenotypes to check supported results. Supply a supported diplotype or allele-status result.'
        : 'Call pgx_list_reference with topic phenotypes for this gene; do not infer one gene result from an ambiguous diplotype.',
    );
    expect(output.notices).toEqual([output.guidance]);
  });
});

describe('diplotype slot descriptions', () => {
  it.each([
    ['function1', 'Source function in slot 1'],
    ['function2', 'Source function in slot 2'],
    ['activityvalue1', 'for the same allele as function1'],
    ['activityvalue2', 'for the same allele as function2'],
  ])('tells %s readers of both tools that slots are not in allele order', (field, subject) => {
    const lookup = z.toJSONSchema(lookupDiplotypeTool.output) as any;
    const matching = z.toJSONSchema(getRecommendationsTool.output) as any;
    const slot = lookup.properties.records.items.properties[field];
    expect(slot).toEqual(
      matching.properties.geneResolutions.items.properties.records.items.properties[field],
    );
    expect(slot.type).toEqual(['string', 'null']);
    for (const claim of [
      subject,
      'can differ from the allele order in diplotype or in the request',
      'call pgx_search_alleles with its exact name',
    ])
      expect(slot.description).toContain(claim);
    expect(slot.description).not.toMatch(/first allele|second allele|allele slot/);
  });
});

describe('pgx_search_alleles contract', () => {
  it.each([
    [{ name: '*1x>=3' }, 'eq.*1x≥3', '*1x≥3'],
    [{ name: 'CYP2D6 *2x >= 3' }, 'eq.*2x≥3', '*2x≥3'],
    [{ name: '*4x>=3' }, 'eq.*4x≥3', '*4x≥3'],
    [{ nameContains: '>= 3' }, 'imatch.≥3', '≥3'],
  ] as const)('resolves copy number selector %j', async (selector, filter, effective) => {
    const name = 'name' in selector ? effective : '*1x≥3';
    const row = { id: 1, genesymbol: 'CYP2D6', name, definitionid: 2 };
    const { requests } = alleleSource({
      allele: async (url) => source(url.searchParams.get('name') === filter ? [row] : []),
    });
    const result = assertTwin(
      await runToolContract(searchAllelesTool, { geneSymbol: 'CYP2D6', ...selector }),
    );
    expect(result.items).toEqual([row]);
    expect(result.effectiveQuery).toMatchObject({
      ['name' in selector ? 'name' : 'nameContains']: effective,
    });
    if ('name' in selector)
      expect(requests[0]?.url.searchParams.get('name')).toBe(`eq.${selector.name}`);
  });
  it('sends a complete HGVS name literally and leaves the default definition intact', async () => {
    const name = 'c.1905+1G>A (*2A)';
    const row = {
      id: 1,
      name,
      genesymbol: 'DPYD',
      definitionid: 2,
      allele_definition: { id: 2, genesymbol: 'DPYD', name, version: 3 },
    };
    const fetch = vi.fn(async (input: string) => {
      const params = new URL(input).searchParams;
      expect(params.get('name')).toBe('eq.c.1905+1G>A (*2A)');
      expect(params.get('select')).toBe('*,allele_definition(*)');
      return source([row]);
    });
    vi.stubGlobal('fetch', fetch);
    const output = assertTwin(
      await runToolContract(searchAllelesTool, { geneSymbol: 'DPYD', name }),
    );
    expect(output.items).toEqual([row]);
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it.each(['*17', 'cyp2c19 *17'])('resolves literal status and safe name %s', async (name) => {
    const requests: URL[] = [];
    const record = {
      id: 17,
      genesymbol: 'CYP2C19',
      name: '*17',
      definitionid: 17,
      clinicalfunctionalstatus: 'No function (a+b)',
    };
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: string) => {
        const url = new URL(input);
        requests.push(url);
        if (url.pathname.endsWith('/population_frequency_view')) return source([]);
        return source(
          url.searchParams.get('name') === 'eq.*17' &&
            url.searchParams.get('clinicalfunctionalstatus') === 'imatch.^no function \\(a\\+b\\)$'
            ? [record]
            : [],
        );
      }),
    );
    const output = assertTwin(
      await runToolContract(searchAllelesTool, {
        geneSymbol: 'CYP2C19',
        name,
        clinicalFunctionalStatus: 'no function (a+b)',
        includePopulationFrequencies: true,
      }),
    );
    expect(output.items).toEqual([{ ...record, populationFrequencies: [] }]);
    expect(output.effectiveQuery).toMatchObject({ name: '*17' });
    expect(
      requests
        .filter((url) => url.pathname.endsWith('/allele'))
        .map((url) => url.searchParams.get('name')),
    ).toEqual(name === '*17' ? ['eq.*17'] : ['eq.cyp2c19 *17', 'eq.*17']);
  });
  it.each(['CYP2D6*17', 'CYP2C19 F508del'])('does not invent an alias for %s', async (name) => {
    const fetch = vi.fn(async () => source([]));
    vi.stubGlobal('fetch', fetch);
    const output = assertTwin(
      await runToolContract(searchAllelesTool, { geneSymbol: 'CYP2C19', name }),
    );
    expect(output.items).toEqual([]);
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(output.notices)).not.toContain('clinicalFunctionalStatus');
    expect(JSON.stringify(output.notices)).toContain('name');
  });
  it('retains a literal gene-prefixed source name before trying an alias', async () => {
    const record = { id: 1, genesymbol: 'G', name: 'G*1', definitionid: 1 };
    const fetch = vi.fn(async (input: string) =>
      new URL(input).pathname.endsWith('/allele') ? source([record]) : source([]),
    );
    vi.stubGlobal('fetch', fetch);
    const output = assertTwin(
      await runToolContract(searchAllelesTool, {
        geneSymbol: 'G',
        name: 'G*1',
        includePopulationFrequencies: true,
      }),
    );
    expect(output.items).toEqual([{ ...record, populationFrequencies: [] }]);
    expect(output.effectiveQuery).toMatchObject({ name: 'G*1' });
    expect(fetch).toHaveBeenCalledTimes(2);
  });
  it.each([true, false])(
    'keeps exact-name precedence on past-end pages (known total %s)',
    async (known) => {
      const names: string[] = [];
      vi.stubGlobal(
        'fetch',
        vi.fn(async (input: string) => {
          const url = new URL(input);
          names.push(url.searchParams.get('name') ?? '');
          if (Number(url.searchParams.get('offset')) > 0)
            return known ? source([], 1) : Response.json([]);
          return source([{ id: 1, genesymbol: 'G', name: 'G*1', definitionid: 1 }]);
        }),
      );
      const output = assertTwin(
        await runToolContract(searchAllelesTool, { geneSymbol: 'G', name: 'G*1', offset: 99 }),
      );
      expect(output.items).toEqual([]);
      expect(output.effectiveQuery).toMatchObject({ name: 'G*1' });
      expect(names).toEqual(known ? ['eq.G*1'] : ['eq.G*1', 'eq.G*1']);
    },
  );
  it('keeps nullable and absent definition fields distinct and joins by both source keys', async () => {
    const rows = [
      { id: 1, genesymbol: 'G', name: '*1', definitionid: 1, allele_definition: null },
      { id: 2, genesymbol: 'G', name: '*2', definitionid: 2 },
    ];
    const frequency = {
      genesymbol: 'G',
      name: '*1',
      population_group: 'A',
      freq_min: null,
      freq_max: 0.25,
      freq_avg: 0,
      freq_weighted_avg: 0.125,
    };
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: string) =>
        new URL(input).pathname.endsWith('/allele')
          ? source(rows)
          : source([
              frequency,
              { ...frequency, genesymbol: 'OTHER' },
              { ...frequency, name: '*99' },
            ]),
      ),
    );
    const output = assertTwin(
      await runToolContract(searchAllelesTool, {
        geneSymbol: 'G',
        clinicalFunctionalStatus: ' ',
        includePopulationFrequencies: true,
      }),
    );
    expect(output.items).toEqual([
      { ...rows[0], populationFrequencies: [frequency] },
      { ...rows[1], populationFrequencies: [] },
    ]);
  });
  const allele = {
    id: 1,
    genesymbol: 'CYP2C19',
    name: '*2',
    definitionid: 4,
    version: 2,
    frequency: { group: null },
    inferredfrequency: true,
    findings: '\r\n ``` **source**  \n',
    allele_definition: { id: 4, genesymbol: 'CYP2C19', name: '*2', pharmvarid: null, version: 8 },
  };
  const variantSelect = '*,allele_definition(*,allele_location_value(*,sequence_location(*)))';
  describe('dbsnpId', () => {
    const column = 'hit.allele_location_value.sequence_location.dbsnpid';
    const geneSymbol = 'CYP2C19';
    it.each(['rs', '123', 'rs 1', 'rs-1', 'rs１', 'rs1.2', 'rs2\n3', 'rs1&x', 'rs1\0'])(
      'rejects %j before fetching',
      async (dbsnpId) => {
        const { requests } = alleleSource({ allele: rowsOf([]) });
        const result = await runToolContract(searchAllelesTool, { geneSymbol, dbsnpId });
        expect(result.structuredContent).toMatchObject({
          error: {
            code: JsonRpcErrorCode.ValidationError,
            data: {
              reason: 'invalid_selector',
              recovery: { hint: expect.stringContaining('dbsnpId') },
            },
          },
        });
        expect(JSON.stringify(result.content)).toContain('dbsnpId');
        expect(requests).toHaveLength(0);
      },
    );
    it('omits a blank selector from the URL, echo and notice', async () => {
      const { requests } = alleleSource({ allele: rowsOf([]) });
      const output = assertTwin(
        await runToolContract(searchAllelesTool, { geneSymbol, dbsnpId: '  ' }),
      );
      expect(output.effectiveQuery).not.toHaveProperty('dbsnpId');
      expect(JSON.stringify(output.notices)).not.toContain('dbsnpId');
      expect(requests[0]?.url.searchParams.has(column)).toBe(false);
      expect(requests[0]?.url.searchParams.get('select')).toBe('*,allele_definition(*)');
    });
    it('keeps all sibling calls, locations and origins alongside optional evidence', async () => {
      const variants = [
        {
          locationid: 5,
          variantallele: 'R',
          sequence_location: { id: 5, dbsnpid: 'rs4244285', version: 7 },
        },
        {
          locationid: 6,
          variantallele: 'T',
          sequence_location: { id: 6, dbsnpid: null, position: 123, version: 8 },
        },
      ];
      const { requests } = alleleSource({
        allele: async () =>
          source([
            {
              ...allele,
              allele_definition: { ...allele.allele_definition, allele_location_value: variants },
            },
          ]),
        population_frequency_view: rowsOf([]),
      });
      const output = assertTwin(
        await runToolContract(searchAllelesTool, {
          geneSymbol,
          dbsnpId: ' RS4244285 ',
          nameContains: '*2',
          clinicalFunctionalStatus: 'No function',
          includeDefinitionVariants: true,
          includePopulationFrequencies: true,
        }),
      );
      const params = requests[0]?.url.searchParams;
      expect(params?.get(column)).toBe('eq.rs4244285');
      expect(params?.get('select')).toContain(variantSelect);
      expect(params?.get('name')).toBe('imatch.\\*2');
      expect(params?.get('clinicalfunctionalstatus')).toBe('imatch.^No function$');
      expect(requests).toHaveLength(4);
      for (const { url } of requests.slice(1)) expect(url.searchParams.has(column)).toBe(false);
      expect(output.items).toStrictEqual([
        { ...allele, definitionVariants: variants, populationFrequencies: [] },
      ]);
      expect(output).toMatchObject({
        effectiveQuery: { dbsnpId: 'rs4244285', nameContains: '*2' },
        definitionNotes: [],
        definitionChanges: [],
        provenance: {
          rowVersions: expect.arrayContaining([
            {
              path: '/items/0/definitionVariants/1/sequence_location',
              version: 8,
              requestIndex: 0,
            },
          ]),
        },
      });
    });
    it('filters the exact name, existence check and copy-number retry', async () => {
      const { requests } = alleleSource({ allele: async () => Response.json([]) });
      const output = assertTwin(
        await runToolContract(searchAllelesTool, {
          geneSymbol: 'CYP2D6',
          name: 'CYP2D6*1x>=3',
          dbsnpId: 'rS001',
          offset: 1,
        }),
      );
      expect(
        requests.map(({ url }) => ['name', column, 'offset'].map((k) => url.searchParams.get(k))),
      ).toEqual([
        ['eq.CYP2D6*1x>=3', 'eq.rs001', '1'],
        ['eq.CYP2D6*1x>=3', 'eq.rs001', '0'],
        ['eq.*1x≥3', 'eq.rs001', '1'],
      ]);
      expect(output.effectiveQuery).toMatchObject({ name: '*1x≥3', dbsnpId: 'rs001' });
      expect(JSON.stringify(output.notices)).toContain('name and dbsnpId filters');
    });
    it.each([
      [0, 400, 400],
      [400, 1, null],
      [401, 0, null],
    ] as const)('pages filtered rows at offset %i', async (offset, returned, nextOffset) => {
      const rows = Array.from({ length: 401 }, (_, id) => ({ ...allele, id }));
      const { requests } = alleleSource({
        allele: async ({ searchParams }) =>
          searchParams.get(column) === 'eq.rs1'
            ? source(rows.slice(offset, offset + 401), 401, offset)
            : source([]),
      });
      const output = assertTwin(
        await runToolContract(searchAllelesTool, {
          geneSymbol,
          dbsnpId: 'rs1',
          limit: 400,
          offset,
        }),
      );
      expect(requests).toHaveLength(1);
      expect(requests[0]?.url.searchParams.get('offset')).toBe(String(offset));
      expect(output.page).toMatchObject({ returned, nextOffset, total: 401 });
      expect(output.items).toEqual(rows.slice(offset, offset + 400));
      if (!returned) expect(JSON.stringify(output.notices)).toContain('past the last row');
    });
  });
  it.each([
    ['*2a', 'imatch.\\*2a'],
    ['(*2A)', 'imatch.\\(\\*2A\\)'],
    ['c.1905+1G>A', 'imatch.c\\.1905\\+1G>A'],
  ])('matches literal DPYD fragment %s alongside exact status', async (fragment, filter) => {
    const row = { id: 1, genesymbol: 'DPYD', name: 'c.1905+1G>A (*2A)', definitionid: 2 };
    const fetch = vi.fn(async (input: string) => {
      const params = new URL(input).searchParams;
      expect(params.getAll('name')).toEqual([filter]);
      expect(params.get('genesymbol')).toBe('eq.DPYD');
      expect(params.get('clinicalfunctionalstatus')).toBe('imatch.^no function$');
      expect(params.get('select')).toBe('*,allele_definition(*)');
      return source([row]);
    });
    vi.stubGlobal('fetch', fetch);
    const output = assertTwin(
      await runToolContract(searchAllelesTool, {
        geneSymbol: 'dpyd',
        name: ' ',
        nameContains: ` ${fragment} `,
        clinicalFunctionalStatus: 'no function',
        includeDefinitionVariants: false,
      }),
    );
    expect(output.items).toEqual([row]);
    expect(output.effectiveQuery).toEqual({
      geneSymbol: 'DPYD',
      nameContains: fragment,
      clinicalFunctionalStatus: 'no function',
      includeDefinitionVariants: false,
      includePopulationFrequencies: false,
      limit: 25,
      offset: 0,
    });
    expect(fetch).toHaveBeenCalledTimes(1);
  });
  it.each([
    ['DPYD*2A', 'imatch.DPYD\\*2A'],
    ['.*|\\', 'imatch.\\.\\*\\|\\\\'],
    ['a'.repeat(500), `imatch.${'a'.repeat(500)}`],
  ])('never broadens substring misses for %s', async (nameContains, filter) => {
    const fetch = vi.fn(async (input: string) => {
      expect(new URL(input).searchParams.get('name')).toBe(filter);
      return source([]);
    });
    vi.stubGlobal('fetch', fetch);
    const output = assertTwin(
      await runToolContract(searchAllelesTool, {
        geneSymbol: 'DPYD',
        nameContains,
        includeDefinitionVariants: true,
        includePopulationFrequencies: true,
      }),
    );
    expect(output.items).toEqual([]);
    expect(output.notices).toEqual([
      'No alleles matched. Call pgx_list_reference with topic genes to check gene coverage, or remove the supplied nameContains filter in pgx_search_alleles.',
    ]);
    expect(fetch).toHaveBeenCalledTimes(1);
  });
  it('rejects conflicting names with actionable recovery before fetching', async () => {
    const fetch = vi.fn();
    vi.stubGlobal('fetch', fetch);
    const result = await runToolContract(searchAllelesTool, {
      geneSymbol: 'DPYD',
      name: ' Reference ',
      nameContains: ' ref ',
    });
    expect(result.structuredContent).toMatchObject({
      error: {
        data: {
          reason: 'invalid_selector',
          recovery: { hint: expect.stringContaining('nameContains') },
        },
      },
    });
    expect(JSON.stringify(result.content)).toContain('nameContains');
    expect(fetch).not.toHaveBeenCalled();
  });
  it('rejects overlong name fragments before fetching', async () => {
    const fetch = vi.fn();
    vi.stubGlobal('fetch', fetch);
    const result = await runToolContract(searchAllelesTool, {
      geneSymbol: 'DPYD',
      nameContains: 'x'.repeat(501),
    });
    expect(result.structuredContent).toMatchObject({
      error: { code: JsonRpcErrorCode.InvalidParams },
    });
    expect(fetch).not.toHaveBeenCalled();
  });
  it('returns sparse relationships exactly once without synthesizing missing rows', async () => {
    const definition = allele.allele_definition;
    const base = { id: 1, genesymbol: 'CYP2C19', name: '*1', definitionid: 4 };
    const parents = [
      base,
      { ...base, id: 2, allele_definition: null },
      { ...base, id: 3, allele_definition: definition },
    ];
    const variants = [
      { alleledefinitionid: 4, locationid: 5, variantallele: 'R', sequence_location: null },
      { alleledefinitionid: 4, locationid: 6, variantallele: 'del' },
      {
        alleledefinitionid: 4,
        locationid: 7,
        variantallele: 'ATGA(2)',
        sequence_location: { id: 7, genesymbol: 'CYP2C19', dbsnpid: null, position: null },
      },
    ];
    const relationships = [null, [], variants];
    const { requests } = alleleSource({
      allele: async () =>
        source([
          ...parents,
          ...relationships.map((allele_location_value, index) => ({
            ...base,
            id: index + 4,
            allele_definition: { ...definition, allele_location_value },
          })),
        ]),
    });
    const output = assertTwin(
      await runToolContract(searchAllelesTool, {
        geneSymbol: 'CYP2C19',
        includeDefinitionVariants: true,
      }),
    );
    expect(output.items).toEqual([
      ...parents,
      ...relationships.map((definitionVariants, index) => ({
        ...base,
        id: index + 4,
        allele_definition: definition,
        definitionVariants,
      })),
    ]);
    expect(requests.map(({ endpoint }) => endpoint)).toEqual(['allele', 'file_note', 'change_log']);
    expect(requests[0]?.url.searchParams.get('select')).toBe(variantSelect);
  });
  it('keeps the variant projection on retries but probes exact existence without it', async () => {
    const { requests } = alleleSource({
      allele: async (url) =>
        url.searchParams.get('name') === 'eq.*2'
          ? source(
              [
                {
                  ...allele,
                  allele_definition: { ...allele.allele_definition, allele_location_value: [] },
                },
              ],
              2,
              1,
            )
          : Response.json([]),
    });
    const output = assertTwin(
      await runToolContract(searchAllelesTool, {
        geneSymbol: 'CYP2C19',
        name: 'CYP2C19*2',
        nameContains: ' ',
        includeDefinitionVariants: true,
        offset: 1,
      }),
    );
    expect(
      requests.map(({ endpoint, url }) => [
        endpoint,
        ...['name', 'select', 'offset'].map((key) => url.searchParams.get(key)),
      ]),
    ).toEqual([
      ['allele', 'eq.CYP2C19*2', variantSelect, '1'],
      ['allele', 'eq.CYP2C19*2', '*,allele_definition(*)', '0'],
      ['allele', 'eq.*2', variantSelect, '1'],
      ['file_note', null, '*', '0'],
      ['change_log', null, '*', '0'],
    ]);
    expect(output.effectiveQuery).toMatchObject({ name: '*2', includeDefinitionVariants: true });
    expect(output.effectiveQuery).not.toHaveProperty('nameContains');
    expect(output.items).toEqual([{ ...allele, definitionVariants: [] }]);
    expect(output.provenance).toMatchObject({
      rowVersions: [
        { path: '/items/0', requestIndex: 2, version: 2 },
        { path: '/items/0/allele_definition', requestIndex: 2, version: 8 },
      ],
    });
  });
  it('keeps past-end advice separate from substring and status misses', async () => {
    vi.stubGlobal('fetch', async () => source([], 1));
    const output = assertTwin(
      await runToolContract(searchAllelesTool, {
        geneSymbol: 'DPYD',
        nameContains: '*2A',
        clinicalFunctionalStatus: 'no function',
        offset: 1,
      }),
    );
    expect(output.notices).toEqual([
      'Offset 1 is past the last row (total 1); retry with a smaller offset.',
    ]);
  });
  it('joins all frequency pages by exact gene and allele without synthesizing sparse values', async () => {
    const frequencies = Array.from({ length: 102 }, (_, index) => ({
      genesymbol: 'CYP2C19',
      name: '*2',
      population_group: `group${index}`,
      freq_weighted_avg: index === 0 ? null : 0.125,
      subjectcount: index === 0 ? null : 8,
    }));
    const requests: URL[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: string) => {
        const url = new URL(input);
        requests.push(url);
        if (url.pathname.endsWith('/allele')) {
          expect(url.searchParams.get('select')).toBe('*,allele_definition(*)');
          expect(url.searchParams.get('name')).toBe('eq.*2');
          return source([allele]);
        }
        expect(url.pathname).toBe('/v1/population_frequency_view');
        expect(url.searchParams.get('name')).toBe('in.("*2")');
        const offset = Number(url.searchParams.get('offset'));
        return source(frequencies.slice(offset, offset + 101), frequencies.length, offset);
      }),
    );
    const output = assertTwin(
      await runToolContract(searchAllelesTool, {
        geneSymbol: ' cyp2c19 ',
        name: ' *2 ',
        includePopulationFrequencies: true,
        clinicalFunctionalStatus: ' ',
      }),
    );
    expect(output.items).toEqual([{ ...allele, populationFrequencies: frequencies }]);
    expect(output.provenance).toMatchObject({
      rowVersions: [
        { path: '/items/0', requestIndex: 0, version: 2 },
        { path: '/items/0/allele_definition', requestIndex: 0, version: 8 },
      ],
    });
    expect(output).toMatchObject({
      truncated: false,
      shown: 1,
      cap: 25,
      effectiveQuery: { geneSymbol: 'CYP2C19', name: '*2', limit: 25, offset: 0 },
    });
    expect(requests).toHaveLength(3);
  });
  it.each([0, 10000])('initializes enrichment on an empty page at offset %i', async (offset) => {
    const fetch = vi.fn(async () =>
      offset === 0
        ? source([])
        : Response.json({ code: 'PGRST103' }, { status: 416, headers: { 'content-range': '*/3' } }),
    );
    vi.stubGlobal('fetch', fetch);
    const output = assertTwin(
      await runToolContract(searchAllelesTool, { geneSymbol: 'CYP2C19', name: '', offset }),
    );
    expect(output).toMatchObject({
      items: [],
      page: { offset, returned: 0, nextOffset: null, total: offset === 0 ? 0 : 3 },
      shown: 0,
      cap: 25,
      truncated: false,
    });
    expect(output.notices).toEqual([
      offset
        ? 'Offset 10000 is past the last row (total 3); retry with a smaller offset.'
        : 'No alleles matched. Call pgx_list_reference with topic genes to check gene coverage.',
    ]);
    expect(fetch).toHaveBeenCalledTimes(1);
  });
  it('respects the public cap with a valid continuation', async () => {
    const rows = Array.from({ length: 401 }, (_, index) => ({
      ...allele,
      id: index + 1,
      name: `*${index + 1}`,
    }));
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: string) =>
        new URL(input).pathname.endsWith('/allele') ? source(rows, 401) : source([]),
      ),
    );
    const output = assertTwin(
      await runToolContract(searchAllelesTool, { geneSymbol: 'CYP2C19', limit: 400 }),
    );
    expect(output).toMatchObject({
      cap: 400,
      shown: 400,
      truncated: true,
      page: { returned: 400, nextOffset: 400 },
      notices: [],
    });
    expect(output.items).toHaveLength(output.shown as number);
    expect(searchAllelesTool.input.safeParse({ geneSymbol: 'CYP2C19', offset: 400 }).success).toBe(
      true,
    );
  });

  /** Alleles `*0`…, each with `perAllele` frequency rows unless `without` selects its index. */
  function frequencyTables(
    count: number,
    { perAllele, without }: { perAllele: number; without: (index: number) => boolean },
  ) {
    const alleles = Array.from({ length: count }, (_, id) => ({
      id,
      definitionid: id,
      genesymbol: 'G',
      name: `*${id}`,
    }));
    const frequencies = alleles.flatMap(({ id, name }) =>
      without(id)
        ? []
        : Array.from({ length: perAllele }, (_, group) => ({
            genesymbol: 'G',
            name,
            population_group: `P${group}`,
            freq_avg: group / 10,
          })),
    );
    const names = (url: URL) =>
      JSON.parse(`[${url.searchParams.get('name')?.slice(4, -1)}]`) as string[];
    const answers = {
      allele: rowsOf(alleles),
      population_frequency_view: (async (url, init) => {
        const listed = new Set(names(url));
        return rowsOf(frequencies.filter(({ name }) => listed.has(name)))(url, init);
      }) satisfies Answer,
    };
    const items = alleles.map((row) => ({
      ...row,
      populationFrequencies: frequencies.filter(({ name }) => name === row.name),
    }));
    return { answers, frequencies, items, names };
  }
  it.each([
    { count: 100, lists: [100] },
    { count: 101, lists: [100, 1] },
    { count: 230, lists: [100, 100, 30] },
  ])(
    'joins frequencies to $count alleles in lists of at most 100 names',
    async ({ count, lists }) => {
      // The second list matches nothing, between a list of several pages and a short one.
      const tables = frequencyTables(count, {
        perAllele: 3,
        without: (index) => index >= 100 && index < 200,
      });
      const { requests } = alleleSource(tables.answers);
      const output = assertTwin(
        await runToolContract(searchAllelesTool, {
          geneSymbol: 'G',
          limit: count,
          includePopulationFrequencies: true,
        }),
      );
      expect(output.items).toEqual(tables.items);
      expect(output).toMatchObject({ shown: count, truncated: false, notices: [] });
      const first = requests.filter(
        ({ endpoint, url }) =>
          endpoint === 'population_frequency_view' && url.searchParams.get('offset') === '0',
      );
      expect(first.map(({ url }) => tables.names(url).length)).toEqual(lists);
      expect(new Set(first.map(({ url }) => url.searchParams.get('genesymbol')))).toEqual(
        new Set(['eq.G']),
      );
    },
  );
  it('bounds each list of frequencies on its own, so a gene can exceed 2,000 rows', async () => {
    // CPIC's largest gene: 347 alleles with 594, 600, 600 and 246 rows in the four lists.
    const tables = frequencyTables(347, {
      perAllele: 6,
      without: (index) => index === 0 || index > 340,
    });
    expect(tables.frequencies).toHaveLength(2040);
    const { requests } = alleleSource(tables.answers);
    const output = assertTwin(
      await runToolContract(searchAllelesTool, {
        geneSymbol: 'G',
        limit: 347,
        includeDefinitionVariants: true,
        includePopulationFrequencies: true,
      }),
    );
    expect(output.items).toEqual(tables.items);
    expect(output).toMatchObject({ definitionNotes: [], definitionChanges: [], notices: [] });
    expect(requests).toHaveLength(24);
  });
  it('fails rather than dropping frequency evidence beyond 2000 rows', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: string) => {
        const url = new URL(input);
        if (url.pathname.endsWith('/allele')) return source([allele]);
        const offset = Number(url.searchParams.get('offset'));
        return source(
          Array.from({ length: 101 }, (_, index) => ({
            genesymbol: 'CYP2C19',
            name: '*2',
            population_group: `g${offset + index}`,
          })),
          2001,
          offset,
        );
      }),
    );
    const result = await runToolContract(searchAllelesTool, {
      geneSymbol: 'CYP2C19',
      includePopulationFrequencies: true,
    });
    expect(result.isError).toBe(true);
    expect(result.structuredContent).toMatchObject({
      error: { data: { reason: 'query_too_broad', cap: 2000 } },
    });
    expect(JSON.stringify(result.content)).not.toContain('"items"');
  });
});

describe('gene-wide definition evidence', () => {
  const type = 'ALLELE_DEFINITION';
  const note = (ordinal: number, rest: object = {}) => ({
    type,
    entityid: 'DPYD',
    note: `  **note ${ordinal}**\r\nRead https://example.org/n_(${ordinal}).  `,
    ordinal,
    version: ordinal + 1,
    ...rest,
  });
  const change = (index: number, rest: object = {}) => ({
    date: '2024-01-11',
    type,
    entityid: 'DPYD',
    note: `change ${index}`,
    version: 3,
    deployedrelease: 'v1.37.0',
    ...rest,
  });
  const notes = [note(0), note(1, { version: null, future: { raw: [null, ''] } })];
  const changes = [
    ...Array.from({ length: 100 }, (_, index) => change(index)),
    change(100, { deployedrelease: null }),
    { date: '2019-01-18', type, entityid: 'DPYD', note: 'first', version: 4 },
  ];
  const decoys = [
    { ...note(0), entityid: 'RYR1' },
    { ...note(0), type: 'FREQUENCY' },
    { ...change(0), entityid: 'RYR1' },
    { ...change(0), type: 'FREQUENCY' },
  ];
  const row = { id: 1, genesymbol: 'DPYD', name: 'Reference', definitionid: 2, version: 9 };
  const frequency = { genesymbol: 'DPYD', name: 'Reference', population_group: 'A', freq_avg: 0.5 };
  const complete = {
    allele: rowsOf([row]),
    file_note: rowsOf([...notes, ...decoys]),
    change_log: rowsOf([...changes, ...decoys]),
    population_frequency_view: async () => source([frequency]),
  };
  const query = { geneSymbol: ' dpyd ', includeDefinitionVariants: true };
  const unavailable = {
    file_note: 'CPIC definition notes could not be retrieved during this call.',
    change_log: 'CPIC definition changes could not be retrieved during this call.',
  };
  const field = { file_note: 'definitionNotes', change_log: 'definitionChanges' } as const;

  it('returns every note and change of the exact gene with its own request and row version', async () => {
    const { requests } = alleleSource(complete);
    const output = assertTwin(await runToolContract(searchAllelesTool, query));
    expect(output.items).toEqual([row]);
    expect(output.definitionNotes).toEqual(notes);
    expect(output.definitionChanges).toEqual(changes);
    expect(output.notices).toEqual([]);
    expect(
      requests
        .slice(1)
        .map(({ endpoint, url: { searchParams } }) => [
          endpoint,
          ...['entityid', 'type', 'order', 'offset'].map((key) => searchParams.get(key)),
        ]),
    ).toEqual([
      ['file_note', 'eq.DPYD', 'eq.ALLELE_DEFINITION', 'ordinal.asc', '0'],
      ['change_log', 'eq.DPYD', 'eq.ALLELE_DEFINITION', 'date.desc,note.asc', '0'],
      ['change_log', 'eq.DPYD', 'eq.ALLELE_DEFINITION', 'date.desc,note.asc', '100'],
    ]);
    const provenance = output.provenance as { requestUrls: string[]; rowVersions: object[] };
    expect(provenance.requestUrls).toEqual(requests.map(({ url }) => url.href));
    expect(provenance.rowVersions).toHaveLength(1 + 1 + 102);
    expect(provenance.rowVersions).toEqual(
      expect.arrayContaining([
        { path: '/items/0', requestIndex: 0, version: 9 },
        { path: '/definitionNotes/0', requestIndex: 1, version: 1 },
        { path: '/definitionChanges/99', requestIndex: 2, version: 3 },
        { path: '/definitionChanges/101', requestIndex: 3, version: 4 },
      ]),
    );
  });
  it('returns empty arrays without a notice for a gene CPIC has not annotated', async () => {
    alleleSource({ ...complete, file_note: rowsOf(decoys), change_log: rowsOf(decoys) });
    const output = assertTwin(await runToolContract(searchAllelesTool, query));
    expect(output).toMatchObject({ definitionNotes: [], definitionChanges: [], notices: [] });
  });
  it.each([
    ['the flag is off', { includeDefinitionVariants: false }, 1],
    ['nothing matches', { name: 'absent' }, 0],
    ['the offset is past the end', { offset: 1 }, 0],
  ])('reads neither list when %s', async (_case, input, returned) => {
    const { requests } = alleleSource({
      ...complete,
      allele: async (url, init) =>
        url.searchParams.get('offset') === '1'
          ? Response.json(
              { code: 'PGRST103' },
              { status: 416, headers: { 'content-range': '*/1' } },
            )
          : complete.allele(url, init),
    });
    const output = assertTwin(await runToolContract(searchAllelesTool, { ...query, ...input }));
    expect(output.shown).toBe(returned);
    expect(output).not.toHaveProperty('definitionNotes');
    expect(output).not.toHaveProperty('definitionChanges');
    expect(JSON.stringify(output.notices)).not.toContain('CPIC definition');
    expect(requests.map(({ endpoint }) => endpoint)).toEqual(['allele']);
  });
  it('starts both reads and the frequency join together', async () => {
    vi.useFakeTimers();
    const started = Date.now();
    const { requests } = alleleSource({
      allele: delayed(100, complete.allele),
      file_note: delayed(100, complete.file_note),
      change_log: delayed(100, rowsOf([changes[0]!])),
      population_frequency_view: delayed(100, complete.population_frequency_view),
    });
    const pending = runToolContract(searchAllelesTool, {
      ...query,
      includePopulationFrequencies: true,
    }).then((result) => ({ result, elapsed: Date.now() - started }));
    await vi.runAllTimersAsync();
    const { result, elapsed } = await pending;
    expect(assertTwin(result)).toMatchObject({
      items: [{ ...row, populationFrequencies: [frequency] }],
      definitionNotes: notes,
      definitionChanges: [changes[0]],
    });
    expect(requests.map(({ endpoint, at }) => [endpoint, at - started])).toEqual([
      ['allele', 0],
      ['population_frequency_view', 100],
      ['file_note', 100],
      ['change_log', 100],
    ]);
    expect(elapsed).toBe(200);
  });
  it.each([
    ['file_note', 'HTTP 503', async () => Response.json({}, { status: 503 })],
    ['change_log', 'HTTP 503', async () => Response.json({}, { status: 503 })],
    ['file_note', 'HTTP 400', async () => Response.json({}, { status: 400 })],
    ['change_log', 'an incompatible row', async () => source([{ date: null }])],
    ['file_note', 'a stalled source', stall],
    ['change_log', 'a stalled source', stall],
  ] as const)('loses only the %s rows to %s', async (endpoint, _case, answer) => {
    vi.useFakeTimers();
    alleleSource({ ...complete, [endpoint]: answer });
    const pending = runToolContract(searchAllelesTool, {
      ...query,
      includePopulationFrequencies: true,
    });
    await vi.runAllTimersAsync();
    const output = assertTwin(await pending);
    const kept = endpoint === 'file_note' ? 'change_log' : 'file_note';
    expect(output.items).toEqual([{ ...row, populationFrequencies: [frequency] }]);
    expect(output).not.toHaveProperty(field[endpoint]);
    expect(output[field[kept]]).toEqual(kept === 'file_note' ? notes : changes);
    expect(output.notices).toEqual([unavailable[endpoint]]);
  });
  it.each([
    ['both reads hang after a prompt allele page', {}, complete.allele, 10_000],
    [
      'the deadline arrives during both reads',
      { name: 'DPYD*9' },
      // The prefixed name stalls twice and then misses, so its retry leaves under 10 s of the 45.
      delayed(9_900, async (url) => source(url.searchParams.get('name') === 'eq.*9' ? [row] : [])),
      45_000,
    ],
  ] as const)('returns the alleles when %s', async (_case, name, allele, expected) => {
    vi.useFakeTimers();
    const started = Date.now();
    let attempts = 0;
    alleleSource({
      ...complete,
      allele: (url, init) =>
        allele !== complete.allele && ++attempts < 3 ? stall(url, init) : allele(url, init),
      file_note: stall,
      change_log: stall,
    });
    const pending = runToolContract(searchAllelesTool, { ...query, ...name }).then((result) => ({
      result,
      elapsed: Date.now() - started,
    }));
    await vi.runAllTimersAsync();
    const { result, elapsed } = await pending;
    const output = assertTwin(result);
    expect(output.items).toEqual([row]);
    expect(output.notices).toEqual([unavailable.file_note, unavailable.change_log]);
    expect(elapsed).toBe(expected);
  });
  it.each(['request', 'retry wait'] as const)(
    'fails the call when the caller cancels during a %s',
    async (stage) => {
      vi.useFakeTimers();
      const controller = new AbortController();
      const reason = new Error('caller left');
      const { requests, running } = alleleSource({
        ...complete,
        file_note: (url, init) => {
          setTimeout(() => controller.abort(reason), 100);
          return stage === 'request'
            ? stall(url, init)
            : Promise.resolve(Response.json({}, { status: 503 }));
        },
      });
      const pending = Promise.resolve(
        searchAllelesTool.handler(
          searchAllelesTool.input.parse(query),
          createMockContext({ signal: controller.signal, errors: searchAllelesTool.errors }),
        ),
      ).catch((error: unknown) => error);
      await vi.runAllTimersAsync();
      const error = await pending;
      if (stage === 'retry wait') expect(error).toBe(reason);
      else expect(error).toMatchObject({ code: JsonRpcErrorCode.RequestCancelled });
      expect(requests.filter(({ endpoint }) => endpoint === 'file_note')).toHaveLength(1);
      expect(running.size).toBe(0);
    },
  );
  it('fails as soon as the frequency join does and leaves no request running', async () => {
    vi.useFakeTimers();
    const { requests, running } = alleleSource({
      ...complete,
      file_note: stall,
      population_frequency_view: async () => Response.json({}, { status: 400 }),
    });
    const started = Date.now();
    let ended: { elapsed: number; running: number; sent: number } | undefined;
    const pending = runToolContract(searchAllelesTool, {
      ...query,
      includePopulationFrequencies: true,
    }).then((result) => {
      ended = { elapsed: Date.now() - started, running: running.size, sent: requests.length };
      return result;
    });
    await vi.runAllTimersAsync();
    expect((await pending).structuredContent).toMatchObject({
      error: { data: { reason: 'upstream_query_rejected' } },
    });
    expect(ended).toMatchObject({ elapsed: 0, running: 0 });
    expect(requests).toHaveLength(ended!.sent);
  });
  it('fails as soon as any list of frequencies does, while the other lists still run', async () => {
    vi.useFakeTimers();
    const alleles = Array.from({ length: 230 }, (_, id) => ({ ...row, id, name: `*${id}` }));
    const { requests, running } = alleleSource({
      ...complete,
      allele: rowsOf(alleles),
      file_note: stall,
      population_frequency_view: (url, init) =>
        url.searchParams.get('name')?.includes('"*100"')
          ? Promise.resolve(Response.json({}, { status: 400 }))
          : stall(url, init),
    });
    const started = Date.now();
    let ended: { elapsed: number; running: number; sent: number } | undefined;
    const pending = runToolContract(searchAllelesTool, {
      ...query,
      limit: 230,
      includePopulationFrequencies: true,
    }).then((result) => {
      ended = { elapsed: Date.now() - started, running: running.size, sent: requests.length };
      return result;
    });
    await vi.runAllTimersAsync();
    expect((await pending).structuredContent).toMatchObject({
      error: { data: { reason: 'upstream_query_rejected' } },
    });
    expect(ended).toMatchObject({ elapsed: 0, running: 0 });
    expect(requests).toHaveLength(ended!.sent);
  });
  it('still fails with the allele page, before either read', async () => {
    const { requests } = alleleSource({
      ...complete,
      allele: async () => Response.json({}, { status: 400 }),
    });
    const result = await runToolContract(searchAllelesTool, query);
    expect(result.structuredContent).toMatchObject({
      error: { data: { reason: 'upstream_query_rejected' } },
    });
    expect(requests.map(({ endpoint }) => endpoint)).toEqual(['allele']);
  });
  it('describes both lists as gene-wide rather than about the returned alleles', () => {
    const { properties, required } = z.toJSONSchema(searchAllelesTool.output) as any;
    for (const name of ['definitionNotes', 'definitionChanges']) {
      expect(properties[name].description).toContain('for the whole gene');
      expect(properties[name].description).toContain('need not apply to any allele on this page');
      expect(required).not.toContain(name);
    }
  });
});

describe('selectors containing U+0000', () => {
  const bad = `PRIVATE${String.fromCharCode(0)}TEXT`;
  const gene = { geneSymbol: 'CYP2C19' };
  it.each([
    {
      tool: lookupDiplotypeTool,
      source: 'diplotype.genesymbol',
      input: { geneSymbol: bad, diplotype: '*1/*2' },
    },
    {
      tool: lookupDiplotypeTool,
      source: 'diplotype.diplotype',
      input: { ...gene, diplotype: bad },
    },
    { tool: searchAllelesTool, source: 'allele.genesymbol', input: { geneSymbol: bad } },
    { tool: searchAllelesTool, source: 'allele.name', input: { ...gene, name: bad } },
    { tool: searchAllelesTool, source: 'allele.dbsnpId', input: { ...gene, dbsnpId: bad } },
    { tool: searchAllelesTool, source: 'allele.name', input: { ...gene, nameContains: bad } },
    {
      tool: searchAllelesTool,
      source: 'allele.clinicalfunctionalstatus',
      input: { ...gene, clinicalFunctionalStatus: bad },
    },
  ])('$tool.name rejects $source before fetching', async ({ tool, source, input }) => {
    const fetch = vi.fn();
    vi.stubGlobal('fetch', fetch);
    const result = await runToolContract(tool as typeof searchAllelesTool, input);
    const entry = tool.errors?.find((error) => error.reason === 'invalid_selector');
    expect(result.structuredContent).toMatchObject({
      error: {
        code: JsonRpcErrorCode.ValidationError,
        message: `The ${source} selector contains U+0000. Remove it and retry.`,
        data: { reason: 'invalid_selector', recovery: { hint: entry?.recovery } },
      },
    });
    expect(JSON.stringify(result.content)).toContain(`The ${source} selector contains U+0000.`);
    expect(JSON.stringify(result.content)).toContain(entry?.recovery);
    expect(entry?.recovery).not.toContain('mode');
    expect(JSON.stringify(result)).not.toContain('PRIVATE');
    expect(fetch).not.toHaveBeenCalled();
  });
});

describe.each([
  { tool: lookupDiplotypeTool, input: { geneSymbol: 'CYP2C19', diplotype: '*1/*2' } },
  { tool: searchAllelesTool, input: { geneSymbol: 'CYP2C19', includePopulationFrequencies: true } },
])('$tool.name declared errors', ({ tool, input }) => {
  it.each([
    ['invalid_selector', 0],
    ['upstream_query_rejected', 400],
    ['upstream_rate_limited', 429],
    ['upstream_unavailable', 503],
    ['query_too_broad', 200],
  ] as const)('returns %s and exact recovery on both surfaces', async (reason, status) => {
    vi.useFakeTimers();
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => {
        if (status !== 200) return Response.json({ message: 'untrusted body' }, { status });
        const offset = Number(new URL(url).searchParams.get('offset'));
        const rows = Array.from({ length: 101 }, (_, index) =>
          tool.name === 'pgx_lookup_diplotype'
            ? { genesymbol: 'CYP2C19', diplotype: '*1/*2' }
            : {
                id: offset + index,
                genesymbol: 'CYP2C19',
                name: '*2',
                definitionid: 1,
                population_group: `g${offset + index}`,
              },
        );
        return source(rows, 2001, offset);
      }),
    );
    const pending = runToolContract(
      tool,
      reason === 'invalid_selector' ? { ...input, geneSymbol: ' ' } : input,
    );
    await vi.runAllTimersAsync();
    const result = await pending;
    const entry = tool.errors?.find((entry) => entry.reason === reason);
    expect(result.isError).toBe(true);
    expect(result.structuredContent).toMatchObject({
      error: { code: entry?.code, data: { reason, recovery: { hint: entry?.recovery } } },
    });
    expect(JSON.stringify(result.content)).toContain(entry?.recovery);
  });
  it('rejects schema-invalid fields before any network request', async () => {
    const fetch = vi.fn();
    vi.stubGlobal('fetch', fetch);
    const result = await runToolContract(tool, { ...input, geneSymbol: '' });
    expect(result.structuredContent).toMatchObject({
      error: { code: JsonRpcErrorCode.InvalidParams },
    });
    expect(fetch).not.toHaveBeenCalled();
  });
});
