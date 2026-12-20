/**
 * @fileoverview CPIC query semantics at the real workflow HTTP seam.
 * @module tests/unit/cpic/query.test
 */
import { JsonRpcErrorCode, type McpError } from '@cyanheads/mcp-ts-core/errors';
import { createMockContext } from '@cyanheads/mcp-ts-core/testing';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { CpicService } from '@/services/cpic/cpic-service.js';
import { buildCpicUrl, type CpicQuery } from '@/services/cpic/query.js';
import type { CpicEndpoint } from '@/services/cpic/records.js';

afterEach(() => vi.unstubAllGlobals());
it.each([
  ['guideline', '*'],
  ['drug', '*'],
  ['allele', '*,allele_definition(*)'],
  ['recommendation', '*,guideline(*),drug(*)'],
] as const)('keeps the default %s selection independent of optional reads', (endpoint, select) => {
  const params = new URL(buildCpicUrl(endpoint)).searchParams;
  expect(params.get('select')).toBe(select);
  expect(params.has('publications.order')).toBe(false);
  expect(params.has('publications.supplements.order')).toBe(false);
});

it('quotes each alert alternative as one JSON containment operand', () => {
  const params = new URL(
    buildCpicUrl('test_alert', {
      filters: [{ column: 'drugid', operator: 'eq', value: 'RxNorm:2670' }],
      alertPhenotype: { gene: 'CYP2D6', phenotype: 'Poor, (A)', scores: ['0.0', '≥3.0'] },
    }),
  ).searchParams;
  expect(params.getAll('or')).toEqual([
    '(phenotype.cs."{\\"CYP2D6\\":\\"Poor, (A)\\"}",activityscore.cs."{\\"CYP2D6\\":\\"0.0\\"}",activityscore.cs."{\\"CYP2D6\\":\\"≥3.0\\"}")',
  ]);
  expect(params.get('drugid')).toBe('eq.RxNorm:2670');
});

it('selects only ATC candidate fields and skips unassigned records', () => {
  const params = new URL(
    buildCpicUrl('drug', {
      projection: 'atc',
      filters: [{ column: 'atcid', operator: 'isNotNull' }],
    }),
  ).searchParams;
  expect(params.get('select')).toBe('drugid,name,atcid');
  expect(params.get('atcid')).toBe('not.is.null');
});

it('orders embedded citations without changing the parent page order', () => {
  const params = new URL(buildCpicUrl('guideline', { projection: 'publications' })).searchParams;
  expect(params.get('select')).toBe(
    '*,publications:publication(id,title,year,month,journal,pmid,pmcid,doi,url,fulltextfile,version,supplements:publication_supplement(id,description,url,version))',
  );
  expect(params.get('publications.order')).toBe('year.desc.nullslast,id.asc');
  expect(params.get('publications.supplements.order')).toBe('id.asc');
  expect(params.get('order')).toBe('id.asc');
});

it('embeds variant and location rows in the filtered allele page', () => {
  const params = new URL(
    buildCpicUrl('allele', {
      projection: 'definitionVariants',
      filters: [{ column: 'name', operator: 'substring', value: '(*2A)' }],
    }),
  ).searchParams;
  expect(params.get('select')).toBe(
    '*,allele_definition(*,allele_location_value(*,sequence_location(*)))',
  );
  expect(params.get('name')).toBe('imatch.\\(\\*2A\\)');
});

it.each([
  [undefined, '*,allele_definition(*)'],
  ['definitionVariants', '*,allele_definition(*,allele_location_value(*,sequence_location(*)))'],
] as const)('filters by rsID independently of %s', (projection, select) => {
  const query: CpicQuery = { dbsnpId: 'rs4149056' };
  if (projection) query.projection = projection;
  const params = new URL(buildCpicUrl('allele', query)).searchParams;
  expect(params.get('select')).toBe(
    `${select},hit:allele_definition!inner(allele_location_value!inner(sequence_location!inner()))`,
  );
  expect(params.getAll('hit.allele_location_value.sequence_location.dbsnpid')).toEqual([
    'eq.rs4149056',
  ]);
});

it.each([
  { dbsnpId: 'rs4149056' },
  { projection: 'atc' },
  { projection: 'publications' },
  { projection: 'definitionVariants' },
  { alertPhenotype: { gene: 'CYP2D6', phenotype: 'Poor Metabolizer', scores: ['0.0'] } },
] as const)('refuses a relationship or alert filter on the wrong endpoint', (query) => {
  expect(() => buildCpicUrl('recommendation', query)).toThrow(
    expect.objectContaining({
      data: expect.objectContaining({ reason: 'invalid_selector', retryable: false }),
    }),
  );
});

