/**
 * Public shapes for the completion gate.
 *
 * Timestamps are plain numbers supplied by the caller (milliseconds since the epoch
 * is the expected unit, but any consistent monotonic unit works). The gate never reads
 * a clock itself. A library that calls Date.now internally would make its own seal
 * decisions untestable and would silently mix its clock with the caller's, which is
 * how a trace ends up sealed at a time no span ever reported.
 */

/**
 * `open` means the root span has not ended yet.
 * `draining` means the root ended but work is still outstanding, which is precisely
 * the state the naive gate does not have and therefore skips straight past.
 * `sealed` means the totals are final and no further work can be attributed.
 */
export type TraceStatus = 'open' | 'draining' | 'sealed';

/**
 * `outstanding` blocks sealing.
 * `fulfilled` means a span claimed the token.
 * `abandoned` means the caller explicitly decided the work will not happen, with a reason.
 * `unfulfilled` means the deadline passed or the trace was aborted while it was still
 * outstanding, which is the only path by which a report can come back incomplete.
 */
export type ObligationState = 'outstanding' | 'fulfilled' | 'abandoned' | 'unfulfilled';

export type SealReason = 'quiescent' | 'aborted';

export interface StartSpanInput {
  /** Unique within this trace. Reusing an id is rejected rather than merged. */
  readonly id: string;
  readonly name: string;
  /**
   * Omit for the root span. Required for every other span unless `fulfills` is given,
   * in which case the parent is taken from the obligation.
   */
  readonly parentId?: string;
  /** The token returned by `expect`, carried across the async boundary. */
  readonly fulfills?: string;
  readonly startedAt: number;
  readonly attributes?: Readonly<Record<string, string | number | boolean>>;
}

export interface EndSpanInput {
  readonly endedAt: number;
  /**
   * Cost is recorded at end and only at end. A span does not know what it cost when it
   * starts, and accepting a cost in both places would leave the gate deciding whether
   * two numbers should be summed or the later one should win.
   */
  readonly cost?: number;
  readonly error?: string;
}

export interface ExpectInput {
  /** Required and non empty. An unnamed obligation cannot be debugged when it hangs. */
  readonly label: string;
  /**
   * Optional deadline relative to the gate's current clock. When it passes, the
   * obligation stops blocking the seal and the report comes back incomplete. It is
   * never dropped quietly.
   */
  readonly timeoutMs?: number;
}

/** What `expect` hands back. Carry this across the async boundary, not the parent id. */
export interface ObligationHandle {
  readonly token: string;
  readonly parentId: string;
  readonly label: string;
  readonly expiresAt: number | null;
}

export interface ObligationView {
  readonly token: string;
  readonly parentId: string;
  readonly label: string;
  readonly registeredAt: number;
  readonly expiresAt: number | null;
  readonly state: ObligationState;
  readonly fulfilledBy: string | null;
  readonly settledAt: number | null;
  /** Why it left the outstanding state, for abandoned and unfulfilled obligations. */
  readonly settledReason: string | null;
  /** True when the fulfilling span arrived after the deadline but before the seal. */
  readonly lateFulfilment: boolean;
}

export interface FinishedSpan {
  readonly id: string;
  readonly name: string;
  readonly parentId: string | null;
  readonly startedAt: number;
  readonly endedAt: number;
  readonly cost: number;
  readonly error: string | null;
  readonly fulfills: string | null;
  /**
   * True when the span ended after the root ended, meaning its cost was not knowable
   * at the moment the user saw a response.
   */
  readonly postResponse: boolean;
  readonly attributes: Readonly<Record<string, string | number | boolean>>;
}

export interface OpenSpanView {
  readonly id: string;
  readonly name: string;
  readonly parentId: string | null;
  readonly startedAt: number;
}

export interface TraceSnapshot {
  readonly traceId: string;
  readonly status: TraceStatus;
  /** High water mark of every timestamp the gate has been shown. */
  readonly clock: number | null;
  readonly rootId: string | null;
  readonly rootEndedAt: number | null;
  readonly openSpans: readonly OpenSpanView[];
  readonly obligations: readonly ObligationView[];
  /** Sum over spans that have ended. Not final until the trace is sealed. */
  readonly costSoFar: number;
}

export interface TraceReport {
  readonly traceId: string;
  /**
   * False when any obligation went unfulfilled or any span was still open at abort.
   * A consumer that renders totals should render this flag next to them.
   */
  readonly complete: boolean;
  readonly sealedAt: number;
  readonly sealReason: SealReason;
  readonly abortReason: string | null;
  readonly rootId: string;
  readonly rootStartedAt: number;
  readonly rootEndedAt: number;
  readonly spanCount: number;
  readonly totalCost: number;
  /** Cost of spans that had already ended when the root ended. */
  readonly costBeforeRootEnd: number;
  /** Cost of everything that finished after the response went out. */
  readonly costAfterRootEnd: number;
  readonly postResponseSpanCount: number;
  /** Spans in start order, ties broken by registration order. */
  readonly spans: readonly FinishedSpan[];
  /** Ids of spans that were still open when the trace was aborted. */
  readonly unfinished: readonly string[];
  readonly obligations: readonly ObligationView[];
  readonly unfulfilled: readonly ObligationView[];
  readonly abandoned: readonly ObligationView[];
}

/*
 * Internal records. These are shared between the gate and the report builder but are
 * deliberately not re-exported from the package entry point, because they are mutable
 * and handing a caller a live reference to gate state would let a report change under
 * the consumer after the trace sealed.
 */

export interface SpanRecord {
  readonly id: string;
  readonly name: string;
  readonly parentId: string | null;
  readonly startedAt: number;
  endedAt: number | null;
  cost: number;
  error: string | null;
  readonly fulfills: string | null;
  readonly attributes: Readonly<Record<string, string | number | boolean>>;
  /** Registration order, used only to make report ordering deterministic on ties. */
  readonly seq: number;
}

export interface ObligationRecord {
  readonly token: string;
  readonly parentId: string;
  readonly label: string;
  readonly registeredAt: number;
  readonly expiresAt: number | null;
  state: ObligationState;
  fulfilledBy: string | null;
  settledAt: number | null;
  settledReason: string | null;
  lateFulfilment: boolean;
  readonly seq: number;
}

export interface GateOptions {
  readonly traceId: string;
  /**
   * Applied to obligations that do not carry their own `timeoutMs`. Leave it unset to
   * make every obligation block forever until it is fulfilled or abandoned, which is
   * the safest default: a trace that never seals is a visible bug, while a trace that
   * seals early is an invisible one.
   */
  readonly defaultObligationTimeoutMs?: number;
  /**
   * Called once, synchronously, immediately after the trace seals. If it throws, the
   * trace stays sealed and the call that sealed it returns normally: the failure is
   * recorded on the gate as `sealHandlerError` and passed to `onSealError`.
   */
  readonly onSeal?: (report: TraceReport) => void;
  /**
   * Called when `onSeal` throws, with what it threw and the report it was given. This
   * is where a failed metrics write or a broken exporter should be logged. Anything
   * this function throws is discarded.
   */
  readonly onSealError?: (error: unknown, report: TraceReport) => void;
}
