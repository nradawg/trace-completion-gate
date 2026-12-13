import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { auditSpans, InvalidInputError, readSpans } from '../src/index.js';
import { runCli } from '../src/cli.js';

const MS = 1_000_000;

interface SpanInit {
  id: string;
  parent?: string;
  start: number;
  end?: number;
  trace?: string;
  attributes?: unknown;
}

/** Flat OTLP shaped span with times given in milliseconds for readability. */
function span(init: SpanInit): Record<string, unknown> {
  return {
    traceId: init.trace ?? 'tr-1',
    spanId: init.id,
    parentSpanId: init.parent ?? '',
    name: init.id,
    startTimeUnixNano: String(init.start * MS),
    ...(init.end === undefined ? {} : { endTimeUnixNano: String(init.end * MS) }),
    ...(init.attributes === undefined ? {} : { attributes: init.attributes }),
  };
}

function tokens(input: number, output: number): Record<string, number> {
  return { 'gen_ai.usage.input_tokens': input, 'gen_ai.usage.output_tokens': output };
}

function auditOne(spans: unknown, options?: Parameters<typeof auditSpans>[1]) {
  const audits = auditSpans(spans, options);
  expect(audits).toHaveLength(1);
  return audits[0]!;
}

const example = JSON.parse(
  readFileSync(new URL('../examples/otlp-agent-trace.json', import.meta.url), 'utf8'),
) as unknown;

describe('reading exported spans', () => {
  it('flattens an OTLP JSON export', () => {
    const spans = readSpans(example);
    expect(spans.map((s) => s.id)).toEqual([
      'eee19b7ec3c1b174',
      'a1c0000000000001',
      'a1c0000000000002',
      'a1c0000000000003',
    ]);
    expect(spans[0]!.parentId).toBeNull();
    expect(spans[1]!.parentId).toBe('eee19b7ec3c1b174');
  });

  it('converts nanosecond strings to milliseconds without losing the microseconds', () => {
    const [read] = readSpans({
      traceId: 't',
      spanId: 's',
      startTimeUnixNano: '1767225600123456789',
      endTimeUnixNano: '1767225600123999999',
    });
    expect(read!.startedAt).toBe(1767225600123.456);
    expect(read!.endedAt).toBe(1767225600123.999);
  });

  it('reads OTLP typed attribute values, including int values sent as strings', () => {
    const [read] = readSpans(
      span({
        id: 'a',
        start: 1,
        end: 2,
        attributes: [
          { key: 'n', value: { intValue: '42' } },
          { key: 'd', value: { doubleValue: 1.5 } },
          { key: 's', value: { stringValue: 'x' } },
          { key: 'b', value: { boolValue: true } },
          { key: 'list', value: { arrayValue: { values: [] } } },
        ],
      }),
    );
    expect(read!.attributes).toEqual({ n: 42, d: 1.5, s: 'x', b: true });
  });

  it('treats an all zero parent id as no parent', () => {
    const [read] = readSpans(span({ id: 'a', parent: '0000000000000000', start: 1, end: 2 }));
    expect(read!.parentId).toBeNull();
  });

  it('treats a zero or missing end time as unfinished', () => {
    const spans = readSpans([
      span({ id: 'a', start: 1 }),
      { ...span({ id: 'b', start: 1 }), endTimeUnixNano: '0' },
    ]);
    expect(spans.map((s) => s.endedAt)).toEqual([null, null]);
  });

  it('does not mistake an end a few nanoseconds after the epoch for an unset one', () => {
    const [read] = readSpans({ traceId: 't', spanId: 's', startTimeUnixNano: '5', endTimeUnixNano: '9' });
    expect(read!.endedAt).not.toBeNull();
  });

  it('accepts a zero start, which is where a relative timeline begins', () => {
    const [read] = readSpans({ traceId: 't', spanId: 's', startTimeUnixNano: 0, endTimeUnixNano: 2_000_000 });
    expect(read!.startedAt).toBe(0);
    expect(read!.endedAt).toBe(2);
  });

  it('accepts an array that mixes exports and bare spans', () => {
    expect(readSpans([example, span({ id: 'x', start: 1, end: 2 })])).toHaveLength(5);
  });

  it.each([
    ['a span with no spanId', { traceId: 't', startTimeUnixNano: '1' }, 'spanId'],
    ['a span with no traceId', { spanId: 's', startTimeUnixNano: '1' }, 'traceId'],
    ['a span with no start', { traceId: 't', spanId: 's' }, 'startTimeUnixNano'],
    ['a start that is not a number', { traceId: 't', spanId: 's', startTimeUnixNano: 'soon' }, 'startTimeUnixNano'],
    ['a negative end', { traceId: 't', spanId: 's', startTimeUnixNano: '1', endTimeUnixNano: -5 }, 'endTimeUnixNano'],
    ['a numeric parent', { traceId: 't', spanId: 's', parentSpanId: 7, startTimeUnixNano: '1' }, 'parentSpanId'],
    ['a string', 'spans.json', 'spans'],
    ['null', null, 'spans'],
  ])('rejects %s and names the field', (_label, input, field) => {
    try {
      readSpans(input);
      expect.unreachable('should have thrown');
    } catch (error) {
      expect(error).toBeInstanceOf(InvalidInputError);
      expect((error as InvalidInputError).field).toBe(field);
    }
  });
});

