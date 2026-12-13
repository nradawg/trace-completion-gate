import {
  InvalidInputError,
  ObligationError,
  SpanStructureError,
  TimestampError,
  TraceNotSealedError,
  TraceSealedError,
} from './errors.js';
import { buildReport, describeBlockers, viewObligation, viewOpenSpan } from './report.js';
import type {
  EndSpanInput,
  ExpectInput,
  GateOptions,
  ObligationHandle,
  ObligationRecord,
  SealReason,
  SpanRecord,
  StartSpanInput,
  TraceReport,
  TraceSnapshot,
  TraceStatus,
} from './types.js';

const NO_ATTRIBUTES: Readonly<Record<string, string | number | boolean>> = Object.freeze({});

function describe(value: unknown): string {
  if (typeof value === 'string') return `the string ${JSON.stringify(value)}`;
  if (typeof value === 'number') return `the number ${String(value)}`;
  if (value === null) return 'null';
  if (value === undefined) return 'undefined';
  return `a value of type ${typeof value}`;
}

/**
 * The gate that decides when a trace is finished.
 *
 * The rule it does not use is "seal when the root has ended and no span is open". That
 * rule is wrong in a way that is hard to see, because it is right almost all of the
 * time. It only breaks in the window between a parent deciding to do background work
 * and the span for that work existing, and in that window the trace looks quiescent.
 * The seal fires, the background span shows up a moment later as a separate root, and
 * the total the user is shown is short by exactly the cost of everything that ran after
 * the response. The number stays plausible, stays stable, and is never zero, so nobody
 * notices.
 *
 * The fix is that intent is registered, not inferred. A parent that is about to spawn
 * background work calls `expect` while it is still open, before it crosses the async
 * boundary, and the returned token is what closes the window. There is no timer, no
 * grace period, and no heuristic about how long to wait.
 */
export class TraceGate {
  readonly traceId: string;

  private readonly spans = new Map<string, SpanRecord>();
  private readonly obligations = new Map<string, ObligationRecord>();
  private readonly defaultTimeoutMs: number | null;
  private readonly onSeal: ((report: TraceReport) => void) | null;
  private readonly onSealError: ((error: unknown, report: TraceReport) => void) | null;

  private rootId: string | null = null;
  private rootEndedAt: number | null = null;
  /**
   * A high water mark over every timestamp the caller has shown the gate, not a real
   * clock. Deadlines are evaluated against it. Keeping it monotonic means a span whose
   * end time arrives out of order can never rewind time and un-expire an obligation.
   */
  private clock: number | null = null;
  private spanSeq = 0;
  private obligationSeq = 0;
  private sealedReport: TraceReport | null = null;
  private handlerFailed = false;
  private handlerError: unknown = undefined;

  constructor(options: GateOptions) {
    if (typeof options.traceId !== 'string' || options.traceId.length === 0) {
      throw new InvalidInputError(
        String(options.traceId),
        'traceId',
        `A TraceGate needs a non empty traceId but received ${describe(options.traceId)}. The id appears in every error this gate throws and in the sealed report, and without it a failure cannot be traced back to a request. Pass the same id you use for the root span's trace.`,
      );
    }
    this.traceId = options.traceId;

    const timeout = options.defaultObligationTimeoutMs;
    if (timeout !== undefined) {
      if (!Number.isFinite(timeout) || timeout <= 0) {
        throw new InvalidInputError(
          options.traceId,
          'defaultObligationTimeoutMs',
          `defaultObligationTimeoutMs must be a finite number greater than zero but received ${describe(timeout)}. A non positive or non finite deadline would expire every obligation the moment it was registered, which turns the gate back into the early sealing behaviour it exists to prevent. Omit the option to let obligations wait indefinitely.`,
        );
      }
    }
    this.defaultTimeoutMs = timeout ?? null;
    this.onSeal = options.onSeal ?? null;
    if (options.onSealError !== undefined && typeof options.onSealError !== 'function') {
      throw new InvalidInputError(
        this.traceId,
        'onSealError',
        `onSealError must be a function but received ${describe(options.onSealError)}. It is the only place a failing onSeal handler is reported as it happens, so a value that cannot be called would turn that failure back into a silent one. Pass a function or omit the option.`,
      );
    }
    this.onSealError = options.onSealError ?? null;
  }

