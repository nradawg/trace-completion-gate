import { InvalidInputError } from './errors.js';

/**
 * Offline audit of spans that were already exported.
 *
 * The gate is the right tool when you own the code that starts the work. Most of the
 * time what you actually have is a file: an OTLP export, a batch pulled back out of a
 * collector, the spans an eval harness wrote for one run. Nobody can register an
 * obligation in a file, so the question changes from "may I seal" to "was this trace
 * whole, and what would the usual rule have lost". This module answers that question
 * in the same vocabulary the gate uses, and it is as unwilling as the gate to hand
 * back a total without saying whether the total can be trusted.
 *
 * It is deliberately a pure function over data. It reads no clock, keeps no state,
 * and never throws for a trace that is merely broken, because a broken trace is the
 * finding. It only throws for input it cannot read at all.
 */

export type AuditAttributeValue = string | number | boolean;

/** One span after the input shape has been normalised. Times are milliseconds. */
export interface AuditSpan {
  readonly traceId: string;
  readonly id: string;
  readonly parentId: string | null;
  readonly name: string;
  readonly startedAt: number;
  /** Null when the export carried no end time, which means the span never finished. */
  readonly endedAt: number | null;
  readonly attributes: Readonly<Record<string, AuditAttributeValue>>;
}

export interface AuditOptions {
  /**
   * What a finished span cost. The default sums `gen_ai.usage.input_tokens` and
   * `gen_ai.usage.output_tokens`, the OpenTelemetry GenAI attribute names, so the
   * unit is tokens. Supply this to price in a currency instead.
   */
  readonly cost?: (span: AuditSpan) => number;
}

export interface TraceAudit {
  readonly traceId: string;
  /**
   * True only when there is exactly one root, it ended, every span ended, every
   * parent is present and no span id repeats. Anything else and the totals below are
   * a lower bound, exactly as they are for an aborted gate.
   */
  readonly complete: boolean;
  readonly rootId: string | null;
  readonly rootEndedAt: number | null;
  readonly spanCount: number;
  /** Sum over finished spans. An unfinished span has no trustworthy cost. */
  readonly totalCost: number;
  /** Null when no root end is known, because there is no response to split around. */
  readonly costBeforeRootEnd: number | null;
  readonly costAfterRootEnd: number | null;
  readonly postResponseSpanCount: number;
  /**
   * When the rule "the root has ended and nothing is open" would have sealed this
   * trace. Null when it would never have fired or there is no root end to start from.
   */
  readonly naiveSealedAt: number | null;
  /** Spans that started after that moment, so the naive rule files them elsewhere. */
  readonly missedByNaiveSeal: readonly string[];
  readonly costMissedByNaiveSeal: number;
  /** Spans whose parent id names a span that is not in the batch. */
  readonly orphans: readonly string[];
  /** Spans with no end time. */
  readonly unfinished: readonly string[];
  /** Roots beyond the first. The earliest starting root is treated as the root. */
  readonly extraRoots: readonly string[];
  /** Span ids that appeared more than once. The first occurrence is the one counted. */
  readonly duplicates: readonly string[];
  /**
   * Spans that started after their parent had ended. Nothing kept the trace open for
   * them, which is the work the live gate asks you to announce with `expect`.
   */
  readonly detached: readonly string[];
  /** Spans that end before they start, or start before their parent did. */
  readonly skewed: readonly string[];
  /** One sentence per finding, in a stable order, for logs and CI output. */
  readonly problems: readonly string[];
}

const NO_TRACE = '(unknown)';

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function requireId(traceId: string, field: string, value: unknown): string {
  if (typeof value !== 'string' || value.length === 0) {
    throw new InvalidInputError(
      traceId,
      field,
      `Span field ${field} must be a non empty string, received ${JSON.stringify(value) ?? typeof value}. ` +
        `Every span needs traceId and spanId to be placed in a trace at all.`,
    );
  }
  return value;
}

/**
 * OTLP JSON writes nanoseconds as a decimal string because the value does not fit in
 * a double. Going through BigInt and dividing before the conversion keeps microsecond
 * precision, where `Number(text) / 1e6` would already have rounded the nanoseconds.
 */
