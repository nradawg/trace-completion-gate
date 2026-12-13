# trace-completion-gate

Decide when a trace is finished when the work can outlive the root and arrive late.

```ts
import { createTraceGate } from 'trace-completion-gate';

const gate = createTraceGate({
  traceId: request.id,
  onSeal: (report) => metrics.record(report),
});

gate.startSpan({ id: 'root', name: 'chat.request', startedAt: now() });

// The handler has decided to run an evaluator after the response goes out.
// Announce it here, before anything is scheduled, and carry the token across.
const evaluation = gate.expect('root', { label: 'post response eval' });

gate.endSpan('root', { endedAt: now(), cost: 1_200 });
// The user has their answer. The trace is draining, not sealed.

setImmediate(async () => {
  gate.startSpan({
    id: 'eval',
    name: 'judge',
    fulfills: evaluation.token,
    startedAt: now(),
  });
  gate.endSpan('eval', { endedAt: now(), cost: await runEvaluator() });
  // Now it seals. report().costAfterRootEnd is 1_200 short of nothing.
});
```

## The obvious rule is wrong in a window you cannot see

Finalize when the root has ended and no span is open. Four lines, correct in every test you would think to write, and broken in production:

```
t=100  root ends, response streams to the user
t=100  no span is open  ->  seal, total = $0.012
t=104  parent's continuation runs, starts the evaluator span
```

Between the parent deciding to spawn background work and the span for that work existing, there is a gap. It is a microtask, a `setImmediate`, a queue publish, a `void promise` at the end of a handler. The gap is short, but the seal check runs inside it, and every check the naive gate performs comes back clean: the root has ended, nothing is open, therefore the trace is finished.

The evaluator span then arrives with a parent that belongs to a sealed trace, so the collector files it as a new root. What the user sees is not an error. It is a total that is short by exactly the cost of everything that ran after the response, on every request, forever. The number is stable, it is plausible, and it is never zero, so nothing about it looks wrong.

## A quiescence timer trades one silent error for another

The usual patch is to wait. Seal when the root has ended and nothing has happened for 250ms.

That picks a number and then gets to be wrong in two directions at once. A tool call that returns at 400ms is dropped, silently, the same way the evaluator was. A trace that emits a span every 200ms never goes quiet and never finalizes at all, so it sits in memory until something evicts it. Raising the window makes the first problem rarer and the second worse. There is no setting that is right, because the timer is measuring the wrong thing: it infers intent from silence, and silence is not intent.

## Intent is registered, not inferred

`expect(parentId, { label })` records an obligation and returns a token. An outstanding obligation blocks the seal. The span that eventually runs passes the token back as `fulfills`, which settles the obligation and attaches the span to the right parent.

The whole design turns on one rule: **the obligation must be registered while the parent span is still open**, and the gate enforces that rather than trusting it.

```ts
gate.expect('root', { label: 'eval' });   // fine, root is open
gate.endSpan('root', { endedAt: t });
gate.expect('root', { label: 'eval' });   // SpanStructureError: PARENT_ALREADY_ENDED
```

That looks like an arbitrary restriction until you look at what it rules out. Once a span has ended, any obligation it registers was registered after the fact, and there was a moment in between where the gate could legitimately have sealed. The rule is exactly "increment before the async boundary, not inside it", except that the parent still being open is a property the gate can check, and "you called this before you awaited" is not.

The same reasoning applies one level down, so the gate applies it there too. A span that names a parent which has already ended is rejected. Nothing announced that child while the parent was running, so the gate never had a reason to keep the trace open for it. If it is real background work, it needs a token, and getting a token means the parent had to know about it before it finished.

## What happens when work is genuinely lost

Registration cannot make a crashed worker report back, so there are two exits and both of them are loud.

`abandon(token, reason)` releases an obligation the caller has decided will not be fulfilled. The reason is required, because an abandoned obligation does not make the report incomplete and something has to justify that. The reason is stored on the report.

`timeoutMs` sets a deadline on an obligation. When it passes, the obligation stops blocking the seal, but it does not disappear. It moves to `unfulfilled`, it stays in `report.obligations` with the deadline that killed it, and it forces `report.complete` to `false`. That is the difference between this and the quiescence timer: the timer drops the work and reports a clean number, and this reports a number that says out loud that it is short.

Deadlines are off by default. A trace that never seals is a bug you can see in a dashboard. A trace that seals early is a bug that looks like a slightly cheaper product.

If a late span shows up after a deadline expired but before the trace sealed, it is accepted and the obligation is marked `lateFulfilment`. The work happened, so the total should have it. If it shows up after the seal, the error names the obligation, the deadline that expired, and the three things you can do about it.

## No timers, no clock

The gate never calls `Date.now`. Every timestamp is supplied by the caller and the internal clock is a high water mark over everything it has been shown. Deadlines are evaluated when a span reports a timestamp past them, or when you call `advanceTo(now)` from whatever loop you already have.

This is partly about tests, since a module that owns a `setTimeout` is a module whose behaviour you can only observe by waiting. It is mostly about ownership. A library that schedules its own callbacks has a lifecycle, and a lifecycle needs a shutdown path, and a forgotten shutdown path is a leaked handle that keeps a process alive. The high water mark also means an out of order end time can never rewind the clock and un-expire an obligation that already lapsed.

## The report knows where the money went

```ts
const report = gate.report();   // throws while the trace can still change

report.complete;              // false if anything went unfulfilled
report.totalCost;
report.costBeforeRootEnd;     // what the user could have been shown
report.costAfterRootEnd;      // what the naive gate loses
report.postResponseSpanCount;
report.unfulfilled;           // obligations that timed out, with their deadlines
report.abandoned;             // obligations released on purpose, with reasons
report.unfinished;            // span ids still open at abort
```