  get status(): TraceStatus {
    if (this.sealedReport !== null) return 'sealed';
    if (this.rootEndedAt !== null) return 'draining';
    return 'open';
  }

  get sealed(): boolean {
    return this.sealedReport !== null;
  }

  /**
   * True when the trace sealed and the `onSeal` handler threw. The seal itself stands
   * and `report()` works; what did not happen is whatever the handler was for.
   */
  get sealHandlerFailed(): boolean {
    return this.handlerFailed;
  }

  /**
   * Whatever the `onSeal` handler threw, exactly as thrown. Undefined when it did not
   * throw, so read `sealHandlerFailed` to tell that apart from a handler that threw
   * `undefined`.
   */
  get sealHandlerError(): unknown {
    return this.handlerError;
  }

  /**
   * Register a span. Omit `parentId` and `fulfills` for the root. Every other span must
   * either name an existing parent or claim an obligation, because a span whose parent
   * is unknown is exactly the orphan this module refuses to produce.
   */
  startSpan(input: StartSpanInput): void {
    this.refuseIfSealed(input.id, typeof input.fulfills === 'string' ? input.fulfills : null);

    const id = this.requireNonEmptyString(
      'id',
      input.id,
      'Span ids are the only handle endSpan has, so an empty or missing id makes the span impossible to close and the trace impossible to seal.',
    );
    const name = this.requireNonEmptyString(
      'name',
      input.name,
      'The name is what appears when the gate explains why a trace will not seal, and an unnamed span makes that explanation useless.',
    );
    const startedAt = this.requireTimestamp('startedAt', input.startedAt);

    if (this.spans.has(id)) {
      throw new SpanStructureError(
        'DUPLICATE_SPAN',
        this.traceId,
        id,
        `Span id ${JSON.stringify(id)} was already registered on trace ${this.traceId}. Merging the two would silently combine the cost of two different pieces of work into one line, and treating the second as a restart would lose the first. Give the retry or the second attempt its own id and record the relationship with attributes.`,
      );
    }

    const resolved = this.resolveParent(id, input);

    if (resolved.parentId !== null) {
      const parent = this.spans.get(resolved.parentId);
      if (parent !== undefined && startedAt < parent.startedAt) {
        throw new TimestampError(
          this.traceId,
          'startedAt',
          startedAt,
          `Span ${JSON.stringify(id)} starts at ${startedAt} but its parent ${resolved.parentId} starts at ${parent.startedAt}, so the child began before the parent existed. That ordering is not possible within one process, and the usual cause is two different clocks being mixed in one trace. Stamp every span in this trace from the same clock source.`,
        );
      }
    }

    // Advance time before settling the obligation so that a span arriving after its own
    // deadline is recorded as a late fulfilment rather than an ordinary one.
    this.advanceClock(startedAt);
    this.expireDueObligations();

    if (resolved.obligation !== null) {
      const obligation = resolved.obligation;
      obligation.lateFulfilment = obligation.state === 'unfulfilled';
      obligation.state = 'fulfilled';
      obligation.fulfilledBy = id;
      obligation.settledAt = startedAt;
      obligation.settledReason = obligation.lateFulfilment
        ? `claimed by span ${id} after the deadline at ${String(obligation.expiresAt)}`
        : `claimed by span ${id}`;
    }

    this.spans.set(id, {
      id,
      name,
      parentId: resolved.parentId,
      startedAt,
      endedAt: null,
      cost: 0,
      error: null,
      fulfills: resolved.obligation === null ? null : resolved.obligation.token,
      attributes:
        input.attributes === undefined ? NO_ATTRIBUTES : Object.freeze({ ...input.attributes }),
      seq: this.spanSeq++,
    });

    if (resolved.parentId === null) {
      this.rootId = id;
    }
  }

