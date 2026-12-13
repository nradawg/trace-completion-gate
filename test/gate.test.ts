import { describe, expect, it, vi } from 'vitest';
import {
  createTraceGate,
  InvalidInputError,
  ObligationError,
  SpanStructureError,
  TimestampError,
  TraceGate,
  TraceNotSealedError,
  TraceSealedError,
} from '../src/index.js';
import type { TraceReport } from '../src/index.js';

function newGate(traceId = 'tr-1'): TraceGate {
  return createTraceGate({ traceId });
}

/** Root open at 1000, still running. */
function withRoot(traceId = 'tr-1'): TraceGate {
  const gate = newGate(traceId);
  gate.startSpan({ id: 'root', name: 'request', startedAt: 1000 });
  return gate;
}

describe('basic lifecycle', () => {
  it('starts out open with no root', () => {
    const gate = newGate();
    expect(gate.status).toBe('open');
    expect(gate.sealed).toBe(false);
    expect(gate.snapshot().rootId).toBeNull();
  });

  it('explains that there is no root yet', () => {
    expect(newGate().whyNotSealed()).toContain('has no root span yet');
  });

  it('stays open while the root runs', () => {
    const gate = withRoot();
    expect(gate.status).toBe('open');
    expect(gate.whyNotSealed()).toContain('root span root is still open');
  });

  it('seals when a childless root ends', () => {
    const gate = withRoot();
    gate.endSpan('root', { endedAt: 2000, cost: 5 });
    expect(gate.status).toBe('sealed');
    const report = gate.report();
    expect(report.complete).toBe(true);
    expect(report.totalCost).toBe(5);
    expect(report.spanCount).toBe(1);
    expect(report.sealReason).toBe('quiescent');
  });

  it('waits for an open child before sealing', () => {
    const gate = withRoot();
    gate.startSpan({ id: 'tool', name: 'search', parentId: 'root', startedAt: 1100 });
    gate.endSpan('root', { endedAt: 2000, cost: 5 });
    expect(gate.status).toBe('draining');
    gate.endSpan('tool', { endedAt: 2500, cost: 2 });
    expect(gate.status).toBe('sealed');
    expect(gate.report().totalCost).toBe(7);
  });

  it('refuses to hand out totals before the trace seals', () => {
    const gate = withRoot();
    let thrown: unknown;
    try {
      gate.report();
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(TraceNotSealedError);
    expect((thrown as TraceNotSealedError).code).toBe('TRACE_NOT_SEALED');
    expect((thrown as Error).message).toContain('not final');
  });

  it('reports the same frozen object every time', () => {
    const gate = withRoot();
    gate.endSpan('root', { endedAt: 2000 });
    expect(gate.report()).toBe(gate.report());
    expect(Object.isFrozen(gate.report())).toBe(true);
    expect(Object.isFrozen(gate.report().spans)).toBe(true);
  });

  it('records attributes and defaults them to an empty frozen object', () => {
    const gate = newGate();
    gate.startSpan({
      id: 'root',
      name: 'request',
      startedAt: 0,
      attributes: { model: 'sonnet', streamed: true, retries: 2 },
    });
    gate.endSpan('root', { endedAt: 10 });
    const [span] = gate.report().spans;
    expect(span?.attributes).toEqual({ model: 'sonnet', streamed: true, retries: 2 });
    expect(Object.isFrozen(span?.attributes)).toBe(true);
  });
});

describe('the spawn window: work decided on before its span exists', () => {
  it('does not seal between the decision to spawn and the span appearing', () => {
    const gate = withRoot();
    gate.expect('root', { label: 'background eval' });
    gate.endSpan('root', { endedAt: 2000, cost: 10 });
    expect(gate.sealed).toBe(false);
    expect(gate.status).toBe('draining');
  });

  it('reproduces the naive rule failing on the same event stream', () => {
    const gate = createTraceGate({ traceId: 'tr-naive' });

    // The four line rule everyone writes first: seal when the root has ended and no
    // span is open. It is modelled here so the failure is visible next to the fix.
    let naiveOpen = 0;
    let naiveRootEnded = false;
    const naiveSealed = (): boolean => naiveRootEnded && naiveOpen === 0;

    gate.startSpan({ id: 'root', name: 'request', startedAt: 0 });
    naiveOpen += 1;

    // The parent decides to spawn an evaluator. There is no span for it yet.
    const handle = gate.expect('root', { label: 'post response eval' });

    gate.endSpan('root', { endedAt: 100, cost: 10 });
    naiveOpen -= 1;
    naiveRootEnded = true;

    expect(naiveSealed()).toBe(true);
    expect(gate.sealed).toBe(false);

    gate.startSpan({ id: 'eval', name: 'judge', fulfills: handle.token, startedAt: 140 });
    gate.endSpan('eval', { endedAt: 400, cost: 6 });

    const report = gate.report();
    expect(report.complete).toBe(true);
    expect(report.totalCost).toBe(16);
    expect(report.costAfterRootEnd).toBe(6);
    expect(report.spanCount).toBe(2);
  });

  it('seals once the announced work finishes', () => {
    const gate = withRoot();
    const handle = gate.expect('root', { label: 'eval' });
    gate.endSpan('root', { endedAt: 2000, cost: 10 });
    gate.startSpan({ id: 'eval', name: 'judge', fulfills: handle.token, startedAt: 2100 });
    expect(gate.sealed).toBe(false);
    gate.endSpan('eval', { endedAt: 2400, cost: 4 });
    expect(gate.sealed).toBe(true);
    expect(gate.report().totalCost).toBe(14);
  });

  it('rejects unannounced work that arrives after the seal', () => {
    const gate = withRoot();
    gate.endSpan('root', { endedAt: 2000, cost: 10 });
    let thrown: unknown;
    try {
      gate.startSpan({ id: 'eval', name: 'judge', parentId: 'root', startedAt: 2100 });
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(TraceSealedError);
    expect((thrown as TraceSealedError).sealedAt).toBe(2000);
    expect((thrown as Error).message).toContain('orphan root');
    expect((thrown as Error).message).toContain('expect(parentId');
  });

  it('rejects a second root, which is what a dropped background span becomes', () => {
    const gate = withRoot();
    gate.startSpan({ id: 'tool', name: 'search', parentId: 'root', startedAt: 1100 });
    let thrown: unknown;
    try {
      gate.startSpan({ id: 'eval', name: 'judge', startedAt: 1200 });
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(SpanStructureError);
    expect((thrown as SpanStructureError).code).toBe('MULTIPLE_ROOTS');
  });

  it('refuses a child whose parent already finished, even mid trace', () => {
    const gate = withRoot();
    gate.startSpan({ id: 'tool', name: 'search', parentId: 'root', startedAt: 1100 });
    gate.endSpan('tool', { endedAt: 1200, cost: 1 });
    let thrown: unknown;
    try {
      gate.startSpan({ id: 'late', name: 'retry', parentId: 'tool', startedAt: 1300 });
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(SpanStructureError);
    expect((thrown as SpanStructureError).code).toBe('PARENT_ALREADY_ENDED');
    expect((thrown as Error).message).toContain('before the parent finishes');
  });

  it('attaches announced work to a parent that has already finished', () => {
    const gate = withRoot();
    gate.startSpan({ id: 'tool', name: 'search', parentId: 'root', startedAt: 1100 });
    const handle = gate.expect('tool', { label: 'cache writeback' });
    gate.endSpan('tool', { endedAt: 1200, cost: 1 });
    gate.endSpan('root', { endedAt: 1300, cost: 2 });
    expect(gate.sealed).toBe(false);
    gate.startSpan({ id: 'wb', name: 'writeback', fulfills: handle.token, startedAt: 1400 });
    gate.endSpan('wb', { endedAt: 1500, cost: 3 });
    const report = gate.report();
    expect(gate.sealed).toBe(true);
    expect(report.spans.find((s) => s.id === 'wb')?.parentId).toBe('tool');
    expect(report.costAfterRootEnd).toBe(3);
  });

  it('supports obligations chained from background work', () => {
    const gate = withRoot();
    const first = gate.expect('root', { label: 'eval' });
    gate.endSpan('root', { endedAt: 2000, cost: 1 });
    gate.startSpan({ id: 'eval', name: 'judge', fulfills: first.token, startedAt: 2100 });
    const second = gate.expect('eval', { label: 'store verdict' });
    gate.endSpan('eval', { endedAt: 2200, cost: 2 });
    expect(gate.sealed).toBe(false);
    gate.startSpan({ id: 'store', name: 'persist', fulfills: second.token, startedAt: 2300 });
    gate.endSpan('store', { endedAt: 2400, cost: 4 });
    expect(gate.sealed).toBe(true);
    expect(gate.report().totalCost).toBe(7);
    expect(gate.report().postResponseSpanCount).toBe(2);
  });

  it('keeps a slow tool that returns after the response', () => {
    const gate = withRoot();
    gate.startSpan({ id: 'tool', name: 'search', parentId: 'root', startedAt: 1500 });
    gate.endSpan('root', { endedAt: 2000, cost: 1 });
    expect(gate.status).toBe('draining');
    gate.endSpan('tool', { endedAt: 9000, cost: 7 });
    const report = gate.report();
    expect(report.complete).toBe(true);
    expect(report.costAfterRootEnd).toBe(7);
    expect(report.spans.find((s) => s.id === 'tool')?.postResponse).toBe(true);
  });
});

describe('expect discipline', () => {
  it('returns a handle carrying the token, parent and label', () => {
    const gate = withRoot();
    const handle = gate.expect('root', { label: 'eval' });
    expect(handle.parentId).toBe('root');
    expect(handle.label).toBe('eval');
    expect(handle.expiresAt).toBeNull();
    expect(handle.token.length).toBeGreaterThan(0);
    expect(Object.isFrozen(handle)).toBe(true);
  });

  it('issues distinct tokens for repeated calls', () => {
    const gate = withRoot();
    const a = gate.expect('root', { label: 'eval a' });
    const b = gate.expect('root', { label: 'eval b' });
    expect(a.token).not.toBe(b.token);
    expect(gate.snapshot().obligations).toHaveLength(2);
  });

  it('refuses registration once the parent has ended', () => {
    const gate = withRoot();
    gate.startSpan({ id: 'tool', name: 'search', parentId: 'root', startedAt: 1100 });
    gate.endSpan('tool', { endedAt: 1200 });
    let thrown: unknown;
    try {
      gate.expect('tool', { label: 'too late' });
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(SpanStructureError);
    expect((thrown as SpanStructureError).code).toBe('PARENT_ALREADY_ENDED');
    expect((thrown as Error).message).toContain('while the parent is still open');
  });

  it('refuses registration against an unknown parent', () => {
    const gate = withRoot();
    expect(() => gate.expect('nope', { label: 'eval' })).toThrowError(SpanStructureError);
  });

  it('refuses an empty label', () => {
    const gate = withRoot();
    expect(() => gate.expect('root', { label: '' })).toThrowError(InvalidInputError);
  });

  it('refuses registration on a sealed trace', () => {
    const gate = withRoot();
    gate.endSpan('root', { endedAt: 2000 });
    expect(() => gate.expect('root', { label: 'eval' })).toThrowError(TraceSealedError);
  });

  it('refuses a non positive timeout', () => {
    const gate = withRoot();
    expect(() => gate.expect('root', { label: 'eval', timeoutMs: 0 })).toThrowError(
      InvalidInputError,
    );
    expect(() => gate.expect('root', { label: 'eval', timeoutMs: -5 })).toThrowError(
      InvalidInputError,
    );
    expect(() => gate.expect('root', { label: 'eval', timeoutMs: Number.NaN })).toThrowError(
      InvalidInputError,
    );
  });

  it('refuses a non positive default timeout at construction', () => {
    expect(() => createTraceGate({ traceId: 'x', defaultObligationTimeoutMs: 0 })).toThrowError(
      InvalidInputError,
    );
    expect(() =>
      createTraceGate({ traceId: 'x', defaultObligationTimeoutMs: Number.POSITIVE_INFINITY }),
    ).toThrowError(InvalidInputError);
  });

  it('refuses an empty traceId', () => {
    expect(() => createTraceGate({ traceId: '' })).toThrowError(InvalidInputError);
  });
});

describe('claiming obligations', () => {
  it('accepts a matching explicit parentId', () => {
    const gate = withRoot();
    const handle = gate.expect('root', { label: 'eval' });
    gate.endSpan('root', { endedAt: 2000 });
    gate.startSpan({
      id: 'eval',
      name: 'judge',
      parentId: 'root',
      fulfills: handle.token,
      startedAt: 2100,
    });
    gate.endSpan('eval', { endedAt: 2200, cost: 1 });
    expect(gate.report().spans.find((s) => s.id === 'eval')?.fulfills).toBe(handle.token);
  });

  it('refuses a parentId that disagrees with the obligation', () => {
    const gate = withRoot();
    gate.startSpan({ id: 'tool', name: 'search', parentId: 'root', startedAt: 1100 });
    const handle = gate.expect('tool', { label: 'writeback' });
    let thrown: unknown;
    try {
      gate.startSpan({
        id: 'wb',
        name: 'writeback',
        parentId: 'root',
        fulfills: handle.token,
        startedAt: 1200,
      });
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(ObligationError);
    expect((thrown as ObligationError).code).toBe('OBLIGATION_PARENT_MISMATCH');
    expect((thrown as Error).message).toContain('will not pick one');
  });

  it('refuses an unknown token', () => {
    const gate = withRoot();
    let thrown: unknown;
    try {
      gate.startSpan({ id: 'eval', name: 'judge', fulfills: 'tr-other#ob0', startedAt: 1100 });
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(ObligationError);
    expect((thrown as ObligationError).code).toBe('UNKNOWN_OBLIGATION');
  });

  it('refuses an empty token', () => {
    const gate = withRoot();
    expect(() =>
      gate.startSpan({ id: 'eval', name: 'judge', fulfills: '', startedAt: 1100 }),
    ).toThrowError(InvalidInputError);
  });

  it('refuses a second claim on the same token', () => {
    const gate = withRoot();
    const handle = gate.expect('root', { label: 'eval' });
    gate.startSpan({ id: 'eval-a', name: 'judge', fulfills: handle.token, startedAt: 1100 });
    let thrown: unknown;
    try {
      gate.startSpan({ id: 'eval-b', name: 'judge', fulfills: handle.token, startedAt: 1200 });
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(ObligationError);
    expect((thrown as ObligationError).code).toBe('OBLIGATION_ALREADY_SETTLED');
    expect((thrown as Error).message).toContain('inside the loop rather than outside it');
  });

  it('requires one obligation per spawned unit of work', () => {
    const gate = withRoot();
    const a = gate.expect('root', { label: 'eval 1' });
    const b = gate.expect('root', { label: 'eval 2' });
    gate.endSpan('root', { endedAt: 2000 });
    gate.startSpan({ id: 'e1', name: 'judge', fulfills: a.token, startedAt: 2100 });
    gate.endSpan('e1', { endedAt: 2200, cost: 1 });
    expect(gate.sealed).toBe(false);
    gate.startSpan({ id: 'e2', name: 'judge', fulfills: b.token, startedAt: 2300 });
    gate.endSpan('e2', { endedAt: 2400, cost: 1 });
    expect(gate.sealed).toBe(true);
  });

  it('refuses to claim an abandoned obligation', () => {
    const gate = withRoot();
    const handle = gate.expect('root', { label: 'eval' });
    gate.abandon(handle.token, 'sampling decided to skip this request');
    let thrown: unknown;
    try {
      gate.startSpan({ id: 'eval', name: 'judge', fulfills: handle.token, startedAt: 1100 });
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(ObligationError);
    expect((thrown as ObligationError).code).toBe('OBLIGATION_ALREADY_SETTLED');
  });
});

describe('abandoning obligations', () => {
  it('releases the gate and keeps the report complete', () => {
    const gate = withRoot();
    const handle = gate.expect('root', { label: 'eval' });
    gate.endSpan('root', { endedAt: 2000, cost: 3 });
    expect(gate.sealed).toBe(false);
    gate.abandon(handle.token, 'evaluator disabled for this tenant');
    expect(gate.sealed).toBe(true);
    const report = gate.report();
    expect(report.complete).toBe(true);
    expect(report.abandoned).toHaveLength(1);
    expect(report.abandoned[0]?.settledReason).toBe('evaluator disabled for this tenant');
  });

  it('requires a reason', () => {
    const gate = withRoot();
    const handle = gate.expect('root', { label: 'eval' });
    expect(() => gate.abandon(handle.token, '')).toThrowError(InvalidInputError);
  });

  it('refuses an unknown token', () => {
    const gate = withRoot();
    expect(() => gate.abandon('tr-1#ob9', 'nope')).toThrowError(ObligationError);
  });

  it('refuses to abandon twice', () => {
    const gate = withRoot();
    const handle = gate.expect('root', { label: 'eval' });
    gate.abandon(handle.token, 'first');
    expect(() => gate.abandon(handle.token, 'second')).toThrowError(ObligationError);
  });

  it('refuses to abandon an obligation a span already claimed', () => {
    const gate = withRoot();
    const handle = gate.expect('root', { label: 'eval' });
    gate.startSpan({ id: 'eval', name: 'judge', fulfills: handle.token, startedAt: 1100 });
    let thrown: unknown;
    try {
      gate.abandon(handle.token, 'changed my mind');
    } catch (error) {
      thrown = error;
    }
    expect((thrown as ObligationError).code).toBe('OBLIGATION_ALREADY_SETTLED');
  });

  it('refuses to abandon an obligation that already missed its deadline', () => {
    const gate = withRoot();
    const handle = gate.expect('root', { label: 'eval', timeoutMs: 100 });
    gate.startSpan({ id: 'tool', name: 'search', parentId: 'root', startedAt: 1010 });
    gate.advanceTo(5000);
    let thrown: unknown;
    try {
      gate.abandon(handle.token, 'pretend it never happened');
    } catch (error) {
      thrown = error;
    }
    expect((thrown as ObligationError).code).toBe('OBLIGATION_ALREADY_SETTLED');
    expect((thrown as Error).message).toContain('claimed to be complete when it was not');
  });

  it('refuses to abandon on a sealed trace', () => {
    const gate = withRoot();
    const handle = gate.expect('root', { label: 'eval' });
    gate.abandon(handle.token, 'skipped');
    gate.endSpan('root', { endedAt: 2000 });
    expect(() => gate.abandon(handle.token, 'again')).toThrowError(TraceSealedError);
  });
});

describe('deadlines', () => {
  it('does not expire before the deadline', () => {
    const gate = withRoot();
    gate.expect('root', { label: 'eval', timeoutMs: 5000 });
    gate.endSpan('root', { endedAt: 2000 });
    gate.advanceTo(5500);
    expect(gate.sealed).toBe(false);
  });

  it('seals after the deadline and admits the report is incomplete', () => {
    const gate = withRoot();
    gate.expect('root', { label: 'eval', timeoutMs: 5000 });
    gate.endSpan('root', { endedAt: 2000, cost: 3 });
    gate.advanceTo(6000);
    expect(gate.sealed).toBe(true);
    const report = gate.report();
    expect(report.complete).toBe(false);
    expect(report.unfulfilled).toHaveLength(1);
    expect(report.unfulfilled[0]?.label).toBe('eval');
    expect(report.unfulfilled[0]?.settledReason).toContain('deadline at 6000');
    expect(report.totalCost).toBe(3);
  });

  it('applies the gate default timeout', () => {
    const gate = createTraceGate({ traceId: 'tr-1', defaultObligationTimeoutMs: 1000 });
    gate.startSpan({ id: 'root', name: 'request', startedAt: 0 });
    const handle = gate.expect('root', { label: 'eval' });
    expect(handle.expiresAt).toBe(1000);
  });

  it('lets a per obligation timeout override the default', () => {
    const gate = createTraceGate({ traceId: 'tr-1', defaultObligationTimeoutMs: 1000 });
    gate.startSpan({ id: 'root', name: 'request', startedAt: 0 });
    expect(gate.expect('root', { label: 'slow', timeoutMs: 60_000 }).expiresAt).toBe(60_000);
  });

  it('measures the deadline from the clock at registration time', () => {
    const gate = withRoot();
    gate.startSpan({ id: 'tool', name: 'search', parentId: 'root', startedAt: 1800 });
    expect(gate.expect('root', { label: 'eval', timeoutMs: 200 }).expiresAt).toBe(2000);
  });

  it('accepts a claim that arrives late but before the seal', () => {
    const gate = withRoot();
    const handle = gate.expect('root', { label: 'eval', timeoutMs: 1000 });
    gate.startSpan({ id: 'tool', name: 'search', parentId: 'root', startedAt: 1100 });
    gate.endSpan('root', { endedAt: 1500, cost: 1 });
    gate.advanceTo(2500);
    expect(gate.sealed).toBe(false);
    gate.startSpan({ id: 'eval', name: 'judge', fulfills: handle.token, startedAt: 2600 });
    gate.endSpan('eval', { endedAt: 2700, cost: 3 });
    gate.endSpan('tool', { endedAt: 2800, cost: 2 });
    const report = gate.report();
    expect(report.complete).toBe(true);
    expect(report.obligations[0]?.lateFulfilment).toBe(true);
    expect(report.obligations[0]?.settledReason).toContain('after the deadline');
    expect(report.totalCost).toBe(6);
  });

  it('explains the deadline when a claim arrives after the seal', () => {
    const gate = withRoot();
    const handle = gate.expect('root', { label: 'eval', timeoutMs: 1000 });
    gate.endSpan('root', { endedAt: 1500 });
    gate.advanceTo(2500);
    expect(gate.sealed).toBe(true);
    let thrown: unknown;
    try {
      gate.startSpan({ id: 'eval', name: 'judge', fulfills: handle.token, startedAt: 2600 });
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(TraceSealedError);
    expect((thrown as Error).message).toContain('passed its deadline at 2000');
    expect((thrown as Error).message).toContain('Raise timeoutMs');
  });

  it('lets an ordinary span timestamp trigger the expiry', () => {
    const gate = withRoot();
    gate.expect('root', { label: 'eval', timeoutMs: 100 });
    gate.startSpan({ id: 'tool', name: 'search', parentId: 'root', startedAt: 1050 });
    gate.endSpan('tool', { endedAt: 9000, cost: 1 });
    gate.endSpan('root', { endedAt: 9100, cost: 1 });
    expect(gate.sealed).toBe(true);
    expect(gate.report().complete).toBe(false);
  });

  it('ignores advanceTo after the trace sealed', () => {
    const gate = withRoot();
    gate.endSpan('root', { endedAt: 2000 });
    gate.advanceTo(999_999);
    expect(gate.report().sealedAt).toBe(2000);
  });

  it('treats a backwards advanceTo as a no op', () => {
    const gate = withRoot();
    gate.startSpan({ id: 'tool', name: 'search', parentId: 'root', startedAt: 5000 });
    gate.advanceTo(10);
    expect(gate.snapshot().clock).toBe(5000);
  });

  it('rejects a non finite advanceTo', () => {
    const gate = withRoot();
    expect(() => gate.advanceTo(Number.NaN)).toThrowError(TimestampError);
  });
});

describe('abort', () => {
  it('seals with everything still open named in the report', () => {
    const gate = withRoot();
    gate.startSpan({ id: 'tool', name: 'search', parentId: 'root', startedAt: 1100 });
    gate.endSpan('root', { endedAt: 2000, cost: 4 });
    const report = gate.abort('process received SIGTERM');
    expect(report.complete).toBe(false);
    expect(report.sealReason).toBe('aborted');
    expect(report.abortReason).toBe('process received SIGTERM');
    expect(report.unfinished).toEqual(['tool']);
    expect(report.totalCost).toBe(4);
  });

  it('marks outstanding obligations unfulfilled', () => {
    const gate = withRoot();
    gate.expect('root', { label: 'eval' });
    gate.endSpan('root', { endedAt: 2000 });
    const report = gate.abort('shutting down');
    expect(report.unfulfilled).toHaveLength(1);
    expect(report.unfulfilled[0]?.settledReason).toContain('shutting down');
  });

  it('can seal a trace whose root never ended', () => {
    const gate = withRoot();
    const report = gate.abort('crash');
    expect(report.unfinished).toEqual(['root']);
    expect(report.rootEndedAt).toBe(1000);
    expect(report.spanCount).toBe(0);
  });

  it('refuses a second abort', () => {
    const gate = withRoot();
    gate.abort('first');
    expect(() => gate.abort('second')).toThrowError(TraceSealedError);
  });

  it('refuses to abort a trace that already sealed cleanly', () => {
    const gate = withRoot();
    gate.endSpan('root', { endedAt: 2000 });
    let thrown: unknown;
    try {
      gate.abort('too late');
    } catch (error) {
      thrown = error;
    }
    expect((thrown as Error).message).toContain('Check the sealed property first');
  });

  it('refuses to abort a trace with no root', () => {
    const gate = newGate();
    let thrown: unknown;
    try {
      gate.abort('nothing here');
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(SpanStructureError);
    expect((thrown as Error).message).toContain('no root span was ever started');
  });

  it('requires a reason', () => {
    const gate = withRoot();
    expect(() => gate.abort('')).toThrowError(InvalidInputError);
  });

  it('does not count an unfinished span towards the total', () => {
    const gate = withRoot();
    gate.startSpan({ id: 'tool', name: 'search', parentId: 'root', startedAt: 1100 });
    gate.endSpan('root', { endedAt: 2000, cost: 4 });
    const report = gate.abort('gave up');
    expect(report.spans.map((s) => s.id)).toEqual(['root']);
    expect(report.totalCost).toBe(4);
  });
});

describe('timestamps', () => {
  it('rejects an end before the start', () => {
    const gate = withRoot();
    let thrown: unknown;
    try {
      gate.endSpan('root', { endedAt: 900 });
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(TimestampError);
    expect((thrown as Error).message).toContain('finished before it began');
  });

  it('rejects a child that starts before its parent', () => {
    const gate = withRoot();
    let thrown: unknown;
    try {
      gate.startSpan({ id: 'tool', name: 'search', parentId: 'root', startedAt: 900 });
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(TimestampError);
    expect((thrown as Error).message).toContain('two different clocks');
  });

  it('rejects a NaN start', () => {
    const gate = newGate();
    expect(() =>
      gate.startSpan({ id: 'root', name: 'request', startedAt: Number.NaN }),
    ).toThrowError(TimestampError);
  });

  it('rejects an infinite end', () => {
    const gate = withRoot();
    expect(() =>
      gate.endSpan('root', { endedAt: Number.POSITIVE_INFINITY }),
    ).toThrowError(TimestampError);
  });

  it('rejects a NaN cost rather than poisoning the total', () => {
    const gate = withRoot();
    let thrown: unknown;
    try {
      gate.endSpan('root', { endedAt: 2000, cost: Number.NaN });
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(InvalidInputError);
    expect((thrown as Error).message).toContain('turns the trace total into NaN');
    expect(gate.sealed).toBe(false);
  });

  it('rejects an infinite cost', () => {
    const gate = withRoot();
    expect(() =>
      gate.endSpan('root', { endedAt: 2000, cost: Number.POSITIVE_INFINITY }),
    ).toThrowError(InvalidInputError);
  });

  it('keeps the clock as a high water mark across out of order ends', () => {
    const gate = withRoot();
    gate.startSpan({ id: 'a', name: 'a', parentId: 'root', startedAt: 1100 });
    gate.startSpan({ id: 'b', name: 'b', parentId: 'root', startedAt: 1200 });
    gate.endSpan('a', { endedAt: 8000 });
    gate.endSpan('b', { endedAt: 1300 });
    expect(gate.snapshot().clock).toBe(8000);
  });
});

describe('span structure', () => {
  it('rejects a duplicate span id', () => {
    const gate = withRoot();
    let thrown: unknown;
    try {
      gate.startSpan({ id: 'root', name: 'again', parentId: 'root', startedAt: 1100 });
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(SpanStructureError);
    expect((thrown as SpanStructureError).code).toBe('DUPLICATE_SPAN');
  });

  it('rejects a missing parent', () => {
    const gate = withRoot();
    let thrown: unknown;
    try {
      gate.startSpan({ id: 'x', name: 'x', parentId: 'ghost', startedAt: 1100 });
    } catch (error) {
      thrown = error;
    }
    expect((thrown as SpanStructureError).code).toBe('MISSING_PARENT');
    expect((thrown as Error).message).toContain('will not create a placeholder');
  });

  it('rejects a self parented span', () => {
    const gate = withRoot();
    let thrown: unknown;
    try {
      gate.startSpan({ id: 'loop', name: 'loop', parentId: 'loop', startedAt: 1100 });
    } catch (error) {
      thrown = error;
    }
    expect((thrown as SpanStructureError).code).toBe('SELF_PARENT');
  });

  it('rejects an empty span id', () => {
    const gate = newGate();
    expect(() => gate.startSpan({ id: '', name: 'request', startedAt: 0 })).toThrowError(
      InvalidInputError,
    );
  });

  it('rejects an empty span name', () => {
    const gate = newGate();
    expect(() => gate.startSpan({ id: 'root', name: '', startedAt: 0 })).toThrowError(
      InvalidInputError,
    );
  });

  it('rejects ending a span that was never started', () => {
    const gate = withRoot();
    let thrown: unknown;
    try {
      gate.endSpan('ghost', { endedAt: 1100 });
    } catch (error) {
      thrown = error;
    }
    expect((thrown as SpanStructureError).code).toBe('UNKNOWN_SPAN');
  });

  it('rejects ending a span twice', () => {
    const gate = withRoot();
    gate.startSpan({ id: 'tool', name: 'search', parentId: 'root', startedAt: 1100 });
    gate.endSpan('tool', { endedAt: 1200, cost: 2 });
    let thrown: unknown;
    try {
      gate.endSpan('tool', { endedAt: 1300, cost: 2 });
    } catch (error) {
      thrown = error;
    }
    expect((thrown as SpanStructureError).code).toBe('SPAN_ALREADY_ENDED');
    expect((thrown as Error).message).toContain('double count');
  });

  it('rejects an empty error string', () => {
    const gate = withRoot();
    expect(() => gate.endSpan('root', { endedAt: 2000, error: '' })).toThrowError(
      InvalidInputError,
    );
  });

  it('records an error message on the span', () => {
    const gate = withRoot();
    gate.endSpan('root', { endedAt: 2000, error: 'upstream timeout' });
    expect(gate.report().spans[0]?.error).toBe('upstream timeout');
  });

  it('rejects endSpan on a sealed trace', () => {
    const gate = withRoot();
    gate.startSpan({ id: 'tool', name: 'search', parentId: 'root', startedAt: 1100 });
    gate.endSpan('tool', { endedAt: 1200 });
    gate.endSpan('root', { endedAt: 2000 });
    expect(() => gate.endSpan('tool', { endedAt: 2100 })).toThrowError(TraceSealedError);
  });
});

describe('cost accounting', () => {
  it('splits the total at the response boundary', () => {
    const gate = withRoot();
    gate.startSpan({ id: 'a', name: 'model', parentId: 'root', startedAt: 1100 });
    gate.endSpan('a', { endedAt: 1500, cost: 12 });
    const handle = gate.expect('root', { label: 'eval' });
    gate.endSpan('root', { endedAt: 2000, cost: 1 });
    gate.startSpan({ id: 'e', name: 'judge', fulfills: handle.token, startedAt: 2100 });
    gate.endSpan('e', { endedAt: 2600, cost: 9 });
    const report = gate.report();
    expect(report.totalCost).toBe(22);
    expect(report.costBeforeRootEnd).toBe(13);
    expect(report.costAfterRootEnd).toBe(9);
    expect(report.costBeforeRootEnd + report.costAfterRootEnd).toBe(report.totalCost);
  });

  it('counts a span that ends exactly with the root as pre response', () => {
    const gate = withRoot();
    gate.startSpan({ id: 'a', name: 'model', parentId: 'root', startedAt: 1100 });
    gate.endSpan('a', { endedAt: 2000, cost: 4 });
    gate.endSpan('root', { endedAt: 2000, cost: 1 });
    const report = gate.report();
    expect(report.costAfterRootEnd).toBe(0);
    expect(report.postResponseSpanCount).toBe(0);
  });

  it('defaults an omitted cost to zero', () => {
    const gate = withRoot();
    gate.endSpan('root', { endedAt: 2000 });
    expect(gate.report().totalCost).toBe(0);
  });

  it('accepts a negative cost as a credit', () => {
    const gate = withRoot();
    gate.startSpan({ id: 'a', name: 'refund', parentId: 'root', startedAt: 1100 });
    gate.endSpan('a', { endedAt: 1200, cost: -2 });
    gate.endSpan('root', { endedAt: 2000, cost: 5 });
    expect(gate.report().totalCost).toBe(3);
  });

  it('orders spans by start time with registration order breaking ties', () => {
    const gate = withRoot();
    gate.startSpan({ id: 'b', name: 'b', parentId: 'root', startedAt: 1500 });
    gate.startSpan({ id: 'a', name: 'a', parentId: 'root', startedAt: 1200 });
    gate.startSpan({ id: 'c', name: 'c', parentId: 'root', startedAt: 1200 });
    gate.endSpan('a', { endedAt: 1600 });
    gate.endSpan('b', { endedAt: 1600 });
    gate.endSpan('c', { endedAt: 1600 });
    gate.endSpan('root', { endedAt: 2000 });
    expect(gate.report().spans.map((s) => s.id)).toEqual(['root', 'a', 'c', 'b']);
  });
});

describe('diagnostics', () => {
  it('names the outstanding obligation when asked why', () => {
    const gate = withRoot();
    gate.expect('root', { label: 'post response eval' });
    gate.endSpan('root', { endedAt: 2000 });
    const why = gate.whyNotSealed();
    expect(why).toContain('post response eval');
    expect(why).toContain('abandon');
  });

  it('names open spans when asked why', () => {
    const gate = withRoot();
    gate.startSpan({ id: 'tool', name: 'vector search', parentId: 'root', startedAt: 1100 });
    gate.endSpan('root', { endedAt: 2000 });
    expect(gate.whyNotSealed()).toContain('vector search (id tool)');
  });

  it('truncates long blocker lists', () => {
    const gate = withRoot();
    for (let i = 0; i < 7; i += 1) {
      gate.expect('root', { label: `eval ${i}` });
    }
    gate.endSpan('root', { endedAt: 2000 });
    expect(gate.whyNotSealed()).toContain('and 2 more');
  });

  it('returns null once the trace sealed', () => {
    const gate = withRoot();
    gate.endSpan('root', { endedAt: 2000 });
    expect(gate.whyNotSealed()).toBeNull();
  });

  it('exposes live state through snapshot', () => {
    const gate = withRoot();
    gate.startSpan({ id: 'tool', name: 'search', parentId: 'root', startedAt: 1100 });
    gate.endSpan('tool', { endedAt: 1200, cost: 3 });
    gate.expect('root', { label: 'eval' });
    const snapshot = gate.snapshot();
    expect(snapshot.status).toBe('open');
    expect(snapshot.openSpans.map((s) => s.id)).toEqual(['root']);
    expect(snapshot.obligations[0]?.state).toBe('outstanding');
    expect(snapshot.costSoFar).toBe(3);
    expect(Object.isFrozen(snapshot)).toBe(true);
  });

  it('keeps working after the trace sealed', () => {
    const gate = withRoot();
    gate.endSpan('root', { endedAt: 2000, cost: 2 });
    expect(gate.snapshot().status).toBe('sealed');
    expect(gate.snapshot().openSpans).toHaveLength(0);
  });

  it('includes the blocker text in the not sealed error', () => {
    const gate = withRoot();
    gate.expect('root', { label: 'trailing summariser' });
    gate.endSpan('root', { endedAt: 2000 });
    let thrown: unknown;
    try {
      gate.report();
    } catch (error) {
      thrown = error;
    }
    expect((thrown as TraceNotSealedError).blockers).toContain('trailing summariser');
  });
});

describe('seal callback', () => {
  it('fires once with the final report', () => {
    const seen: TraceReport[] = [];
    const gate = createTraceGate({
      traceId: 'tr-cb',
      onSeal: (report) => {
        seen.push(report);
      },
    });
    gate.startSpan({ id: 'root', name: 'request', startedAt: 0 });
    const handle = gate.expect('root', { label: 'eval' });
    gate.endSpan('root', { endedAt: 100, cost: 1 });
    expect(seen).toHaveLength(0);
    gate.startSpan({ id: 'eval', name: 'judge', fulfills: handle.token, startedAt: 150 });
    gate.endSpan('eval', { endedAt: 200, cost: 2 });
    expect(seen).toHaveLength(1);
    expect(seen[0]?.totalCost).toBe(3);
    expect(seen[0]).toBe(gate.report());
  });

  it('fires on abort as well', () => {
    const onSeal = vi.fn();
    const gate = createTraceGate({ traceId: 'tr-cb', onSeal });
    gate.startSpan({ id: 'root', name: 'request', startedAt: 0 });
    gate.abort('shutdown');
    expect(onSeal).toHaveBeenCalledTimes(1);
  });

  it('fires when a deadline is what releases the trace', () => {
    const onSeal = vi.fn();
    const gate = createTraceGate({ traceId: 'tr-cb', onSeal });
    gate.startSpan({ id: 'root', name: 'request', startedAt: 0 });
    gate.expect('root', { label: 'eval', timeoutMs: 50 });
    gate.endSpan('root', { endedAt: 10 });
    expect(onSeal).toHaveBeenCalledTimes(0);
    gate.advanceTo(60);
    expect(onSeal).toHaveBeenCalledTimes(1);
  });

  it('does not let a throwing handler break the endSpan that sealed the trace', () => {
    const boom = new Error('metrics backend is down');
    const gate = createTraceGate({
      traceId: 'tr-cb',
      onSeal: () => {
        throw boom;
      },
    });
    gate.startSpan({ id: 'root', name: 'request', startedAt: 0 });
    expect(() => gate.endSpan('root', { endedAt: 100, cost: 4 })).not.toThrow();
    expect(gate.status).toBe('sealed');
    expect(gate.report().totalCost).toBe(4);
    expect(gate.sealHandlerError).toBe(boom);
  });

  it('hands the handler failure and the report to onSealError', () => {
    const boom = new Error('metrics backend is down');
    const seen: Array<[unknown, TraceReport]> = [];
    const gate = createTraceGate({
      traceId: 'tr-cb',
      onSeal: () => {
        throw boom;
      },
      onSealError: (error, report) => {
        seen.push([error, report]);
      },
    });
    gate.startSpan({ id: 'root', name: 'request', startedAt: 0 });
    gate.endSpan('root', { endedAt: 100, cost: 4 });
    expect(seen).toHaveLength(1);
    expect(seen[0]?.[0]).toBe(boom);
    expect(seen[0]?.[1]).toBe(gate.report());
  });

  it('still returns the report from abort when the handler throws', () => {
    const gate = createTraceGate({
      traceId: 'tr-cb',
      onSeal: () => {
        throw new Error('boom');
      },
    });
    gate.startSpan({ id: 'root', name: 'request', startedAt: 0 });
    const report = gate.abort('shutdown');
    expect(report.sealReason).toBe('aborted');
    expect(gate.sealHandlerError).toBeInstanceOf(Error);
  });

  it('keeps the original failure when onSealError throws too', () => {
    const boom = new Error('first');
    const gate = createTraceGate({
      traceId: 'tr-cb',
      onSeal: () => {
        throw boom;
      },
      onSealError: () => {
        throw new Error('second');
      },
    });
    gate.startSpan({ id: 'root', name: 'request', startedAt: 0 });
    expect(() => gate.endSpan('root', { endedAt: 100 })).not.toThrow();
    expect(gate.sealHandlerError).toBe(boom);
  });

  it('records a handler that throws a non error value', () => {
    const gate = createTraceGate({
      traceId: 'tr-cb',
      onSeal: () => {
        throw 'plain string';
      },
    });
    gate.startSpan({ id: 'root', name: 'request', startedAt: 0 });
    gate.endSpan('root', { endedAt: 100 });
    expect(gate.sealHandlerError).toBe('plain string');
    expect(gate.sealHandlerFailed).toBe(true);
  });

  it('reports no handler failure when the handler ran cleanly or was never given', () => {
    const quiet = createTraceGate({ traceId: 'tr-cb', onSeal: () => undefined });
    quiet.startSpan({ id: 'root', name: 'request', startedAt: 0 });
    expect(quiet.sealHandlerFailed).toBe(false);
    quiet.endSpan('root', { endedAt: 100 });
    expect(quiet.sealHandlerFailed).toBe(false);
    expect(quiet.sealHandlerError).toBeUndefined();

    const none = newGate();
    none.startSpan({ id: 'root', name: 'request', startedAt: 0 });
    none.endSpan('root', { endedAt: 100 });
    expect(none.sealHandlerFailed).toBe(false);
  });

  it('rejects an onSealError that is not a function', () => {
    expect(() =>
      createTraceGate({ traceId: 'tr-cb', onSealError: 'log it' as unknown as () => void }),
    ).toThrow(InvalidInputError);
  });
});