describe('auditing a whole trace', () => {
  it('reports a tidy trace as complete with nothing to say', () => {
    const audit = auditOne([
      span({ id: 'root', start: 0, end: 100 }),
      span({ id: 'llm', parent: 'root', start: 10, end: 60, attributes: tokens(900, 300) }),
    ]);
    expect(audit.complete).toBe(true);
    expect(audit.problems).toEqual([]);
    expect(audit.totalCost).toBe(1200);
    expect(audit.costBeforeRootEnd).toBe(1200);
    expect(audit.costAfterRootEnd).toBe(0);
    expect(audit.naiveSealedAt).toBe(100);
    expect(audit.missedByNaiveSeal).toEqual([]);
  });

  it('finds the post response evaluator the naive rule loses', () => {
    const audit = auditOne(example);
    expect(audit.complete).toBe(true);
    expect(audit.totalCost).toBe(2800);
    expect(audit.costBeforeRootEnd).toBe(1200);
    expect(audit.costAfterRootEnd).toBe(1600);
    expect(audit.postResponseSpanCount).toBe(1);
    expect(audit.naiveSealedAt).toBe(1767225600100);
    expect(audit.missedByNaiveSeal).toEqual(['a1c0000000000003']);
    expect(audit.costMissedByNaiveSeal).toBe(1600);
    expect(audit.detached).toEqual(['a1c0000000000003']);
  });

  it('does not count a span that outlives the root as missed, only as post response', () => {
    const audit = auditOne([
      span({ id: 'root', start: 0, end: 100 }),
      span({ id: 'tool', parent: 'root', start: 50, end: 400, attributes: tokens(10, 0) }),
    ]);
    expect(audit.naiveSealedAt).toBe(400);
    expect(audit.missedByNaiveSeal).toEqual([]);
    expect(audit.detached).toEqual([]);
    expect(audit.costAfterRootEnd).toBe(10);
  });

  it('lets a draining span hold the naive seal open for work that starts under it', () => {
    const audit = auditOne([
      span({ id: 'root', start: 0, end: 100 }),
      span({ id: 'tool', parent: 'root', start: 50, end: 400 }),
      span({ id: 'chained', parent: 'tool', start: 300, end: 600 }),
      span({ id: 'late', parent: 'root', start: 601, end: 700, attributes: tokens(5, 5) }),
    ]);
    expect(audit.naiveSealedAt).toBe(600);
    expect(audit.missedByNaiveSeal).toEqual(['late']);
    expect(audit.costMissedByNaiveSeal).toBe(10);
  });

  it('says the naive rule would never fire when a span under the root never finished', () => {
    const audit = auditOne([
      span({ id: 'root', start: 0, end: 100 }),
      span({ id: 'hung', parent: 'root', start: 50 }),
      span({ id: 'late', parent: 'root', start: 900, end: 950 }),
    ]);
    expect(audit.naiveSealedAt).toBeNull();
    expect(audit.missedByNaiveSeal).toEqual([]);
    expect(audit.complete).toBe(false);
    expect(audit.unfinished).toEqual(['hung']);
  });

  it('flags a span whose parent is missing from the batch', () => {
    const audit = auditOne([
      span({ id: 'root', start: 0, end: 100 }),
      span({ id: 'child', parent: 'never-exported', start: 10, end: 20, attributes: tokens(7, 0) }),
    ]);
    expect(audit.complete).toBe(false);
    expect(audit.orphans).toEqual(['child']);
    expect(audit.totalCost).toBe(7);
    expect(audit.problems.join('\n')).toContain('Parent missing from the batch for: child');
  });

  it('refuses to split costs around a response when there is no root', () => {
    const audit = auditOne([span({ id: 'child', parent: 'gone', start: 10, end: 20, attributes: tokens(7, 0) })]);
    expect(audit.complete).toBe(false);
    expect(audit.rootId).toBeNull();
    expect(audit.costBeforeRootEnd).toBeNull();
    expect(audit.costAfterRootEnd).toBeNull();
    expect(audit.naiveSealedAt).toBeNull();
    expect(audit.problems[0]).toContain('No root span');
  });

  it('is incomplete when the root itself never ended', () => {
    const audit = auditOne([span({ id: 'root', start: 0 })]);
    expect(audit.complete).toBe(false);
    expect(audit.rootEndedAt).toBeNull();
    expect(audit.problems[0]).toContain('Root span root has no end time');
  });

  it('keeps the earliest root and reports the others', () => {
    const audit = auditOne([
      span({ id: 'second', start: 500, end: 600 }),
      span({ id: 'first', start: 0, end: 100 }),
    ]);
    expect(audit.rootId).toBe('first');
    expect(audit.extraRoots).toEqual(['second']);
    expect(audit.complete).toBe(false);
  });

  it('counts a repeated span id once and says so', () => {
    const audit = auditOne([
      span({ id: 'root', start: 0, end: 100, attributes: tokens(1, 1) }),
      span({ id: 'root', start: 0, end: 100, attributes: tokens(1, 1) }),
    ]);
    expect(audit.spanCount).toBe(1);
    expect(audit.totalCost).toBe(2);
    expect(audit.duplicates).toEqual(['root']);
    expect(audit.complete).toBe(false);
  });

  it('gives an unfinished span no cost', () => {
    const audit = auditOne([
      span({ id: 'root', start: 0, end: 100 }),
      span({ id: 'open', parent: 'root', start: 10, attributes: tokens(999, 0) }),
    ]);
    expect(audit.totalCost).toBe(0);
  });

  it('reports clock skew without calling the trace incomplete', () => {
    const audit = auditOne([
      span({ id: 'root', start: 100, end: 200 }),
      span({ id: 'early', parent: 'root', start: 90, end: 150 }),
      span({ id: 'backwards', parent: 'root', start: 150, end: 140 }),
    ]);
    expect(audit.skewed).toEqual(['early', 'backwards']);
    expect(audit.complete).toBe(true);
  });

  it('treats a span that starts in the same tick the root ends as held open', () => {
    const audit = auditOne([
      span({ id: 'root', start: 0, end: 100 }),
      span({ id: 'same-tick', parent: 'root', start: 100, end: 150 }),
    ]);
    expect(audit.missedByNaiveSeal).toEqual([]);
    expect(audit.detached).toEqual([]);
    expect(audit.naiveSealedAt).toBe(150);
  });

  it('audits each trace in a mixed batch separately, in first seen order', () => {
    const audits = auditSpans([
      span({ trace: 'b', id: 'root', start: 0, end: 10 }),
      span({ trace: 'a', id: 'kid', parent: 'root', start: 1, end: 2 }),
      span({ trace: 'b', id: 'kid', parent: 'root', start: 1, end: 2 }),
    ]);
    expect(audits.map((a) => [a.traceId, a.complete])).toEqual([
      ['b', true],
      ['a', false],
    ]);
  });

  it('returns nothing for an empty batch', () => {
    expect(auditSpans([])).toEqual([]);
  });

  it('uses a caller supplied cost function', () => {
    const audit = auditOne(
      [span({ id: 'root', start: 0, end: 100, attributes: { usd: 0.25 } })],
      { cost: (s) => Number(s.attributes.usd ?? 0) },
    );
    expect(audit.totalCost).toBe(0.25);
  });

  it.each([Number.NaN, -1, Number.POSITIVE_INFINITY])('rejects a cost function that returns %s', (bad) => {
    expect(() => auditSpans([span({ id: 'root', start: 0, end: 1 })], { cost: () => bad })).toThrow(
      InvalidInputError,
    );
  });

  it('returns frozen results', () => {
    const audit = auditOne(example);
    expect(Object.isFrozen(audit)).toBe(true);
    expect(Object.isFrozen(audit.missedByNaiveSeal)).toBe(true);
  });
});

