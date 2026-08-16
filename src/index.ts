export { TraceGate, createTraceGate } from './gate.js';

export {
  InvalidInputError,
  ObligationError,
  SpanStructureError,
  TimestampError,
  TraceGateError,
  TraceNotSealedError,
  TraceSealedError,
} from './errors.js';
export type { TraceGateErrorCode } from './errors.js';

export type {
  EndSpanInput,
  ExpectInput,
  FinishedSpan,
  GateOptions,
  ObligationHandle,
  ObligationState,
  ObligationView,
  OpenSpanView,
  SealReason,
  StartSpanInput,
  TraceReport,
  TraceSnapshot,
  TraceStatus,
} from './types.js';
