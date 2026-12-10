// Tests for how the trace engine (tracer.js) groups OpenClaw's events into
// traces: one trace per run, even when runs share a W3C traceId.

import { test } from "node:test";
import assert from "node:assert/strict";

import { createTraceEngine } from "./tracer.js";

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
