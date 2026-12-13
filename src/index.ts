export { TraceGate, createTraceGate } from './gate.js';
export { auditSpans, readSpans } from './audit.js';
export type { AuditAttributeValue, AuditOptions, AuditSpan, TraceAudit } from './audit.js';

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
