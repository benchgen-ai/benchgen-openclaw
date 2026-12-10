// Tests for how the trace engine (tracer.js) groups OpenClaw's events into
// traces: one trace per run, even when runs share a W3C traceId.

import { test } from "node:test";
import assert from "node:assert/strict";

import { createTraceEngine } from "./tracer.js";
import { beginTurnUsage, takeTurnUsage } from "./usage.js";

/** A @langfuse/tracing stand-in that records the observation tree. */
function fakeTracing() {
  const roots = [];
  const make = (name) => {
    const obs = {
      name,
      children: [],
      updates: [],
      otelSpan: { setAttribute() {} },
      update(attrs) {
        obs.updates.push(attrs);
      },
      end() {},
      setTraceIO() {},
      startObservation(childName, attrs, opts) {
        const child = make(childName);
        child.attrs = attrs;
        child.opts = opts;
        obs.children.push(child);
        return child;
      },
    };
    return obs;
  };
  const tracing = {
    startObservation(name) {
      const obs = make(name);
      roots.push(obs);
      return obs;
    },
  };
  return { roots, tracing };
}

const engineFor = (tracing) => createTraceEngine(tracing, { defer: () => {}, logger: { error() {} } });
const names = (obs) => obs.children.map((c) => c.name);

test("runs that share a traceId (cron, background completions) get a trace each", () => {
  const { roots, tracing } = fakeTracing();
  const engine = engineFor(tracing);
  const trace = { traceId: "gateway-wide" };
  const ops = { trace, channel: "cron", sessionKey: "agent:main:cron:ops", runId: "run-ops" };
  const planner = { trace, channel: "cron", sessionKey: "agent:main:cron:planner", runId: "run-planner" };

  engine.handle({ type: "run.started", ts: 1, ...ops });
  engine.handle({ type: "run.started", ts: 2, ...planner });
  engine.handle({ type: "tool.execution.started", ts: 3, ...ops, toolName: "exec", toolCallId: "t-ops" });
  engine.handle({ type: "tool.execution.started", ts: 4, ...planner, toolName: "read", toolCallId: "t-planner" });
  // model.usage carries no runId: it joins the run of its session.
  const { runId: _ops, ...opsNoRun } = ops;
  engine.handle({ type: "model.usage", ts: 5, ...opsNoRun, model: "sonnet", usage: { input: 10, output: 5 } });

  assert.equal(roots.length, 2);
  assert.deepEqual(names(roots[0]), ["exec", "sonnet"]);
  assert.deepEqual(names(roots[1]), ["read"]);
});

test("one run per traceId keys as before: every event of the turn under one root", () => {
  const { roots, tracing } = fakeTracing();
  const engine = engineFor(tracing);
  const turn = { trace: { traceId: "msg-1" }, channel: "telegram", sessionKey: "agent:main:telegram:group:1" };
  engine.handle({ type: "run.started", ts: 1, ...turn, runId: "r1" });
  engine.handle({ type: "context.assembled", ts: 2, ...turn, runId: "r1", messageCount: 3 });
  engine.handle({ type: "tool.execution.started", ts: 3, ...turn, runId: "r1", toolName: "exec", toolCallId: "t1" });
  engine.handle({ type: "model.usage", ts: 4, ...turn, model: "sonnet", usage: { input: 1 } });

  assert.equal(roots.length, 1);
  assert.deepEqual(names(roots[0]), ["context.assembled", "exec", "sonnet"]);
});

test("an event with neither a runId nor a known session joins the traceId's latest run", () => {
  const { roots, tracing } = fakeTracing();
  const engine = engineFor(tracing);
  const trace = { traceId: "t" };
  engine.handle({ type: "run.started", ts: 1, trace, runId: "a", sessionKey: "s-a" });
  engine.handle({ type: "run.started", ts: 2, trace, runId: "b", sessionKey: "s-b" });
  engine.handle({ type: "model.usage", ts: 3, trace, model: "m", usage: {} });
  assert.equal(roots.length, 2);
  assert.deepEqual(names(roots[0]), []);
  assert.deepEqual(names(roots[1]), ["m"]);
});