  /**
   * Close a span and record what it cost. Ending the root does not seal the trace on its
   * own, which is the entire point: the root ending is the moment the user sees an
   * answer, not the moment the work stops.
   */
  endSpan(id: string, input: EndSpanInput): void {
    this.refuseIfSealed(id, null);

    const spanId = this.requireNonEmptyString(
      'id',
      id,
      'endSpan needs the same id that was passed to startSpan.',
    );
    const record = this.spans.get(spanId);
    if (record === undefined) {
      throw new SpanStructureError(
        'UNKNOWN_SPAN',
        this.traceId,
        spanId,
        `endSpan was called for ${JSON.stringify(spanId)} but no span with that id was ever started on trace ${this.traceId}. Closing a span the gate never saw would let the gate believe work finished that it has no record of starting. Call startSpan first, or check that the id has not been rewritten between the two calls.`,
      );
    }
    if (record.endedAt !== null) {
      throw new SpanStructureError(
        'SPAN_ALREADY_ENDED',
        this.traceId,
        spanId,
        `Span ${JSON.stringify(spanId)} already ended at ${record.endedAt} and cannot end again at ${String(input.endedAt)}. A second end would either double count its cost or move its end time after the totals were computed from the first one. If this is a retry, start a new span with its own id.`,
      );
    }

    const endedAt = this.requireTimestamp('endedAt', input.endedAt);
    if (endedAt < record.startedAt) {
      throw new TimestampError(
        this.traceId,
        'endedAt',
        endedAt,
        `Span ${JSON.stringify(spanId)} ends at ${endedAt} but started at ${record.startedAt}, so it finished before it began. The gate uses these two numbers to decide whether the span landed after the response went out, and a negative duration makes that decision meaningless. Stamp both ends from the same clock.`,
      );
    }

    const cost = this.requireCost(input.cost);
    if (input.error !== undefined) {
      record.error = this.requireNonEmptyString(
        'error',
        input.error,
        'An empty error string is indistinguishable from no error at all. Omit the field for a successful span.',
      );
    }

    record.endedAt = endedAt;
    record.cost = cost;

    if (record.id === this.rootId) {
      this.rootEndedAt = endedAt;
    }

    this.advanceClock(endedAt);
    this.expireDueObligations();
    this.maybeSeal();
  }