function nanosToMillis(traceId: string, field: string, value: unknown): number | null {
  if (value === undefined || value === null) {
    return null;
  }
  let millis: number;
  if (typeof value === 'string' && /^\d+$/.test(value)) {
    millis = Number(BigInt(value) / 1000n) / 1000;
  } else if (typeof value === 'bigint' && value >= 0n) {
    millis = Number(value / 1000n) / 1000;
  } else if (typeof value === 'number' && Number.isFinite(value) && value >= 0) {
    millis = value / 1_000_000;
  } else {
    throw new InvalidInputError(
      traceId,
      field,
      `Span field ${field} must be nanoseconds since the epoch as a digit string or a non negative number, ` +
        `received ${typeof value === 'bigint' ? value.toString() : JSON.stringify(value)}.`,
    );
  }
  return millis;
}

function readAnyValue(value: unknown): AuditAttributeValue | undefined {
  if (typeof value === 'string' || typeof value === 'boolean') {
    return value;
  }
  if (typeof value === 'number') {
    return Number.isFinite(value) ? value : undefined;
  }
  if (!isRecord(value)) {
    return undefined;
  }
  if (typeof value.stringValue === 'string') {
    return value.stringValue;
  }
  if (typeof value.boolValue === 'boolean') {
    return value.boolValue;
  }
  // intValue is a string in OTLP JSON for the same reason the timestamps are.
  for (const key of ['intValue', 'doubleValue'] as const) {
    const raw = value[key];
    const parsed = typeof raw === 'string' && raw.trim() !== '' ? Number(raw) : raw;
    if (typeof parsed === 'number' && Number.isFinite(parsed)) {
      return parsed;
    }
  }
  return undefined;
}

/** Accepts the OTLP key value list and the plain record most hand written JSON uses. */
function readAttributes(value: unknown): Readonly<Record<string, AuditAttributeValue>> {
  const out: Record<string, AuditAttributeValue> = {};
  if (Array.isArray(value)) {
    for (const entry of value) {
      if (isRecord(entry) && typeof entry.key === 'string') {
        const read = readAnyValue(entry.value);
        if (read !== undefined) {
          out[entry.key] = read;
        }
      }
    }
  } else if (isRecord(value)) {
    for (const [key, raw] of Object.entries(value)) {
      const read = readAnyValue(raw);
      if (read !== undefined) {
        out[key] = read;
      }
    }
  }
  return Object.freeze(out);
}

function readSpan(value: Record<string, unknown>): AuditSpan {
  const traceId = requireId(NO_TRACE, 'traceId', value.traceId);
  const id = requireId(traceId, 'spanId', value.spanId);
  const parent = value.parentSpanId;
  if (parent !== undefined && parent !== null && typeof parent !== 'string') {
    throw new InvalidInputError(
      traceId,
      'parentSpanId',
      `Span ${id} has a parentSpanId that is not a string. Omit it or leave it empty for the root span.`,
    );
  }
  const startedAt = nanosToMillis(traceId, 'startTimeUnixNano', value.startTimeUnixNano);
  if (startedAt === null) {
    throw new InvalidInputError(
      traceId,
      'startTimeUnixNano',
      `Span ${id} has no startTimeUnixNano. A span with no start cannot be ordered against the root.`,
    );
  }
  // OTLP spells "not set" as zero. Only the end is read that way: a zero start is
  // what a hand written or relative timeline legitimately begins with. The test is on
  // the raw value because a few nanoseconds would round to zero milliseconds.
  const rawEnd = value.endTimeUnixNano;
  const endUnset = rawEnd === 0 || rawEnd === 0n || (typeof rawEnd === 'string' && /^0+$/.test(rawEnd));
  const endedAt = endUnset ? null : nanosToMillis(traceId, 'endTimeUnixNano', rawEnd);
  return Object.freeze({
    traceId,
    id,
    // An all zero or empty parent id is how OTLP spells "no parent".
    parentId: typeof parent === 'string' && /[^0]/.test(parent) ? parent : null,
    name: typeof value.name === 'string' ? value.name : '',
    startedAt,
    endedAt,
    attributes: readAttributes(value.attributes),
  });
}