test("a tool the reaper ends keeps the end it reported, not the sweep time", () => {
  let clock = 0;
  const ends = [];
  const { tracing } = fakeTracing();
  const wrap = (obs) => {
    const start = obs.startObservation.bind(obs);
    obs.startObservation = (name, ...rest) => {
      const child = wrap(start(name, ...rest));
      child.end = (at) => ends.push([name, at?.getTime?.()]);
      return child;
    };
    return obs;
  };
  const root = tracing.startObservation;
  tracing.startObservation = (name, ...rest) => wrap(root(name, ...rest));
  const engine = createTraceEngine(tracing, { defer: () => {}, logger: { error() {} }, now: () => clock });
  // A cron trigger: its exec completes in a second, but no run.completed follows.
  const trigger = { trace: { traceId: "t" }, runId: "cron-trigger:1", sessionKey: "agent:main:cron:1:trigger" };
  engine.handle({ type: "tool.execution.started", ts: 1_000, ...trigger, toolName: "exec", toolCallId: "x" });
  engine.handle({ type: "tool.execution.completed", ts: 2_000, ...trigger, toolName: "exec", toolCallId: "x", durationMs: 1_000 });
  clock = 6 * 60_000;
  engine.sweep(clock);
  assert.deepEqual(ends, [["exec", 2_000]]);
});

// 8 Dec 2026 (weekly L1): the router learns from which model failed and which answered.
test("a failed call and a fallback: the trace says which model was asked, which answered and why", async () => {
  const { roots, tracing } = fakeTracing();
  const engine = engineFor(tracing);
  const turn = { trace: { traceId: "msg-9" }, channel: "telegram", sessionKey: "agent:main:telegram:group:1", runId: "r9" };
  engine.handle({ type: "run.started", ts: 1, ...turn });
  engine.handle({ type: "model.call.started", ts: 2, ...turn, provider: "litellm", model: "nanbeige" });
  engine.handle({ type: "model.call.error", ts: 3, ...turn, provider: "litellm", model: "nanbeige", errorCategory: "Error", failureKind: "timeout" });
  engine.handle({ type: "model.failover", ts: 4, trace: turn.trace, sessionKey: turn.sessionKey, fromModel: "nanbeige", toModel: "sonnet", reason: "timeout" });
  engine.handle({ type: "run.completed", ts: 5, ...turn, outcome: "completed" });
  engine.handle({ type: "model.usage", ts: 6, ...turn, model: "sonnet", usage: { input: 10, output: 5 } });
  await engine.flushAll(); // the deferred finalization (defer is a no-op here)

  assert.equal(roots.length, 1);
  assert.deepEqual(names(roots[0]), ["model.call.error", "model.failover", "sonnet"]);
  const meta = Object.assign({}, ...roots[0].updates.map((u) => u?.metadata ?? {}));
  assert.equal(meta.modelAsked, "nanbeige");
  assert.equal(meta.modelAnswered, "sonnet");
  assert.equal(meta.modelsTried, "nanbeige,sonnet");
  assert.equal(meta.modelErrors, 1);
  assert.equal(meta.modelErrorKinds, "timeout");
  assert.equal(meta.fellBack, true);
  assert.equal(meta.fallbackReason, "timeout");
});