  /**
   * Announce work that has been decided on but has not started yet.
   *
   * This must be called while the parent span is still open, and the gate enforces that.
   * The rule sounds arbitrary until you look at what it rules out: once a span has ended,
   * any obligation it registers was registered after the fact, and there was a moment in
   * between where the gate could legitimately have sealed. Requiring the parent to be
   * open is the same as requiring registration to happen before the async boundary, and
   * it is checkable, which "call this before you await" is not.
   */
  expect(parentId: string, input: ExpectInput): ObligationHandle {
    this.refuseIfSealed(null, null);

    const parentSpanId = this.requireNonEmptyString(
      'parentId',
      parentId,
      'An obligation has to hang off a specific span so that the work can be attributed when it arrives.',
    );
    const label = this.requireNonEmptyString(
      'label',
      input.label,
      'The label is what the gate prints when it explains why the trace has not sealed, and an unlabelled obligation that hangs is untraceable.',
    );

    const parent = this.spans.get(parentSpanId);
    if (parent === undefined) {
      throw new SpanStructureError(
        'UNKNOWN_SPAN',
        this.traceId,
        parentSpanId,
        `expect was called for parent ${JSON.stringify(parentSpanId)} but no span with that id exists on trace ${this.traceId}. The obligation would have nothing to attach to and the eventual child would have no parent. Start the parent span before announcing work underneath it.`,
      );
    }
    if (parent.endedAt !== null) {
      throw new SpanStructureError(
        'PARENT_ALREADY_ENDED',
        this.traceId,
        parentSpanId,
        `expect was called for parent ${JSON.stringify(parentSpanId)} ("${parent.name}") but that span already ended at ${parent.endedAt}. Between the parent ending and this call the trace had nothing outstanding, so it could already have sealed and this obligation would have been registered against a finished trace. Announce background work while the parent is still open, immediately before the code schedules it, and pass the returned token through to the span that eventually runs.`,
      );
    }

    let expiresAt: number | null = null;
    const timeoutMs = input.timeoutMs ?? this.defaultTimeoutMs;
    if (timeoutMs !== null && timeoutMs !== undefined) {
      if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
        throw new InvalidInputError(
          this.traceId,
          'timeoutMs',
          `timeoutMs for obligation "${label}" must be a finite number greater than zero but received ${describe(input.timeoutMs)}. A deadline of zero or less would expire the obligation before the work could possibly start and the trace would seal early with an incomplete total. Omit timeoutMs to wait indefinitely.`,
        );
      }
      // The clock is non null here because a parent span exists, and registering a span
      // always advances it.
      expiresAt = (this.clock ?? parent.startedAt) + timeoutMs;
    }

    const token = `${this.traceId}#ob${this.obligationSeq}`;
    const record: ObligationRecord = {
      token,
      parentId: parentSpanId,
      label,
      registeredAt: this.clock ?? parent.startedAt,
      expiresAt,
      state: 'outstanding',
      fulfilledBy: null,
      settledAt: null,
      settledReason: null,
      lateFulfilment: false,
      seq: this.obligationSeq++,
    };
    this.obligations.set(token, record);