describe('command line', () => {
  function run(argv: string[], files: Record<string, string> = {}, stdin = '') {
    let out = '';
    let err = '';
    const code = runCli(argv, {
      readFile: (path) => {
        const text = files[path];
        if (text === undefined) {
          throw new Error(`ENOENT: no such file, open '${path}'`);
        }
        return text;
      },
      readStdin: () => stdin,
      stdout: (text) => (out += text),
      stderr: (text) => (err += text),
    });
    return { code, out, err };
  }

  const complete = JSON.stringify([span({ id: 'root', start: 0, end: 100, attributes: { usd: 2, tax: 1 } })]);
  const orphaned = JSON.stringify([span({ id: 'kid', parent: 'gone', start: 0, end: 100 })]);

  it('exits 0 and prints JSON for a complete trace', () => {
    const result = run(['audit', 'spans.json'], { 'spans.json': complete });
    expect(result.code).toBe(0);
    expect(JSON.parse(result.out)[0].complete).toBe(true);
    expect(result.err).toBe('');
  });

  it('exits 1 and explains on stderr for an incomplete trace', () => {
    const result = run(['audit', 'spans.json'], { 'spans.json': orphaned });
    expect(result.code).toBe(1);
    expect(JSON.parse(result.out)[0].orphans).toEqual(['kid']);
    expect(result.err).toContain('tr-1: No root span');
  });

  it('reads standard input when the file is a dash', () => {
    expect(run(['audit', '-'], {}, complete).code).toBe(0);
  });

  it('reads JSON lines, one export or span per line', () => {
    const lines = [
      JSON.stringify(span({ id: 'root', start: 0, end: 100 })),
      JSON.stringify({ resourceSpans: [{ scopeSpans: [{ spans: [span({ id: 'kid', parent: 'root', start: 1, end: 2 })] }] }] }),
      '',
    ].join('\n');
    const result = run(['audit', '-'], {}, lines);
    expect(result.code).toBe(0);
    expect(JSON.parse(result.out)[0].spanCount).toBe(2);
  });

  it('sums the attributes named by --cost-attribute', () => {
    const result = run(['audit', 'spans.json', '--cost-attribute', 'usd', '--cost-attribute', 'tax'], {
      'spans.json': complete,
    });
    expect(JSON.parse(result.out)[0].totalCost).toBe(3);
  });

  it('exits 1 on an empty export rather than passing on no data', () => {
    const result = run(['audit', '-'], {}, '[]');
    expect(result.code).toBe(1);
    expect(result.err).toContain('no spans found');
  });

  it.each([
    ['a missing file', ['audit', 'nope.json'], 'cannot read nope.json'],
    ['invalid JSON', ['audit', 'bad.json'], 'cannot read bad.json'],
    ['a malformed span', ['audit', 'malformed.json'], 'spanId'],
    ['no command', [], 'Usage:'],
    ['no file', ['audit'], 'Usage:'],
    ['an unknown flag', ['audit', 'x.json', '--nope'], 'Unexpected argument --nope'],
    ['a flag with no value', ['audit', 'x.json', '--cost-attribute'], 'needs an attribute key'],
  ])('exits 2 for %s', (_label, argv, message) => {
    const result = run(argv, { 'bad.json': '{not json', 'malformed.json': '[{"traceId":"t"}]', 'x.json': complete });
    expect(result.code).toBe(2);
    expect(result.err).toContain(message);
    expect(result.out).toBe('');
  });

  it('prints usage for --help', () => {
    const result = run(['--help']);
    expect(result.code).toBe(0);
    expect(result.out).toContain('Usage: trace-completion-gate audit');
  });
});