test("a plain turn says only which model was asked and answered", async () => {
  const { roots, tracing } = fakeTracing();
  const engine = engineFor(tracing);
  const turn = { trace: { traceId: "msg-10" }, channel: "telegram", sessionKey: "agent:pm:telegram:group:1", runId: "r10" };
  engine.handle({ type: "run.started", ts: 1, ...turn, model: "nanbeige" });
  engine.handle({ type: "run.completed", ts: 2, ...turn, outcome: "completed" });
  engine.handle({ type: "model.usage", ts: 3, ...turn, model: "nanbeige", usage: { input: 1 } });
  await engine.flushAll(); // the deferred finalization (defer is a no-op here)
  const meta = Object.assign({}, ...roots[0].updates.map((u) => u?.metadata ?? {}));
  assert.deepEqual(
    Object.fromEntries(Object.entries(meta).filter(([k]) => k.startsWith("model") || k === "fellBack")),
    { modelAsked: "nanbeige", modelAnswered: "nanbeige" },
  );
});

test("the answering model comes from the completed call when usage arrives after finalization", async () => {
  const { roots, tracing } = fakeTracing();
  const engine = engineFor(tracing);
  const turn = { trace: { traceId: "msg-11" }, channel: "cron", sessionKey: "agent:email:cron:x", runId: "r11" };
  engine.handle({ type: "run.started", ts: 1, ...turn });
  engine.handle({ type: "model.call.started", ts: 2, ...turn, model: "nanbeige" });
  engine.handle({ type: "model.call.completed", ts: 3, ...turn, model: "nanbeige" });
  engine.handle({ type: "run.completed", ts: 4, ...turn, outcome: "completed" });
  await engine.flushAll();
  const meta = Object.assign({}, ...roots[0].updates.map((u) => u?.metadata ?? {}));
  assert.equal(meta.modelAnswered, "nanbeige");
  assert.equal(meta.fellBack, undefined);
});

test("a run with no model (a job's trigger) is named trigger; a channel run keeps its name", async () => {
  const { roots, tracing } = fakeTracing();
  const engine = engineFor(tracing);
  const trig = { trace: { traceId: "cron-1" }, sessionKey: "agent:email:cron:x", runId: "r12" };
  engine.handle({ type: "run.started", ts: 1, ...trig });
  engine.handle({ type: "tool.execution.started", ts: 2, ...trig, toolName: "exec", toolCallId: "t1" });
  engine.handle({ type: "run.completed", ts: 3, ...trig, outcome: "completed" });
  await engine.flushAll();
  assert.equal(roots[0].updates.some((u) => u?.name === "trigger"), true);
});

test("a usage that comes just after the run ends gives one generation, not a twin without tokens", async () => {
  const { roots, tracing } = fakeTracing();
  let release;
  const engine = createTraceEngine(tracing, {
    defer: (fn) => fn(),
    logger: { error() {} },
    resolveContent: async () => ({ input: "q", output: "a" }),
    wait: () => new Promise((r) => { release = r; }),
  });
  const turn = { trace: { traceId: "late" }, sessionKey: "agent:email:cron:x", runId: "r1" };
  engine.handle({ type: "run.started", ts: 1, ...turn, model: "nanbeige", provider: "litellm" });
  engine.handle({ type: "run.completed", ts: 2, ...turn, outcome: "completed" });
  await new Promise((r) => setImmediate(r));
  assert.equal(typeof release, "function", "finalization waits for a late usage");
  engine.handle({ type: "model.usage", ts: 3, trace: turn.trace, sessionKey: turn.sessionKey, model: "nanbeige", usage: { input: 10, output: 2 }, costUsd: 0 });
  release();
  await new Promise((r) => setImmediate(r));
  await engine.flushAll();
  const gens = roots[0].children.filter((c) => c.opts?.asType === "generation");
  assert.equal(gens.length, 1);
  assert.equal(gens[0].attrs.costDetails, undefined, "a zero cost from OpenClaw is not sent");
});

