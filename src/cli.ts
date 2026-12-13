import { auditSpans } from './audit.js';
import type { AuditSpan } from './audit.js';
import { TraceGateError } from './errors.js';

/**
 * Command line entry point, kept free of `fs` and `process` so it can be driven from
 * a test with strings. `bin.ts` is the only file that touches the real process.
 *
 * Exit codes are the contract a CI step depends on: 0 when every trace is complete,
 * 1 when any trace is not, 2 when the input could not be read. Collapsing the last
 * two would make a typo in a path look like a broken trace.
 */

export interface CliIo {
  readonly readFile: (path: string) => string;
  readonly readStdin: () => string;
  readonly stdout: (text: string) => void;
  readonly stderr: (text: string) => void;
}

const USAGE = `Usage: trace-completion-gate audit <file | -> [--cost-attribute <key>]...

Reads exported spans (OTLP JSON, a JSON array of spans, or JSON lines) and prints one
audit per trace as JSON.

  --cost-attribute <key>  Sum this numeric span attribute as the cost. Repeatable.
                          Default: gen_ai.usage.input_tokens + gen_ai.usage.output_tokens.

Exit status: 0 every trace complete, 1 at least one incomplete, 2 unreadable input.
`;

/** One JSON document, or one per line. Exports appended to a file are the second. */
function parseInput(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch (whole) {
    const lines = text.split('\n').filter((line) => line.trim() !== '');
    if (lines.length < 2) {
      throw whole;
    }
    return lines.map((line, index) => {
      try {
        return JSON.parse(line) as unknown;
      } catch (error) {
        throw new Error(`line ${index + 1} is not valid JSON: ${(error as Error).message}`);
      }
    });
  }
}

export function runCli(argv: readonly string[], io: CliIo): number {
  const [command, ...rest] = argv;
  if (command === '--help' || command === '-h') {
    io.stdout(USAGE);
    return 0;
  }
  if (command !== 'audit') {
    io.stderr(USAGE);
    return 2;
  }

  let source: string | null = null;
  const costAttributes: string[] = [];
  for (let i = 0; i < rest.length; i += 1) {
    const arg = rest[i] as string;
    if (arg === '--cost-attribute') {
      const key = rest[i + 1];
      if (key === undefined) {
        io.stderr(`--cost-attribute needs an attribute key.\n\n${USAGE}`);
        return 2;
      }
      costAttributes.push(key);
      i += 1;
    } else if (source === null && (arg === '-' || !arg.startsWith('-'))) {
      source = arg;
    } else {
      io.stderr(`Unexpected argument ${arg}.\n\n${USAGE}`);
      return 2;
    }
  }
  if (source === null) {
    io.stderr(USAGE);
    return 2;
  }

  const cost =
    costAttributes.length === 0
      ? undefined
      : (span: AuditSpan): number =>
          costAttributes.reduce((sum, key) => {
            const value = span.attributes[key];
            return typeof value === 'number' && value > 0 ? sum + value : sum;
          }, 0);

  let audits;
  try {
    const text = source === '-' ? io.readStdin() : io.readFile(source);
    audits = auditSpans(parseInput(text), cost === undefined ? {} : { cost });
  } catch (error) {
    const detail = error instanceof TraceGateError || error instanceof Error ? error.message : String(error);
    io.stderr(`trace-completion-gate: cannot read ${source === '-' ? 'stdin' : source}: ${detail}\n`);
    return 2;
  }

  io.stdout(`${JSON.stringify(audits, null, 2)}\n`);
  if (audits.length === 0) {
    // An empty export is far more often a broken pipeline than a quiet system, and a
    // check that passes on no data is the kind of clean result this package distrusts.
    io.stderr('trace-completion-gate: no spans found, so nothing was verified.\n');
    return 1;
  }
  for (const audit of audits) {
    for (const problem of audit.problems) {
      io.stderr(`${audit.traceId}: ${problem}\n`);
    }
  }
  return audits.every((audit) => audit.complete) ? 0 : 1;
}
