import type {
  FinishedSpan,
  ObligationRecord,
  ObligationView,
  OpenSpanView,
  SealReason,
  SpanRecord,
  TraceReport,
} from './types.js';

/**
 * Turning live gate state into a report is kept separate from the gate itself for one
 * reason: the report has to be a frozen copy. The gate keeps mutable records so that
 * ending a span is a field write rather than a rebuild, and if the report handed those
 * same objects out, a late abort or a stray mutation would retroactively change totals
 * a consumer had already displayed.
 */

export function viewObligation(record: ObligationRecord): ObligationView {
  return Object.freeze({
    token: record.token,
    parentId: record.parentId,
    label: record.label,
    registeredAt: record.registeredAt,
    expiresAt: record.expiresAt,
    state: record.state,
    fulfilledBy: record.fulfilledBy,
    settledAt: record.settledAt,
    settledReason: record.settledReason,
    lateFulfilment: record.lateFulfilment,
  });
}

export function viewOpenSpan(record: SpanRecord): OpenSpanView {
  return Object.freeze({
    id: record.id,
    name: record.name,
    parentId: record.parentId,
    startedAt: record.startedAt,
  });
}

function viewFinishedSpan(record: SpanRecord, endedAt: number, rootEndedAt: number): FinishedSpan {
  return Object.freeze({
    id: record.id,
    name: record.name,
    parentId: record.parentId,
    startedAt: record.startedAt,
    endedAt,
    cost: record.cost,
    error: record.error,
    fulfills: record.fulfills,
    // Strictly greater than, so a span that ended in the same tick as the root counts
    // as pre response. The interesting quantity is work the user's number could not
    // possibly have included, and a simultaneous end could have been included.
    postResponse: endedAt > rootEndedAt,
    attributes: record.attributes,
  });
}

export interface BuildReportInput {
  readonly traceId: string;
  readonly rootId: string;
  readonly rootStartedAt: number;
  readonly rootEndedAt: number;
  readonly sealedAt: number;
  readonly sealReason: SealReason;
  readonly abortReason: string | null;
  readonly spans: readonly SpanRecord[];
  readonly obligations: readonly ObligationRecord[];
}

export function buildReport(input: BuildReportInput): TraceReport {
  const ordered = [...input.spans].sort((a, b) =>
    a.startedAt === b.startedAt ? a.seq - b.seq : a.startedAt - b.startedAt,
  );

  const finished: FinishedSpan[] = [];
  const unfinished: string[] = [];
  let totalCost = 0;
  let costAfterRootEnd = 0;
  let postResponseSpanCount = 0;

  for (const record of ordered) {
    if (record.endedAt === null) {
      // Only reachable through abort. An open span has no end time and therefore no
      // trustworthy cost, so it contributes nothing to the totals and instead shows up
      // by name in `unfinished` where a consumer cannot miss it.
      unfinished.push(record.id);
      continue;
    }
    const span = viewFinishedSpan(record, record.endedAt, input.rootEndedAt);
    finished.push(span);
    totalCost += span.cost;
    if (span.postResponse) {
      costAfterRootEnd += span.cost;
      postResponseSpanCount += 1;
    }
  }

  const obligations = [...input.obligations]
    .sort((a, b) => a.seq - b.seq)
    .map(viewObligation);
  const unfulfilled = obligations.filter((o) => o.state === 'unfulfilled');
  const abandoned = obligations.filter((o) => o.state === 'abandoned');

  // An abandoned obligation does not make a trace incomplete. The caller stated, with a
  // reason, that the work will never happen, so there is nothing missing from the total.
  // An unfulfilled one is the opposite: work was promised and the gate never saw it.
  const complete = unfinished.length === 0 && unfulfilled.length === 0;

  return Object.freeze({
    traceId: input.traceId,
    complete,
    sealedAt: input.sealedAt,
    sealReason: input.sealReason,
    abortReason: input.abortReason,
    rootId: input.rootId,
    rootStartedAt: input.rootStartedAt,
    rootEndedAt: input.rootEndedAt,
    spanCount: finished.length,
    totalCost,
    costBeforeRootEnd: totalCost - costAfterRootEnd,
    costAfterRootEnd,
    postResponseSpanCount,
    spans: Object.freeze(finished),
    unfinished: Object.freeze(unfinished),
    obligations: Object.freeze(obligations),
    unfulfilled: Object.freeze(unfulfilled),
    abandoned: Object.freeze(abandoned),
  });
}

const MAX_NAMED = 5;

function nameList(items: readonly string[]): string {
  if (items.length <= MAX_NAMED) return items.join(', ');
  const shown = items.slice(0, MAX_NAMED).join(', ');
  return `${shown} and ${items.length - MAX_NAMED} more`;
}

export interface BlockerInput {
  readonly traceId: string;
  readonly rootId: string | null;
  readonly rootEnded: boolean;
  readonly openSpans: readonly SpanRecord[];
  readonly outstanding: readonly ObligationRecord[];
}

/**
 * The single most common production complaint about any completion rule is "this trace
 * never finalized and I have no idea why". Answering that in prose, from live state, is
 * cheap here and impossible after the fact, so the gate always knows how to say it.
 */
export function describeBlockers(input: BlockerInput): string | null {
  const reasons: string[] = [];

  if (input.rootId === null) {
    reasons.push(
      `Trace ${input.traceId} has no root span yet, so there is nothing to complete. Call startSpan with no parentId and no fulfills to register the root.`,
    );
    return reasons.join(' ');
  }

  if (!input.rootEnded) {
    reasons.push(
      `The root span ${input.rootId} is still open, so the trace is still producing its response.`,
    );
  }

  const openBelowRoot = input.openSpans.filter((s) => s.id !== input.rootId);
  if (openBelowRoot.length > 0) {
    const names = nameList(openBelowRoot.map((s) => `${s.name} (id ${s.id})`));
    reasons.push(
      `${openBelowRoot.length} span(s) have started and not ended: ${names}. Call endSpan for each one, or call abort if the work is genuinely lost.`,
    );
  }

  if (input.outstanding.length > 0) {
    const names = nameList(
      input.outstanding.map((o) => `"${o.label}" (token ${o.token}, parent ${o.parentId})`),
    );
    reasons.push(
      `${input.outstanding.length} obligation(s) are still outstanding: ${names}. Each one must be claimed by a span that passes it as fulfills, or released with abandon and a reason.`,
    );
  }

  if (reasons.length === 0) return null;
  return reasons.join(' ');
}