test("a run whose usage never comes still gets its generation after the wait", async () => {
  const { roots, tracing } = fakeTracing();
  const engine = createTraceEngine(tracing, {
    defer: (fn) => fn(),
    logger: { error() {} },
    resolveContent: async () => ({ input: "q", output: "a" }),
    wait: async () => {},
  });
  const turn = { trace: { traceId: "nouse" }, sessionKey: "agent:main:x", runId: "r1" };
  engine.handle({ type: "run.started", ts: 1, ...turn, model: "local", provider: "litellm" });
  engine.handle({ type: "run.completed", ts: 2, ...turn, outcome: "completed" });
  await engine.flushAll();
  const gens = roots[0].children.filter((c) => c.opts?.asType === "generation");
  assert.equal(gens.length, 1);
  assert.equal(gens[0].attrs.metadata.usageReported, false);
});

test("a run that ends without model.usage keeps the tokens of its calls", async () => {
  const { roots, tracing } = fakeTracing();
  const engine = createTraceEngine(tracing, {
    defer: (fn) => fn(),
    logger: { error() {} },
    resolveContent: async () => ({ input: "q", output: "a" }),
    wait: async () => {},
  });
  const turn = { trace: { traceId: "aborted" }, sessionKey: "agent:smm:subagent:x", runId: "r1" };
  engine.handle({ type: "run.started", ts: 1, ...turn, model: "nanbeige", provider: "litellm" });
  engine.handle({ type: "model.call.started", ts: 2, ...turn, model: "nanbeige" });
  engine.handle({ type: "model.call.completed", ts: 3, ...turn, model: "nanbeige", usage: { input: 1000, output: 50 } });
  engine.handle({ type: "model.call.completed", ts: 4, ...turn, model: "nanbeige", usage: { input: 200, output: 5, cacheRead: 900 } });
  engine.handle({ type: "model.call.error", ts: 5, ...turn, model: "nanbeige", failureKind: "aborted", usage: { input: 300 } });
  engine.handle({ type: "run.completed", ts: 6, ...turn, outcome: "aborted" });
  await engine.flushAll();
  const gens = roots[0].children.filter((c) => c.opts?.asType === "generation");
  assert.equal(gens.length, 1);
  assert.deepEqual(gens[0].attrs.usageDetails, { input: 1500, output: 55, cache_read: 900, cache_write: 0, total: 2455 });
  assert.equal(gens[0].attrs.metadata.usageReported, "calls");
  assert.equal(gens[0].attrs.metadata.modelCalls, 3);
});

test("when model.usage comes, the call tokens are not added a second time", async () => {
  const { roots, tracing } = fakeTracing();
  const engine = createTraceEngine(tracing, {
    defer: (fn) => fn(),
    logger: { error() {} },
    resolveContent: async () => ({ input: "q", output: "a" }),
    wait: async () => {},
  });
  const turn = { trace: { traceId: "normal" }, sessionKey: "agent:email:cron:x", runId: "r1" };
  engine.handle({ type: "run.started", ts: 1, ...turn, model: "nanbeige", provider: "litellm" });
  engine.handle({ type: "model.call.completed", ts: 2, ...turn, model: "nanbeige", usage: { input: 10, output: 2 } });
  engine.handle({ type: "model.usage", ts: 3, trace: turn.trace, sessionKey: turn.sessionKey, model: "nanbeige", usage: { input: 10, output: 2 } });
  engine.handle({ type: "run.completed", ts: 4, ...turn, outcome: "completed" });
  await engine.flushAll();
  const gens = roots[0].children.filter((c) => c.opts?.asType === "generation");
  assert.equal(gens.length, 1);
  assert.equal(gens[0].attrs.usageDetails.input, 10);
});

test("a killed run with no transcript still records its call tokens", async () => {
  const { roots, tracing } = fakeTracing();
  const engine = createTraceEngine(tracing, { defer: (fn) => fn(), logger: { error() {} }, wait: async () => {} });
  const turn = { trace: { traceId: "killed" }, sessionKey: "agent:main:x", runId: "r1" };
  engine.handle({ type: "run.started", ts: 1, ...turn, model: "sonnet", provider: "litellm" });
  engine.handle({ type: "model.call.completed", ts: 2, ...turn, model: "sonnet", usage: { input: 5, output: 1 } });
  await engine.flushAll();
  const gens = roots[0].children.filter((c) => c.opts?.asType === "generation");
  assert.equal(gens.length, 1);
  assert.equal(gens[0].attrs.usageDetails.input, 5);
});