describe('U+0000 in a filter operand', () => {
  const nul = String.fromCharCode(0);
  const bad = `PRIVATE_HEAD${nul}PRIVATE_TAIL`;
  it.each<[string, CpicEndpoint, CpicQuery]>([
    ['drug.drugid', 'drug', { filters: [{ column: 'drugid', operator: 'eq', value: bad }] }],
    ['allele.dbsnpId', 'allele', { dbsnpId: bad }],
    ['drug.name', 'drug', { filters: [{ column: 'name', operator: 'neq', value: bad }] }],
    ['drug.name', 'drug', { filters: [{ column: 'name', operator: 'iexact', value: bad }] }],
    [
      'pair_view.drugname',
      'pair_view',
      {
        filters: [
          { column: 'genesymbol', operator: 'eq', value: 'CYP2C19' },
          { column: 'drugname', operator: 'substring', value: nul },
        ],
      },
    ],
    ['drug.drugid', 'drug', { filters: [{ column: 'drugid', operator: 'in', value: ['a', bad] }] }],
    [
      'guideline.genes',
      'guideline',
      { filters: [{ column: 'genes', operator: 'contains', value: ['G', bad] }] },
    ],
    [
      'recommendation.lookupkey',
      'recommendation',
      { filters: [{ column: 'lookupkey', operator: 'contains', value: { G: bad } }] },
    ],
    [
      'recommendation.lookupkey',
      'recommendation',
      { filters: [{ column: 'lookupkey', operator: 'contains', value: { [bad]: 'Normal' } }] },
    ],
    [
      'test_alert.phenotype',
      'test_alert',
      { alertPhenotype: { gene: bad, phenotype: 'Poor', scores: [] } },
    ],
    [
      'test_alert.phenotype',
      'test_alert',
      { alertPhenotype: { gene: 'G', phenotype: bad, scores: [] } },
    ],
    [
      'test_alert.activityscore',
      'test_alert',
      { alertPhenotype: { gene: 'G', phenotype: 'Poor', scores: ['0', bad] } },
    ],
    [
      'rpc/recommendation_lookup.diplotypelookup',
      'rpc/recommendation_lookup',
      { diplotypeLookup: { [bad]: { '*1': 2 } } },
    ],
    [
      'rpc/recommendation_lookup.diplotypelookup',
      'rpc/recommendation_lookup',
      { diplotypeLookup: { G: { '*1': 1, [bad]: 1 } } },
    ],
  ])('names %s without the submitted text', (source, endpoint, query) => {
    let thrown: unknown;
    try {
      buildCpicUrl(endpoint, query);
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toMatchObject({
      code: JsonRpcErrorCode.ValidationError,
      message: `The ${source} selector contains U+0000. Remove it and retry.`,
      data: { reason: 'invalid_selector', retryable: false },
    });
    expect(JSON.stringify((thrown as McpError).data)).not.toContain('PRIVATE');
  });
  it.each([
    ['another control character', `a${String.fromCharCode(1)}b`],
    ['the character written out as text', `a${String.fromCharCode(92)}u0000b`],
    ['a percent escape written as text', 'a%00b'],
    ['the replacement character', `a${String.fromCharCode(0xfffd)}b`],
  ])('still sends %s literally', (_case, value) => {
    const url = buildCpicUrl('drug', { filters: [{ column: 'name', operator: 'eq', value }] });
    expect(new URL(url).searchParams.get('name')).toBe(`eq.${value}`);
  });
});

describe('CPIC scalar query semantics', () => {
  it.each([
    ['eq', 'clopidogrel', 'eq.clopidogrel'],
    ['neq', 'clopidogrel', 'neq.clopidogrel'],
    ['substring', 'c.*', 'imatch.c\\.\\*'],
    ['iexact', 'ClOpIdOgReL', 'imatch.^ClOpIdOgReL$'],
  ] as const)(
    'sends literal %s without PostgREST scalar quotes',
    async (operator, value, expected) => {
      vi.stubGlobal(
        'fetch',
        vi.fn(async (input: string) => {
          const filter = new URL(input).searchParams.get('name');
          return Response.json(
            filter === expected ? [{ drugid: 'RxNorm:32968', name: value }] : [],
          );
        }),
      );
      const result = await new CpicService().workflow(createMockContext(), (workflow) =>
        workflow.page('drug', { filters: [{ column: 'name', operator, value }] }),
      );
      expect(result.items).toEqual([{ drugid: 'RxNorm:32968', name: value }]);
    },
  );
  it('quotes separators within in-list elements', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: string) => {
        expect(new URL(input).searchParams.get('drugid')).toBe('in.("a,b","x\\"y","z\\\\q")');
        return Response.json([]);
      }),
    );
    await new CpicService().workflow(createMockContext(), (workflow) =>
      workflow.page('drug', {
        filters: [{ column: 'drugid', operator: 'in', value: ['a,b', 'x"y', 'z\\q'] }],
      }),
    );
  });
});