`report()` refuses to answer until the trace is sealed, because handing out a running subtotal that looks like a final one is the same failure as sealing early, just with the caller holding the knife. While the trace is open, `snapshot()` gives live state and `whyNotSealed()` gives a sentence naming the open spans and outstanding obligations, which is the answer to the only question anyone asks about a trace that will not finalize.

`onSeal` runs inside whichever call happened to seal the trace, which is usually an `endSpan` in somebody's request path. If the handler throws, that call still returns and the trace stays sealed. The failure is not dropped: it is kept on the gate as `gate.sealHandlerError` (with `gate.sealHandlerFailed` to tell a clean run apart from a handler that threw `undefined`), and it is passed to `onSealError(error, report)` if you supplied one. That is the place to log a metrics write that did not happen.

## Auditing spans you already exported

The gate needs to be in the process that starts the work. Often you are not: you have an OTLP export from an agent run, a batch read back out of a collector, or the spans an eval harness wrote, and the question is whether the cost you are about to report for that run is the whole cost. Nobody can register an obligation in a file, so `auditSpans` asks the two things that can still be asked. Is the trace whole, and what would the usual rule have lost?

```ts
import { auditSpans } from 'trace-completion-gate';

const [audit] = auditSpans(JSON.parse(readFileSync('spans.json', 'utf8')));

audit.complete;               // one root, it ended, every span ended, every parent present
audit.totalCost;              // tokens by default, from gen_ai.usage.input_tokens + output_tokens
audit.costAfterRootEnd;       // what finished after the response went out
audit.naiveSealedAt;          // when "root ended and nothing open" would have fired
audit.missedByNaiveSeal;      // span ids that started after that moment
audit.costMissedByNaiveSeal;  // and what they cost
audit.orphans;                // spans whose parent is not in the batch
audit.unfinished;             // spans with no end time
audit.detached;               // spans that started after their parent ended
audit.problems;               // one sentence per finding
```

It takes an OTLP JSON export (`resourceSpans`), a flat array of spans with `traceId`, `spanId`, `parentSpanId`, `startTimeUnixNano` and `endTimeUnixNano`, or an array mixing both. Attributes can be the OTLP key value list or a plain object. A batch with several trace ids comes back as one audit per trace. Pass `{ cost: (span) => ... }` to price spans in something other than tokens.

`complete` is about the data, not about how the code was written. A trace whose evaluator started after the root ended is complete if the evaluator's span is in the batch, and it is listed under `detached` and `missedByNaiveSeal` so you can see that a collector sealing on the naive rule would have dropped it. A trace with an orphan is not complete, and its total is a lower bound, because a span whose parent never arrived says nothing about how many siblings also never arrived.

The same audit runs from the command line, which is how it is meant to sit in CI after an eval run:

```bash
npx trace-completion-gate audit examples/otlp-agent-trace.json
cat spans.jsonl | npx trace-completion-gate audit - --cost-attribute llm.cost.usd
```

It prints the audits as JSON on stdout and the problems as sentences on stderr. The exit status is 0 when every trace is complete, 1 when any trace is not or the input held no spans at all, and 2 when the input could not be read. The last two are kept apart so that a wrong path does not look like a broken trace.

This is not a substitute for the gate. The audit cannot see a span that was never exported, so background work that was dropped before it reached the file leaves a trace that looks whole. The gate is what makes that work impossible to lose quietly in the first place; the audit is what tells you whether the file in front of you can be trusted.

## Known limitations

**The gate cannot invent a span nobody reported.** It converts a silent undercount into a loud `TraceSealedError` at the moment the orphan arrives, and it makes the correct pattern checkable. Code that spawns background work without calling `expect` still loses that work; it just fails visibly instead of quietly.

**It is in process.** Work handed to another machine is only tracked if that machine reports its span back into this gate. A remote worker that dies before it starts is indistinguishable from one that is slow, and only a deadline bounds that.

**One clock per trace.** A child that starts before its parent is rejected as a timestamp error. That check is genuinely useful inside one process and will fire on real clock skew if you stamp spans on different machines. Stamp from one source, or pre normalise.

**Deadlines need something to drive them.** With no timers, an obligation deadline is only noticed when a span reports a timestamp past it or when you call `advanceTo`. A trace where nothing further happens and nobody polls stays in `draining` indefinitely.

**An aborted total is a lower bound.** Spans still open at `abort` contribute no cost, because an open span has no trustworthy cost to contribute. They are listed by id in `report.unfinished` and `complete` is false, but the number itself is short.

**Cost is an opaque number.** There are no units and no currency. Summing dollars into tokens is not detected.

**Every span is retained for the life of the trace.** This is sized for request scoped traces with tens or hundreds of spans, not for a long lived stream with hundreds of thousands.

**The audit reads OTLP shaped JSON and nothing else.** An OpenTelemetry SDK `ReadableSpan` keeps its ids behind `spanContext()` and its times as `[seconds, nanos]` pairs, so it has to be mapped to `traceId`, `spanId`, `parentSpanId` and nanosecond timestamps first. Span links are ignored, so work connected to the trace only by a link is not counted.

**`abandon` cannot rescue an expired obligation.** Once a deadline has passed, the obligation is settled as `unfulfilled` and stays that way. Allowing it to be relabelled as a deliberate decision would let a missed deadline be laundered into a complete report.

## Test

```bash
npm install
npm test   # 148 tests: the spawn window, obligation lifecycle, deadlines, abort, timestamps, seal handlers, the offline audit and its CLI
```

The naive rule is modelled inside the test suite and asserted to fail on the same event stream the gate handles correctly.

## License

MIT