function collect(value: unknown, out: AuditSpan[]): void {
  if (Array.isArray(value)) {
    for (const entry of value) {
      collect(entry, out);
    }
    return;
  }
  if (!isRecord(value)) {
    throw new InvalidInputError(
      NO_TRACE,
      'spans',
      `Expected an OTLP JSON export, a span, or an array of either, received ${
        value === null ? 'null' : typeof value
      }.`,
    );
  }
  if (Array.isArray(value.resourceSpans)) {
    for (const resource of value.resourceSpans) {
      const scopes = isRecord(resource) ? resource.scopeSpans : undefined;
      for (const scope of Array.isArray(scopes) ? scopes : []) {
        const spans = isRecord(scope) ? scope.spans : undefined;
        collect(Array.isArray(spans) ? spans : [], out);
      }
    }
    return;
  }
  out.push(readSpan(value));
}

/**
 * Normalise whatever was exported into flat spans. Accepts an OTLP JSON export
 * (`resourceSpans`), a single span, or an array mixing both, which is what you get
 * from reading a JSON lines file one export per line.
 */
export function readSpans(input: unknown): AuditSpan[] {
  const out: AuditSpan[] = [];
  collect(input, out);
  return out;
}

function genAiTokenCost(span: AuditSpan): number {
  let sum = 0;
  for (const key of ['gen_ai.usage.input_tokens', 'gen_ai.usage.output_tokens']) {
    const value = span.attributes[key];
    if (typeof value === 'number' && value > 0) {
      sum += value;
    }
  }
  return sum;
}

function list(ids: readonly string[]): string {
  return ids.join(', ');
}