    return Object.freeze({ token, parentId: parentSpanId, label, expiresAt });
  }

  /**
   * Release an obligation that will never be fulfilled, with a reason.
   *
   * The reason is required because an abandoned obligation does not make the report
   * incomplete. Something has to justify that, and "the caller said so, and here is what
   * they said" is the only justification worth recording.
   */
  abandon(token: string, reason: string): void {
    this.refuseIfSealed(null, null);

    const obligationToken = this.requireNonEmptyString(
      'token',
      token,
      'Pass the token returned by expect.',
    );
    const why = this.requireNonEmptyString(
      'reason',
      reason,
      'An abandoned obligation removes work from the trace without any span accounting for it, so the report has to be able to say why.',
    );

    const record = this.obligations.get(obligationToken);
    if (record === undefined) {
      throw new ObligationError(
        'UNKNOWN_OBLIGATION',
        this.traceId,
        obligationToken,
        `No obligation with token ${JSON.stringify(obligationToken)} exists on trace ${this.traceId}. Abandoning an unknown token would appear to succeed while the real obligation kept the trace open forever. Pass the exact token returned by expect, and check that it has not been copied from a different trace.`,
      );
    }
    if (record.state !== 'outstanding') {
      throw new ObligationError(
        'OBLIGATION_ALREADY_SETTLED',
        this.traceId,
        obligationToken,
        `Obligation "${record.label}" (token ${obligationToken}) is already ${record.state} and cannot be abandoned. Re settling it would let a fulfilled span be written out of the totals, or let a missed deadline be relabelled as a deliberate decision so the report claimed to be complete when it was not. Read the current state from snapshot before abandoning.`,
      );
    }

    record.state = 'abandoned';
    record.settledAt = this.clock;
    record.settledReason = why;
    this.maybeSeal();
  }

  /**
   * Tell the gate that time has passed with nothing happening, so obligation deadlines
   * can be evaluated. The gate never reads a clock itself, so without this call a
   * deadline can only be noticed when some other span happens to report a timestamp.
   * Moving backwards is a no op, because the clock is a high water mark.
   */
  advanceTo(now: number): void {
    if (this.sealedReport !== null) return;
    const at = this.requireTimestamp('now', now);
    this.advanceClock(at);
    this.expireDueObligations();
    this.maybeSeal();
  }

  /**
   * Force the trace closed. Everything still open is listed by name in the report and
   * the report is marked incomplete. This exists for shutdown paths, and it is the only
   * way to seal a trace that has a span which never ended.
   */
  abort(reason: string): TraceReport {
    if (this.sealedReport !== null) {
      throw new TraceSealedError(
        this.traceId,
        this.sealedReport.sealedAt,
        null,
        `abort was called on trace ${this.traceId} but it already sealed at ${this.sealedReport.sealedAt} with reason ${this.sealedReport.sealReason}. Returning the existing report from a call named abort would hide the fact that nothing was aborted. Check the sealed property first and read report() instead.`,
      );
    }
    const why = this.requireNonEmptyString(
      'reason',
      reason,
      'The reason is stored on the report so that whoever reads an incomplete total later can tell a crash apart from a deliberate shutdown.',
    );
    if (this.rootId === null) {
      throw new SpanStructureError(
        'MISSING_PARENT',
        this.traceId,
        this.traceId,
        `abort was called on trace ${this.traceId} but no root span was ever started, so there is no trace to report on. A report with no root would have no start time and no response boundary, which makes every number in it meaningless. Discard this gate instead of aborting it.`,
      );
    }

    for (const record of this.obligations.values()) {
      if (record.state !== 'outstanding') continue;
      record.state = 'unfulfilled';
      record.settledAt = this.clock;
      record.settledReason = `trace aborted before this obligation was claimed: ${why}`;
    }

    this.performSeal('aborted', why);
    // performSeal always assigns, so the non null assertion below is a formality that
    // keeps the return type honest without widening it to include null.
    const report = this.sealedReport;
    if (report === null) {
      throw new Error('unreachable: performSeal did not produce a report');
    }
    return report;
  }

  /** The final totals. Refused while the trace can still change. */
  report(): TraceReport {
    if (this.sealedReport === null) {
      const blockers =
        describeBlockers({
          traceId: this.traceId,
          rootId: this.rootId,
          rootEnded: this.rootEndedAt !== null,
          openSpans: this.openSpanRecords(),
          outstanding: this.outstandingRecords(),
        }) ?? 'no blockers were found, which indicates a bug in this module';
      throw new TraceNotSealedError(
        this.traceId,
        blockers,
        `Trace ${this.traceId} has not sealed yet, so its totals are not final and handing them out now would produce exactly the understated number this module exists to prevent. ${blockers} Wait for the seal, subscribe with the onSeal option, or call abort if the remaining work is genuinely lost.`,
      );
    }
    return this.sealedReport;
  }

  /** Live state, safe to call at any time, including after sealing. */
  snapshot(): TraceSnapshot {
    let costSoFar = 0;
    for (const record of this.spans.values()) {
      if (record.endedAt !== null) costSoFar += record.cost;
    }
    const obligations = [...this.obligations.values()]
      .sort((a, b) => a.seq - b.seq)
      .map(viewObligation);
    return Object.freeze({
      traceId: this.traceId,
      status: this.status,
      clock: this.clock,
      rootId: this.rootId,
      rootEndedAt: this.rootEndedAt,
      openSpans: Object.freeze(this.openSpanRecords().map(viewOpenSpan)),
      obligations: Object.freeze(obligations),
      costSoFar,
    });
  }

  /** A sentence explaining what is keeping the trace open, or null once it sealed. */
  whyNotSealed(): string | null {
    if (this.sealedReport !== null) return null;
    return describeBlockers({
      traceId: this.traceId,
      rootId: this.rootId,
      rootEnded: this.rootEndedAt !== null,
      openSpans: this.openSpanRecords(),
      outstanding: this.outstandingRecords(),
    });
  }

  private resolveParent(
    id: string,
    input: StartSpanInput,
  ): { parentId: string | null; obligation: ObligationRecord | null } {
    const hasFulfills = input.fulfills !== undefined;
    const hasParent = input.parentId !== undefined;

    if (hasFulfills) {
      const token = this.requireNonEmptyString(
        'fulfills',
        input.fulfills,
        'Pass the token returned by expect, unchanged.',
      );
      const obligation = this.obligations.get(token);
      if (obligation === undefined) {
        throw new ObligationError(
          'UNKNOWN_OBLIGATION',
          this.traceId,
          token,
          `Span ${JSON.stringify(id)} claims obligation token ${JSON.stringify(token)} but trace ${this.traceId} has no such obligation. Accepting the span anyway would attach post response work to a parent the gate never agreed to wait for. Check that the token was carried across the async boundary intact and that it belongs to this trace rather than a previous one.`,
        );
      }
      if (obligation.state === 'fulfilled') {
        throw new ObligationError(
          'OBLIGATION_ALREADY_SETTLED',
          this.traceId,
          token,
          `Obligation "${obligation.label}" (token ${token}) was already claimed by span ${String(obligation.fulfilledBy)}, so span ${JSON.stringify(id)} cannot claim it too. One token stands for one piece of work, and letting a second span in would mean the first one held the trace open for something that was counted twice. Call expect once per spawned unit of work, inside the loop rather than outside it.`,
        );
      }
      if (obligation.state === 'abandoned') {
        throw new ObligationError(
          'OBLIGATION_ALREADY_SETTLED',
          this.traceId,
          token,
          `Obligation "${obligation.label}" (token ${token}) was abandoned with the reason ${JSON.stringify(String(obligation.settledReason))}, so span ${JSON.stringify(id)} cannot claim it. The abandon call told the gate this work would never run, and the trace may have sealed on the strength of that. If the work can still happen, do not abandon the obligation.`,
        );
      }
      if (hasParent && input.parentId !== obligation.parentId) {
        throw new ObligationError(
          'OBLIGATION_PARENT_MISMATCH',
          this.traceId,
          token,
          `Span ${JSON.stringify(id)} declares parent ${JSON.stringify(String(input.parentId))} but obligation "${obligation.label}" (token ${token}) was registered against parent ${JSON.stringify(obligation.parentId)}. The gate will not pick one, because guessing wrong reparents the cost of background work under a sibling and the totals still add up. Drop the parentId and let the obligation supply it, or use the token that belongs to the parent you meant.`,
        );
      }
      return { parentId: obligation.parentId, obligation };
    }

    if (hasParent) {
      const parentId = this.requireNonEmptyString(
        'parentId',
        input.parentId,
        'Omit the field entirely to register the root span.',
      );
      if (parentId === id) {
        throw new SpanStructureError(
          'SELF_PARENT',
          this.traceId,
          id,
          `Span ${JSON.stringify(id)} names itself as its own parent. A cycle has no root, so the gate could never decide when the response went out or which work landed after it. Use the enclosing span's id, or omit parentId if this really is the root.`,
        );
      }
      const parent = this.spans.get(parentId);
      if (parent === undefined) {
        throw new SpanStructureError(
          'MISSING_PARENT',
          this.traceId,
          parentId,
          `Span ${JSON.stringify(id)} names parent ${JSON.stringify(parentId)}, which has not been started on trace ${this.traceId}. The gate will not create a placeholder, because a placeholder parent never ends and the trace would hang forever, and it will not promote the span to a second root, because that is the orphan it is built to prevent. Start the parent first, or claim an obligation if this is background work whose parent has already finished.`,
        );
      }
      // A child of a finished parent is the same race as an orphaned root, one level
      // down. The parent's own code could not have started this span after the parent
      // returned, so nothing ever told the gate to keep waiting, and between the parent
      // ending and this call the trace could legitimately have sealed. Demanding a token
      // here is what makes the discipline uniform instead of a special case for the root.
      if (parent.endedAt !== null) {
        throw new SpanStructureError(
          'PARENT_ALREADY_ENDED',
          this.traceId,
          parentId,
          `Span ${JSON.stringify(id)} names parent ${JSON.stringify(parentId)} ("${parent.name}"), but that parent ended at ${parent.endedAt}. Nothing announced this child while the parent was running, so the gate had no reason to keep the trace open for it and may already have sealed. Call expect(${JSON.stringify(parentId)}, { label }) before the parent finishes, then pass the returned token as fulfills instead of naming the parent directly.`,
        );
      }
      return { parentId, obligation: null };
    }

    if (this.rootId !== null) {
      throw new SpanStructureError(
        'MULTIPLE_ROOTS',
        this.traceId,
        id,
        `Span ${JSON.stringify(id)} has no parentId and no fulfills token, but trace ${this.traceId} already has the root span ${this.rootId}. A second root is the exact shape that post response work takes when it is dropped from a sealed trace, so the gate treats it as the bug it usually is. Give this span a parentId, or claim the obligation its parent registered before it finished.`,
      );
    }
    return { parentId: null, obligation: null };
  }

  private refuseIfSealed(spanId: string | null, fulfills: string | null): void {
    const report = this.sealedReport;
    if (report === null) return;

    if (fulfills !== null) {
      const obligation = this.obligations.get(fulfills);
      if (obligation !== undefined && obligation.state === 'unfulfilled') {
        throw new TraceSealedError(
          this.traceId,
          report.sealedAt,
          spanId,
          `Span ${JSON.stringify(String(spanId))} claims obligation "${obligation.label}" (token ${fulfills}) but trace ${this.traceId} sealed at ${report.sealedAt} after that obligation passed its deadline at ${String(obligation.expiresAt)}. The deadline stopped the obligation blocking the seal and the report was marked incomplete, which is the honest outcome but still an outcome that loses this span's cost. Raise timeoutMs for this obligation, remove the timeout so the gate waits for the work however long it takes, or accept the incomplete report and stop emitting the span.`,
        );
      }
    }

    throw new TraceSealedError(
      this.traceId,
      report.sealedAt,
      spanId,
      `Trace ${this.traceId} sealed at ${report.sealedAt} and cannot accept more work, so ${spanId === null ? 'this call' : `span ${JSON.stringify(spanId)}`} would have to be reported as a separate orphan root and its cost would be missing from the total the user already saw. Work that outlives the root must be announced before the code that schedules it crosses the async boundary: call expect(parentId, { label }) while the parent span is still open, hold the returned token, and pass it as fulfills when the span actually starts.`,
    );
  }

  private requireNonEmptyString(field: string, value: unknown, why: string): string {
    if (typeof value !== 'string' || value.length === 0) {
      throw new InvalidInputError(
        this.traceId,
        field,
        `The ${field} given to trace ${this.traceId} must be a non empty string but was ${describe(value)}. ${why}`,
      );
    }
    return value;
  }

  private requireTimestamp(field: string, value: unknown): number {
    if (typeof value !== 'number' || !Number.isFinite(value)) {
      throw new TimestampError(
        this.traceId,
        field,
        typeof value === 'number' ? value : Number.NaN,
        `The ${field} given to trace ${this.traceId} must be a finite number of milliseconds but was ${describe(value)}. Every seal decision and every deadline is a comparison against this value, and a NaN makes all of those comparisons false, so the trace would quietly stay open forever instead of failing here. Pass Date.now() or a monotonic reading from the same source used for the rest of the trace.`,
      );
    }
    return value;
  }

  private requireCost(value: number | undefined): number {
    if (value === undefined) return 0;
    if (typeof value !== 'number' || !Number.isFinite(value)) {
      throw new InvalidInputError(
        this.traceId,
        'cost',
        `The cost given to trace ${this.traceId} must be a finite number but was ${describe(value)}. A NaN cost propagates through every sum in the report and turns the trace total into NaN, which is a rendering bug in whatever displays it rather than a visible failure here. Pass zero for work that is free, and resolve the missing price before reporting it.`,
      );
    }
    return value;
  }

  private advanceClock(at: number): void {
    this.clock = this.clock === null ? at : Math.max(this.clock, at);
  }

  /**
   * A deadline does not delete an obligation, it downgrades it. The obligation stops
   * blocking the seal, but it stays in the report as unfulfilled and forces `complete`
   * to false. That is the difference between this and a quiescence timer: the timer
   * drops the work and reports a clean number, while this reports a number and admits
   * that it is short.
   */
  private expireDueObligations(): void {
    const now = this.clock;
    if (now === null) return;
    for (const record of this.obligations.values()) {
      if (record.state !== 'outstanding') continue;
      if (record.expiresAt === null) continue;
      if (now < record.expiresAt) continue;
      record.state = 'unfulfilled';
      record.settledAt = record.expiresAt;
      record.settledReason = `deadline at ${record.expiresAt} passed before any span claimed it`;
    }
  }

  private openSpanRecords(): SpanRecord[] {
    const open: SpanRecord[] = [];
    for (const record of this.spans.values()) {
      if (record.endedAt === null) open.push(record);
    }
    return open;
  }

  private outstandingRecords(): ObligationRecord[] {
    const outstanding: ObligationRecord[] = [];
    for (const record of this.obligations.values()) {
      if (record.state === 'outstanding') outstanding.push(record);
    }
    return outstanding;
  }

  private maybeSeal(): void {
    if (this.sealedReport !== null) return;
    if (this.rootId === null || this.rootEndedAt === null) return;
    if (this.openSpanRecords().length > 0) return;
    if (this.outstandingRecords().length > 0) return;
    this.performSeal('quiescent', null);
  }

  private performSeal(reason: SealReason, abortReason: string | null): void {
    const rootId = this.rootId;
    if (rootId === null) return;
    const root = this.spans.get(rootId);
    if (root === undefined) return;

    // An aborted trace can seal while the root is still open, so fall back to the clock
    // for the response boundary. Using the root's start time instead would mark every
    // span as post response and quietly inflate the after response cost.
    const rootEndedAt = this.rootEndedAt ?? this.clock ?? root.startedAt;
    const sealedAt = this.clock ?? rootEndedAt;

    this.sealedReport = buildReport({
      traceId: this.traceId,
      rootId,
      rootStartedAt: root.startedAt,
      rootEndedAt,
      sealedAt,
      sealReason: reason,
      abortReason,
      spans: [...this.spans.values()],
      obligations: [...this.obligations.values()],
    });

    if (this.onSeal !== null) {
      // A throwing seal handler is a bug in the caller, but the place it would surface
      // is the endSpan or advanceTo that happened to seal the trace, which is
      // instrumented code that did nothing wrong and is usually somebody's request
      // path. The seal has already happened by this point and cannot be taken back, so
      // rethrowing would only report a failure in the wrong place. The failure is kept
      // on the gate and handed to onSealError instead, so there is always somewhere
      // that says the handler did not finish.
      try {
        this.onSeal(this.sealedReport);
      } catch (error) {
        this.handlerFailed = true;
        this.handlerError = error;
        if (this.onSealError !== null) {
          try {
            this.onSealError(error, this.sealedReport);
          } catch {
            // The original failure is already recorded above. A second handler failing
            // has nowhere better to go, and it must not undo the point of the first catch.
          }
        }
      }
    }
  }
}

export function createTraceGate(options: GateOptions): TraceGate {
  return new TraceGate(options);
}