// --- Tokens from the model calls when model.usage is missing or short (0.8.10) ----------------

function callsEngine() {
  const { roots, tracing } = fakeTracing();
  const engine = createTraceEngine(tracing, {
    defer: (fn) => fn(),
    logger: { error() {} },
    resolveContent: async () => ({ input: "q", output: "a" }),
    wait: async () => {},
  });
  const gens = () => roots.flatMap((r) => [...r.children]).filter((c) => c.opts?.asType === "generation");
  return { engine, gens };
}
const call = (turn, ts, usage, type = "model.call.completed") => ({ type, ts, ...turn, model: "m", usage });

test("B: a run that times out without model.usage keeps its call tokens", async () => {
  const { engine, gens } = callsEngine();
  const turn = { trace: { traceId: "timeout" }, sessionKey: "agent:main:cron:x", runId: "r1" };
  engine.handle({ type: "run.started", ts: 1, ...turn, model: "m" });
  engine.handle(call(turn, 2, { input: 400, output: 20 }));
  engine.handle({ type: "model.call.started", ts: 3, ...turn, model: "m" });
  engine.handle({ type: "run.completed", ts: 4, ...turn, outcome: "timed_out" });
  await engine.flushAll();
  assert.equal(gens().length, 1);
  assert.equal(gens()[0].attrs.usageDetails.total, 420);
  assert.equal(gens()[0].attrs.metadata.usageReported, "calls");
});

test("C: a startup run, which never sends model.usage, keeps its call tokens", async () => {
  const { engine, gens } = callsEngine();
  const turn = { trace: { traceId: "boot" }, sessionKey: "agent:main:boot:boot-1", runId: "r1" };
  engine.handle({ type: "run.started", ts: 1, ...turn, model: "m" });
  engine.handle(call(turn, 2, { input: 60000, output: 300, cacheRead: 0 }));
  engine.handle(call(turn, 3, { input: 1000, output: 100, cacheRead: 59000 }));
  engine.handle({ type: "run.completed", ts: 4, ...turn, outcome: "completed" });
  await engine.flushAll();
  assert.deepEqual(gens()[0].attrs.usageDetails, { input: 61000, output: 400, cache_read: 59000, cache_write: 0, total: 120400 });
});

test("D: after a compaction model.usage reports a fraction of the run: the calls' sum is used", async () => {
  const { engine, gens } = callsEngine();
  const turn = { trace: { traceId: "compacted" }, sessionKey: "agent:main:x", runId: "r1" };
  engine.handle({ type: "run.started", ts: 1, ...turn, model: "m" });
  for (let i = 0; i < 10; i += 1) engine.handle(call(turn, 2 + i, { input: 1000, output: 100, cacheRead: 9000, cacheWrite: 900 }));
  engine.handle({ type: "model.usage", ts: 20, trace: turn.trace, sessionKey: turn.sessionKey, model: "m",
    usage: { input: 1000, output: 100, cacheRead: 9000, cacheWrite: 900, total: 11000 }, costUsd: 0.5 });
  engine.handle({ type: "run.completed", ts: 21, ...turn, outcome: "completed" });
  await engine.flushAll();
  assert.equal(gens().length, 1);
  const g = gens()[0].attrs;
  assert.deepEqual(g.usageDetails, { input: 10000, output: 1000, cache_read: 90000, cache_write: 9000, total: 110000 });
  assert.equal(g.metadata.usageReported, "calls");
  assert.equal(g.metadata.modelCalls, 10);
  assert.equal(g.metadata.runReportedTokens, 11000);
  assert.equal(g.costDetails, undefined, "OpenClaw's cost belongs to the smaller figure");
});