function auditTrace(
  traceId: string,
  input: readonly AuditSpan[],
  costOf: (span: AuditSpan) => number,
): TraceAudit {
  const byId = new Map<string, AuditSpan>();
  const duplicates: string[] = [];
  for (const span of input) {
    if (byId.has(span.id)) {
      if (!duplicates.includes(span.id)) {
        duplicates.push(span.id);
      }
    } else {
      byId.set(span.id, span);
    }
  }
  const spans = [...byId.values()];

  const roots = spans
    .filter((span) => span.parentId === null)
    .sort((a, b) => a.startedAt - b.startedAt);
  const root = roots[0] ?? null;
  const extraRoots = roots.slice(1).map((span) => span.id);
  const rootEndedAt = root?.endedAt ?? null;

  const orphans: string[] = [];
  const unfinished: string[] = [];
  const detached: string[] = [];
  const skewed: string[] = [];
  const costs = new Map<string, number>();
  let totalCost = 0;
  let costAfter = 0;
  let postResponseSpanCount = 0;

  for (const span of spans) {
    const parent = span.parentId === null ? undefined : byId.get(span.parentId);
    if (span.parentId !== null && parent === undefined) {
      orphans.push(span.id);
    }
    if (parent !== undefined && parent.endedAt !== null && span.startedAt > parent.endedAt) {
      detached.push(span.id);
    }
    if (
      (span.endedAt !== null && span.endedAt < span.startedAt) ||
      (parent !== undefined && span.startedAt < parent.startedAt)
    ) {
      skewed.push(span.id);
    }
    if (span.endedAt === null) {
      unfinished.push(span.id);
      continue;
    }
    const cost = costOf(span);
    if (typeof cost !== 'number' || !Number.isFinite(cost) || cost < 0) {
      throw new InvalidInputError(
        traceId,
        'cost',
        `The cost function returned ${String(cost)} for span ${span.id}. It must return a finite, non negative number; ` +
          `return 0 for spans that cost nothing.`,
      );
    }
    costs.set(span.id, cost);
    totalCost += cost;
    // Strictly greater than, matching the gate: a simultaneous end could have been
    // included in the number the user saw.
    if (rootEndedAt !== null && span.endedAt > rootEndedAt) {
      costAfter += cost;
      postResponseSpanCount += 1;
    }
  }

  // Replay the naive rule. Starting from the root's end, anything already running
  // holds the trace open until it ends, and the rule fires at the first moment
  // nothing is. A span that never finished means it would never have fired.
  let naiveSealedAt = rootEndedAt;
  for (let moved = true; moved && naiveSealedAt !== null; ) {
    moved = false;
    for (const span of spans) {
      if (naiveSealedAt === null || span.startedAt > naiveSealedAt) {
        continue;
      }
      if (span.endedAt === null) {
        naiveSealedAt = null;
      } else if (span.endedAt > naiveSealedAt) {
        naiveSealedAt = span.endedAt;
        moved = true;
      }
    }
  }
  const sealedAt = naiveSealedAt;
  const missed = sealedAt === null ? [] : spans.filter((span) => span.startedAt > sealedAt);
  const costMissedByNaiveSeal = missed.reduce((sum, span) => sum + (costs.get(span.id) ?? 0), 0);

  const problems: string[] = [];
  if (root === null) {
    problems.push('No root span: every span names a parent, so the batch is missing the top of the trace.');
  } else if (rootEndedAt === null) {
    problems.push(`Root span ${root.id} has no end time, so the trace was exported before it finished.`);
  }
  if (extraRoots.length > 0) {
    problems.push(`More than one root: ${list(extraRoots)} also have no parent.`);
  }
  if (orphans.length > 0) {
    problems.push(`Parent missing from the batch for: ${list(orphans)}. Their subtrees may be short as well.`);
  }
  if (unfinished.length > 0) {
    problems.push(`No end time, and therefore no cost, for: ${list(unfinished)}.`);
  }
  if (duplicates.length > 0) {
    problems.push(`Span id reported more than once: ${list(duplicates)}. Only the first was counted.`);
  }
  if (skewed.length > 0) {
    problems.push(`Timestamps that cannot be true on one clock for: ${list(skewed)}.`);
  }
  if (detached.length > 0) {
    problems.push(`Started after their parent ended: ${list(detached)}. Nothing held the trace open for them.`);
  }
  if (missed.length > 0) {
    problems.push(
      `Sealing when the root had ended and nothing was open would have fired at ${sealedAt} and missed: ` +
        `${list(missed.map((span) => span.id))} (cost ${costMissedByNaiveSeal}).`,
    );
  }

  return Object.freeze({
    traceId,
    complete:
      root !== null &&
      rootEndedAt !== null &&
      extraRoots.length === 0 &&
      orphans.length === 0 &&
      unfinished.length === 0 &&
      duplicates.length === 0,
    rootId: root?.id ?? null,
    rootEndedAt,
    spanCount: spans.length,
    totalCost,
    costBeforeRootEnd: rootEndedAt === null ? null : totalCost - costAfter,
    costAfterRootEnd: rootEndedAt === null ? null : costAfter,
    postResponseSpanCount,
    naiveSealedAt,
    missedByNaiveSeal: Object.freeze(missed.map((span) => span.id)),
    costMissedByNaiveSeal,
    orphans: Object.freeze(orphans),
    unfinished: Object.freeze(unfinished),
    extraRoots: Object.freeze(extraRoots),
    duplicates: Object.freeze(duplicates),
    detached: Object.freeze(detached),
    skewed: Object.freeze(skewed),
    problems: Object.freeze(problems),
  });
}

/**
 * Audit exported spans, one result per trace id in the order the traces first appear.
 * See `readSpans` for the accepted shapes.
 */
export function auditSpans(input: unknown, options: AuditOptions = {}): TraceAudit[] {
  const costOf = options.cost ?? genAiTokenCost;
  const byTrace = new Map<string, AuditSpan[]>();
  for (const span of readSpans(input)) {
    const bucket = byTrace.get(span.traceId);
    if (bucket === undefined) {
      byTrace.set(span.traceId, [span]);
    } else {
      bucket.push(span);
    }
  }
  return [...byTrace].map(([traceId, spans]) => auditTrace(traceId, spans, costOf));
}
