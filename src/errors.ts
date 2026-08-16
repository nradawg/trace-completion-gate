/**
 * Error taxonomy for the completion gate.
 *
 * Every failure this module reports is a scheduling mistake in the caller's code
 * rather than bad data, and the only useful debugging handle is which piece of work
 * went missing and when. So the messages name the span, the obligation, and the
 * timestamps involved, and every message ends with the concrete call that fixes it.
 * A gate that threw a bare "invalid state" would push the caller straight back into
 * guessing, which is the behaviour this whole module exists to prevent.
 */

export type TraceGateErrorCode =
  | 'BAD_INPUT'
  | 'BAD_TIMESTAMP'
  | 'DUPLICATE_SPAN'
  | 'UNKNOWN_SPAN'
  | 'SPAN_ALREADY_ENDED'
  | 'MULTIPLE_ROOTS'
  | 'MISSING_PARENT'
  | 'SELF_PARENT'
  | 'PARENT_ALREADY_ENDED'
  | 'TRACE_SEALED'
  | 'TRACE_NOT_SEALED'
  | 'UNKNOWN_OBLIGATION'
  | 'OBLIGATION_ALREADY_SETTLED'
  | 'OBLIGATION_PARENT_MISMATCH';

/** Base class so a caller can catch everything this module throws with one clause. */
export class TraceGateError extends Error {
  readonly code: TraceGateErrorCode;
  readonly traceId: string;

  constructor(code: TraceGateErrorCode, traceId: string, message: string) {
    super(message);
    this.name = 'TraceGateError';
    this.code = code;
    this.traceId = traceId;
  }
}

/** A value handed to the gate was not usable at all, independent of trace state. */
export class InvalidInputError extends TraceGateError {
  readonly field: string;

  constructor(traceId: string, field: string, message: string) {
    super('BAD_INPUT', traceId, message);
    this.name = 'InvalidInputError';
    this.field = field;
  }
}

/**
 * A timestamp was missing, not finite, or ordered in a way that cannot be true.
 * These are separated from BAD_INPUT because a bad timestamp usually means two
 * clocks are being mixed, and that diagnosis is different from a typo.
 */
export class TimestampError extends TraceGateError {
  readonly field: string;
  readonly value: number;

  constructor(traceId: string, field: string, value: number, message: string) {
    super('BAD_TIMESTAMP', traceId, message);
    this.name = 'TimestampError';
    this.field = field;
    this.value = value;
  }
}

/** The span graph the caller described cannot exist. */
export class SpanStructureError extends TraceGateError {
  readonly spanId: string;

  constructor(
    code: Extract<
      TraceGateErrorCode,
      | 'DUPLICATE_SPAN'
      | 'UNKNOWN_SPAN'
      | 'SPAN_ALREADY_ENDED'
      | 'MULTIPLE_ROOTS'
      | 'MISSING_PARENT'
      | 'SELF_PARENT'
      | 'PARENT_ALREADY_ENDED'
    >,
    traceId: string,
    spanId: string,
    message: string,
  ) {
    super(code, traceId, message);
    this.name = 'SpanStructureError';
    this.spanId = spanId;
  }
}

/** An obligation token was unknown, already settled, or claimed by the wrong parent. */
export class ObligationError extends TraceGateError {
  readonly token: string;

  constructor(
    code: Extract<
      TraceGateErrorCode,
      'UNKNOWN_OBLIGATION' | 'OBLIGATION_ALREADY_SETTLED' | 'OBLIGATION_PARENT_MISMATCH'
    >,
    traceId: string,
    token: string,
    message: string,
  ) {
    super(code, traceId, message);
    this.name = 'ObligationError';
    this.token = token;
  }
}

/**
 * Work arrived after the trace was sealed. This is the exact failure the module
 * exists to make loud, so it carries the seal time and the span that was too late.
 */
export class TraceSealedError extends TraceGateError {
  readonly sealedAt: number;
  readonly spanId: string | null;

  constructor(traceId: string, sealedAt: number, spanId: string | null, message: string) {
    super('TRACE_SEALED', traceId, message);
    this.name = 'TraceSealedError';
    this.sealedAt = sealedAt;
    this.spanId = spanId;
  }
}

/** Totals were requested before they were final. */
export class TraceNotSealedError extends TraceGateError {
  readonly blockers: string;

  constructor(traceId: string, blockers: string, message: string) {
    super('TRACE_NOT_SEALED', traceId, message);
    this.name = 'TraceNotSealedError';
    this.blockers = blockers;
  }
}