test("a normal run keeps exactly what model.usage reports, cost included, nothing doubled", async () => {
  const { engine, gens } = callsEngine();
  const turn = { trace: { traceId: "normal2" }, sessionKey: "agent:email:x", runId: "r1" };
  engine.handle({ type: "run.started", ts: 1, ...turn, model: "m" });
  engine.handle(call(turn, 2, { input: 100, output: 10, cacheRead: 900 }));
  engine.handle(call(turn, 3, { input: 50, output: 5, cacheRead: 950 }));
  const reported = { input: 150, output: 15, cacheRead: 1850, cacheWrite: 0, total: 2015 };
  engine.handle({ type: "model.usage", ts: 4, trace: turn.trace, sessionKey: turn.sessionKey, model: "m", usage: reported, costUsd: 0.25 });
  engine.handle({ type: "run.completed", ts: 5, ...turn, outcome: "completed" });
  await engine.flushAll();
  assert.equal(gens().length, 1);
  const g = gens()[0].attrs;
  assert.deepEqual(g.usageDetails, { input: 150, output: 15, cache_read: 1850, cache_write: 0, total: 2015 });
  assert.equal(g.metadata.usageReported, undefined);
  assert.deepEqual(g.costDetails, { totalCost: 0.25 });
});

test("calls a little above model.usage (under 1%) do not replace it", async () => {
  const { engine, gens } = callsEngine();
  const turn = { trace: { traceId: "near" }, sessionKey: "agent:email:y", runId: "r1" };
  engine.handle({ type: "run.started", ts: 1, ...turn, model: "m" });
  engine.handle(call(turn, 2, { input: 1005, output: 0 }));
  engine.handle({ type: "model.usage", ts: 3, trace: turn.trace, sessionKey: turn.sessionKey, model: "m", usage: { input: 1000, output: 0, total: 1000 } });
  await engine.flushAll();
  assert.equal(gens()[0].attrs.usageDetails.total, 1000);
});

test("the relay's turn.usage follows the same rule", () => {
  const { engine } = callsEngine();
  const turn = { trace: { traceId: "relay" }, sessionKey: "agent:main:relay:1", runId: "r1" };
  // compaction: the calls win, cost is left for Benchgen to price
  beginTurnUsage(turn.sessionKey);
  engine.handle(call(turn, 1, { input: 1000, output: 100, cacheRead: 5000 }));
  engine.handle(call(turn, 2, { input: 1000, output: 100, cacheRead: 5000 }));
  engine.handle({ type: "model.usage", ts: 3, trace: turn.trace, sessionKey: turn.sessionKey, model: "m", usage: { input: 1000, output: 100, cacheRead: 5000, total: 6100 }, costUsd: 0.1 });
  const u = takeTurnUsage(turn.sessionKey);
  assert.deepEqual(u, { calls: 2, inputTokens: 2000, outputTokens: 200, totalTokens: 12200, cacheReadTokens: 10000, costUsd: null, model: "m", usageSource: "calls" });
  // cancelled: no model.usage at all
  beginTurnUsage(turn.sessionKey);
  engine.handle(call(turn, 4, { input: 300, output: 3 }, "model.call.error"));
  assert.equal(takeTurnUsage(turn.sessionKey).totalTokens, 303);
  // normal: exactly as before, no internal field in the frame
  beginTurnUsage(turn.sessionKey);
  engine.handle(call(turn, 5, { input: 10, output: 2 }));
  engine.handle({ type: "model.usage", ts: 6, trace: turn.trace, sessionKey: turn.sessionKey, model: "m", usage: { input: 10, output: 2, total: 12 }, costUsd: 0 });
  assert.deepEqual(takeTurnUsage(turn.sessionKey), { calls: 1, inputTokens: 10, outputTokens: 2, totalTokens: 12, cacheReadTokens: 0, costUsd: 0, model: "m" });
});
