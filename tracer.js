// Stateful engine: turns OpenClaw's diagnostic event stream into one nested
// Langfuse trace per turn.
//
// Why this exists: OpenClaw emits a rich event stream — run.*, model.call.*,
// tool.execution.*, context.assembled, model.usage — and stamps a W3C `trace`
// context ({ traceId, spanId, parentSpanId }) on every event. The old bridge
// ignored it and made each `model.usage` its own flat root trace, so tool calls
// and RAG retrievals (which happen between model calls) never appeared: a
// generation said "I'll look it up", then the next generation's input already
// contained the retrieved context, with no visible step.
//
// Grouping key — the W3C traceId. Captured from a live run, one webchat turn's
// span hierarchy looks like:
//
//   <message scope>                         (parent=None)   ← shared trace root "D"
//   └─ harness.run                          (parent=D)
//      ├─ run                               (parent=harness)
//      │  ├─ context.assembled              (parent=run)
//      │  └─ model.call                     (parent=run)
//      └─ model.usage                       (parent=harness) ← sibling of run, NOT under it
//
// Every event of the turn shares one traceId, but the span *parent* chain is
// inconsistent (model.usage hangs off the harness, tools/context hang off the
// run). So we don't try to reconstruct that internal chain. Instead we create
// one Langfuse root per W3C traceId and hang the interesting observations under
// it — flat:
//
//   <turn> (agent)                          one per W3C traceId
//   ├─ context.assembled (span)
//   ├─ <model> (generation)                 from model.usage: tokens + cost + IO
//   ├─ <tool> (tool | retriever)            from tool.execution.* — retriever for RAG
//   └─ <model> (generation)
//
// One traceId is not always one turn: runs OpenClaw starts on its own (cron
// jobs, background command completions, heartbeats) inherit the gateway's
// active trace context, so hours of unrelated runs share it. A root is
// therefore one run inside a traceId (`<traceId>|<runId>`). Events without a
// runId (model.usage, model.call.*) join the run active in their session, else
// the traceId's latest run; a turn with one run per traceId keys exactly as
// before.
//
// The SDK gives no way to set a span's own id, so children are created via
// `root.startObservation(...)` (Langfuse-generated ids); OpenClaw's traceId is
// the only correlation key we need. Tool start/terminal pairs match on
// toolCallId. Every handler is best-effort and never throws into the bus.

import { addCall, callsWin, recordCallUsage, recordModelUsage } from "./usage.js";

const num0 = (v) => (typeof v === "number" && Number.isFinite(v) ? v : 0);
import {
  compact,
  setTraceFields,
  setTraceAgent,
  setTraceUser,
  agentIdOf,
  channelTags,
  classifyToolType,
  usageDetails,
  toDate,
  toolAttributes,
  runAttributes,
  contextAttributes,
  contextSummary,
  errorAttributes,
  failoverAttributes,
  modelOutcome,
} from "./mapping.js";

const DEFAULT_TTL_MS = 5 * 60_000; // end observations idle longer than this
const DEFAULT_MAX_ENTRIES = 5000; // hard cap on live observations (leak backstop)

/** Session id helper: prefer sessionId, fall back to sessionKey. */
function sessionOf(evt) {
  return evt?.sessionId ?? evt?.sessionKey;
}

/**
 * Create a trace engine. `tracing` is the injected @langfuse/tracing surface
 * ({ startObservation }); options carry the best-effort transcript resolvers and
 * tuning knobs. Returns { handle, sweep, flushAll }.
 */
export function createTraceEngine(tracing, opts = {}) {
  const {
    logger,
    resolveContent, // (evt) -> Promise<{ input, output, sessionInput } | null>
    resolveToolIO, // (evt) -> Promise<{ [toolCallId]: { name, input, output, isError } } | null>
    now = () => Date.now(),
    ttlMs = DEFAULT_TTL_MS,
    maxEntries = DEFAULT_MAX_ENTRIES,
    // Schedules trace finalization to run after the synchronous event burst, so
    // the per-session trajectory (which carries prompt/response + tool I/O) has
    // been written. Injectable for tests; defaults to setImmediate.
    defer = (fn) => setImmediate(fn),
    // (sessionKey) -> { id, name, conversationId } | null: who is chatting, from
    // the chat bridge. Optional; without it traces carry the agent id only.
    resolveSender = () => null,
    // How long finalization waits for a late model.usage before it builds a generation without
    // tokens. 8 Dec 2026: usage came 113 ms after run.completed, and a third of the generations
    // were such twins with no tokens. Injectable for tests.
    usageGraceMs = 1500,
    wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms).unref?.()),
  } = opts;

  /** The Benchgen user behind a chat run, or null for every other run. */
  function senderOf(evt) {
    if (evt?.channel !== "benchgen") return null;
    try {
      return resolveSender(evt.sessionKey) ?? null;
    } catch {
      return null;
    }
  }

  // Live observation registry + lookup indexes. An Entry is:
  //   { obs, kind, traceId, keys:[], lastMs, ended }
  const live = new Set();
  const roots = new Map(); // root key (`<traceId>|<runId>`, or the traceId alone) -> root Entry
  const byKey = new Map(); // toolCallId|callId -> child Entry (start↔terminal match)
  const runOfSession = new Map(); // `<traceId>|<sessionKey or sessionId>` -> root key of its run
  const latestRun = new Map(); // traceId -> root key of the run seen last

  /** The root key an event belongs to, or null when it carries no traceId. */
  function rootKeyOf(evt) {
    const tid = evt?.trace?.traceId;
    if (!tid) return null;
    const session = evt.sessionKey ?? evt.sessionId;
    if (evt.runId) {
      const key = `${tid}|${evt.runId}`;
      if (session) runOfSession.set(`${tid}|${session}`, key);
      latestRun.set(tid, key);
      return key;
    }
    return (session && runOfSession.get(`${tid}|${session}`)) ?? latestRun.get(tid) ?? tid;
  }

  function touch(entry) {
    entry.lastMs = now();
    return entry;
  }

  function register(entry, keys = []) {
    live.add(entry);
    for (const k of keys) {
      if (k) {
        entry.keys.push(k);
        byKey.set(k, entry);
      }
    }
    if (live.size > maxEntries) evictOldest();
    return entry;
  }

  function forget(entry) {
    live.delete(entry);
    for (const k of entry.keys) if (byKey.get(k) === entry) byKey.delete(k);
    if (entry.rootKey && roots.get(entry.rootKey) === entry) {
      roots.delete(entry.rootKey);
      for (const index of [runOfSession, latestRun]) {
        for (const [k, v] of index) if (v === entry.rootKey) index.delete(k);
      }
    }
  }

  /**
   * End an observation once. By default it is dropped from the indexes; pass
   * `keep` to end the OTel span (fixing its duration) while leaving the entry
   * registered, so late-arriving events for the same trace still resolve it as a
   * parent. Kept entries are forgotten later by the reaper.
   */
  function endEntry(entry, endTimeMs, keep = false) {
    if (!entry || entry.ended) return;
    entry.ended = true;
    try {
      entry.obs.end(toDate(endTimeMs));
    } catch {
      // best-effort; never throw into the bus
    }
    if (!keep) forget(entry);
  }

  function evictOldest() {
    let oldest = null;
    for (const e of live) if (!oldest || e.lastMs < oldest.lastMs) oldest = e;
    if (oldest) endEntry(oldest, now());
  }

  /**
   * Get-or-create the per-turn root observation, keyed by the event's W3C
   * traceId and run (rootKeyOf). Returns null when the event carries no traceId (caller then makes a
   * standalone root). Refreshes name/session when a later event supplies a better
   * channel/session than whatever created the root.
   */
  function ensureRoot(evt) {
    const tid = evt?.trace?.traceId;
    const key = rootKeyOf(evt);
    if (!key) return null;
    const existing = roots.get(key);
    if (existing) {
      maybeRefreshRoot(existing, evt);
      return touch(existing);
    }
    const name = evt.channel ?? "openclaw run";
    const obs = tracing.startObservation(
      name,
      runAttributes(evt),
      compact({ asType: "agent", startTime: toDate(evt.ts) }),
    );
    setTraceFields(obs, name, sessionOf(evt));
    setTraceAgent(obs, agentIdOf(evt), channelTags(evt));
    const sender = senderOf(evt);
    if (sender) {
      // Chat turn: the trace belongs to the person, and its session is the
      // Benchgen conversation, not the gateway's internal session key.
      setTraceUser(obs, sender);
      if (sender.conversationId) setTraceFields(obs, undefined, sender.conversationId);
    }
    const entry = {
      obs,
      kind: "root",
      traceId: tid,
      rootKey: key,
      named: Boolean(evt.channel),
      channel: evt.channel,
      sessioned: Boolean(sessionOf(evt)),
      // Like `named`/`sessioned`: events vary in what they carry, so the agent id
      // may only turn up on a later one, and this records whether it landed.
      agented: Boolean(agentIdOf(evt)),
      // Identity used to locate the session trajectory during finalization.
      // runId lets the resolver pick THIS turn's transcript entry instead of
      // whichever happens to be last-written (older turns can still be
      // in-flight/mid-write when this turn finalizes).
      ctx: { sessionId: evt.sessionId, sessionKey: evt.sessionKey, agentId: agentIdOf(evt), runId: evt.runId },
      children: new Set(),
      runCompleted: false,
      ioSet: false,
      // Whether this turn produced a usage-backed generation. When it did not,
      // finalization synthesizes one, so a run whose provider reports no token
      // counts still shows its prompt and response.
      sawUsage: false,
      // Tokens of each model call of the turn (model.call.completed / .error carry them), summed.
      // model.usage comes only when a run ends normally: an aborted, killed or timed-out run never
      // sends it, and its tokens would be lost.
      callUsage: undefined,
      // Model/provider as carried by any event of this turn (model.call.*,
      // model.usage); names the synthesized generation.
      model: undefined,
      provider: undefined,
      // The model story of the turn (modelOutcome): every model tried in order, the one that answered,
      // the kinds of failed calls, the fallbacks.
      modelsTried: [],
      modelAnswered: undefined,
      modelErrors: [],
      failovers: [],
      startMs: evt.ts,
      finalizeScheduled: false,
      endMs: undefined,
      keys: [],
      lastMs: now(),
      ended: false,
    };
    noteModel(entry, evt.model);
    register(entry);
    roots.set(key, entry);
    return entry;
  }

  /** Fill in the root's name/session/ctx once an event carries them (events vary). */
  function maybeRefreshRoot(root, evt) {
    if (root.ended) return;
    let retag = false;
    if (!root.named && evt.channel) {
      try {
        root.obs.update({ name: evt.channel });
        setTraceFields(root.obs, evt.channel, undefined);
      } catch {
        /* best-effort */
      }
      root.named = true;
      root.channel = evt.channel;
      retag = true; // the channel may imply a tag (chat), and it arrived late
    }
    if (!root.agented && agentIdOf(evt)) {
      root.agented = true;
      retag = true;
    }
    if (retag) {
      // Tags are one attribute and setting replaces, so always write the full
      // list: agent tag + whatever the channel implies.
      setTraceAgent(root.obs, root.ctx.agentId ?? agentIdOf(evt), channelTags({ channel: root.channel }));
      // The channel (and with it the user) can arrive on a later event, and
      // setTraceAgent just rewrote user.id to the agent id: put the person back.
      const sender = senderOf({ channel: root.channel, sessionKey: evt.sessionKey ?? root.ctx.sessionKey });
      if (sender) {
        setTraceUser(root.obs, sender);
        if (sender.conversationId) setTraceFields(root.obs, undefined, sender.conversationId);
        root.sessioned = true;
      }
    }
    if (!root.sessioned && sessionOf(evt)) {
      setTraceFields(root.obs, undefined, sessionOf(evt));
      root.sessioned = true;
    }
    root.ctx.sessionId ??= evt.sessionId;
    root.ctx.sessionKey ??= evt.sessionKey;
    root.ctx.agentId ??= agentIdOf(evt);
    root.ctx.runId ??= evt.runId;
    root.model ??= evt.model;
    root.provider ??= evt.provider;
    noteModel(root, evt.model);
  }

  function noteModel(root, model) {
    if (root && model && !root.modelsTried.includes(model)) root.modelsTried.push(model);
  }

  /** Write the turn's model story into the trace's metadata; best-effort. */
  function writeModelOutcome(root) {
    const outcome = modelOutcome(root);
    if (Object.keys(outcome).length === 0) {
      // No model at all: a job's trigger script ran and decided not to wake the agent. On Ubraine
      // these were 2700 of 2830 traces in three days (8 Dec 2026) and buried the real ones; named
      // "trigger" they stay (a failing trigger is still visible) and filter out in one click.
      if (!root.named) {
        try {
          root.obs.update({ name: "trigger", metadata: { modelCalls: 0 } });
          setTraceFields(root.obs, "trigger", undefined);
        } catch {
          /* best-effort */
        }
      }
      return;
    }
    try {
      root.obs.update({ metadata: outcome });
    } catch {
      /* best-effort */
    }
  }

  /**
   * Create a child observation under the turn root (or a session-tagged
   * standalone root when the event has no traceId). `extraKeys` index it so a
   * later terminal event can find and finish it.
   */
  function createChild(evt, root, { name, asType, attributes, startMs }, extraKeys = []) {
    const optsObj = compact({ asType, startTime: toDate(startMs ?? evt.ts) });
    const obs = root
      ? root.obs.startObservation(name, attributes, optsObj)
      : tracing.startObservation(name, attributes, optsObj);
    if (!root) setTraceFields(obs, evt.channel ?? "openclaw", sessionOf(evt));
    const entry = {
      obs,
      kind: asType,
      traceId: evt?.trace?.traceId,
      keys: [],
      lastMs: now(),
      ended: false,
    };
    register(entry, extraKeys);
    if (root?.children) root.children.add(entry);
    return entry;
  }

  /** Build a minimal event for the transcript resolvers from a root's identity. */
  function probe(root) {
    return {
      sessionId: root.ctx.sessionId,
      sessionKey: root.ctx.sessionKey,
      agentId: root.ctx.agentId,
      runId: root.ctx.runId,
    };
  }

  /** Set the root's trace-level input/output from resolved turn content (once).
   * Uses this turn's prompt/response (content.input/output), not sessionInput —
   * each trace is a single turn, so the first-ever session prompt is wrong here. */
  function setRootIO(root, content) {
    if (!root || root.ended || root.ioSet || !content) return;
    const io = compact({ input: content.input, output: content.output });
    if (Object.keys(io).length === 0) return;
    try {
      if (typeof root.obs.setTraceIO === "function") root.obs.setTraceIO(io);
      // Input alone: the reply is not in the transcript yet, so finalization
      // sets the pair again instead of the trace keeping no reply.
      if (io.output !== undefined) root.ioSet = true;
    } catch {
      /* best-effort */
    }
  }

  /** Look up one tool's args/result from the trajectory; never throws. */
  async function toolIOFor(probeEvt, toolCallId) {
    if (!toolCallId || typeof resolveToolIO !== "function") return undefined;
    try {
      const io = await resolveToolIO(probeEvt);
      return io?.[toolCallId];
    } catch {
      return undefined;
    }
  }

  /** Patch a tool/retriever observation with its resolved I/O (best-effort). */
  function applyToolIO(entry, io) {
    if (!io) return;
    try {
      entry.obs.update(
        compact({ input: io.input, output: io.output, level: io.isError ? "ERROR" : undefined }),
      );
    } catch {
      /* best-effort */
    }
  }

  /**
   * Enrich a trace's still-open tool/retriever children from the trajectory and
   * end them. Called once the trajectory is known written (model.usage time /
   * finalization) — NOT at tool-terminal time, when the model is still mid-turn
   * and the result has not been flushed yet.
   */
  async function enrichAndEndTools(root) {
    if (!root) return;
    for (const child of [...root.children]) {
      if (child.ended || (child.kind !== "tool" && child.kind !== "retriever")) continue;
      const io = await toolIOFor(probe(root), child.toolCallId);
      applyToolIO(child, io);
      endEntry(child, child.completedMs ?? root.endMs ?? now());
    }
  }

  /**
   * Finalize a completed trace: set root IO, enrich+end any still-open tools, and
   * end the root span — but KEEP the entry registered (keep=true). The turn's
   * tool/context events are async-queued and can arrive *after* run.completed and
   * model.usage; if we forgot the root here they would spawn a second, orphan
   * trace. The reaper forgets the entry once it finally goes idle.
   *
   * Guarded by `root.finalizing` since transcript reads are now async (the
   * storage-neutral SDK surface / legacy file read both await I/O): a second
   * caller (e.g. the reaper) could otherwise race an in-flight finalize for the
   * same root.
   */
  async function finalizeTrace(root, { flushing = false } = {}) {
    if (!root || root.ended || root.finalizing) return;
    root.finalizing = true;
    let content;
    if (typeof resolveContent === "function") {
      try {
        content = await resolveContent(probe(root));
      } catch {
        content = undefined;
      }
    }
    if (root.ended) return; // ended by another path while we were awaiting
    if (!flushing && !root.sawUsage && usageGraceMs > 0 && (content?.input || content?.output || root.callUsage)) {
      await wait(usageGraceMs); // model.usage may still be on its way
      if (root.ended) return;
    }
    setRootIO(root, content);
    synthesizeGeneration(root, content);
    if (!root.modelAnswered && !root.sawUsage && root.model && content) root.modelAnswered = root.model;
    writeModelOutcome(root);
    await enrichAndEndTools(root);
    endEntry(root, root.endMs ?? now(), true);
  }

  /**
   * Add the turn's generation when `model.usage` never arrived.
   *
   * The host only emits that event when the run reports a non-zero token
   * counter, so a provider that returns no usage (a gateway that drops it, a
   * local model) silently costs the trace its entire prompt/response pair —
   * the trace keeps its tools and its structure and says nothing about what was
   * asked or answered. Missing token counts should cost the numbers, not the
   * conversation: build the generation from the transcript content and leave
   * usage/cost off it, so a span with no `usageDetails` reads as "unknown",
   * which is the truth. When the turn's model calls reported tokens (an aborted
   * or killed run sends model.call.* but never model.usage), their sum is the
   * generation's usage, marked usageReported "calls".
   */
  function synthesizeGeneration(root, content) {
    if (!root || root.ended || root.sawUsage) return;
    const io = compact({ input: content?.input, output: content?.output });
    const calls = root.callUsage;
    if (Object.keys(io).length === 0 && !calls) return;
    const endMs = root.endMs ?? now();
    try {
      const entry = createChild(
        { ts: endMs, trace: { traceId: root.traceId } },
        root,
        {
          name: root.model ?? "model",
          asType: "generation",
          attributes: compact({
            ...io,
            model: root.model,
            usageDetails: calls ? usageDetails(calls) : undefined,
            metadata: compact({
              provider: root.provider,
              // "calls": summed from the turn's model calls because model.usage never came.
              usageReported: calls ? "calls" : false,
              modelCalls: calls?.calls,
            }),
          }),
          startMs: root.startMs ?? endMs,
        },
      );
      endEntry(entry, endMs);
    } catch {
      /* best-effort; a missing generation must never break finalization */
    }
  }

  // --- event handlers --------------------------------------------------------

  function onRunStarted(evt) {
    ensureRoot(evt); // anchor the turn root; children attach to it
  }

  function onRunCompleted(evt) {
    const root = ensureRoot(evt);
    if (!root) return;
    root.runCompleted = true;
    root.endMs = evt.ts;
    try {
      root.obs.update(
        compact({ metadata: compact({ outcome: evt.outcome, durationMs: evt.durationMs }) }),
      );
    } catch {
      // best-effort
    }
    // Defer finalization: the trajectory (prompt/response + tool I/O) is written
    // around turn end, and model.usage — which finalizes inline — arrives just
    // after this synchronous run.completed. This deferred pass is the safety net
    // for turns that emit no usage; it no-ops if usage already finalized.
    if (!root.finalizeScheduled) {
      root.finalizeScheduled = true;
      defer(() => {
        finalizeTrace(root).catch(() => {
          /* best-effort */
        });
      });
    }
  }

  // The generation is modeled from `model.usage` (the only event carrying tokens
  // + cost), nested under the turn root. We ignore model.call.* for observation
  // creation: those would duplicate the usage generation, and their span parent
  // is the run while usage's is the harness — no clean shared subtree anyway.
  //
  // model.usage arrives just after run.completed, by which point the trajectory
  // is written — so this is where we reliably populate IO across the trace.
  // OpenClaw moved the turn to another model (its fallbacks): from which, to which, and why.
  function onFailover(evt) {
    const root = ensureRoot(evt);
    if (root) {
      root.failovers.push({ from: evt.fromModel, to: evt.toModel, reason: evt.reason });
      noteModel(root, evt.fromModel);
      noteModel(root, evt.toModel);
    }
    endEntry(
      createChild(evt, root, {
        name: "model.failover",
        asType: "span",
        attributes: failoverAttributes(evt),
      }),
      evt.ts,
    );
  }

  function onModelUsage(evt) {
    // Per-turn accounting for the relay's turn.usage frame (usage.js); the
    // trace below is unchanged by it.
    recordModelUsage(evt);
    const root = ensureRoot(evt);
    if (root) root.sawUsage = true; // finalization must not add a second one
    // The calls since the last model.usage of this turn. When they add up to more than it reports
    // (a context compaction left model.usage with a fraction of the run), they are the generation's
    // tokens; otherwise model.usage stays exactly as reported.
    const calls = root?.callUsage;
    if (root) root.callUsage = undefined;
    const reportedTotal = evt.usage?.total ?? num0(evt.usage?.input) + num0(evt.usage?.output)
      + num0(evt.usage?.cacheRead) + num0(evt.usage?.cacheWrite);
    const useCalls = callsWin(calls, reportedTotal);
    if (root && evt.model) {
      noteModel(root, evt.model);
      root.modelAnswered = evt.model; // the last usage of the turn is the answer that was used
    }
    const entry = createChild(evt, root, {
      name: evt.model ?? "model.usage",
      asType: "generation",
      attributes: compact({
        model: evt.model,
        usageDetails: useCalls ? usageDetails(calls) : usageDetails(evt.usage),
        // OpenClaw reports 0 for a model it has no price for (every LiteLLM model); sent, that 0
        // overrides the price Langfuse would compute from the tokens.
        costDetails: !useCalls && evt.costUsd > 0 ? { totalCost: evt.costUsd } : undefined,
        metadata: compact({
          provider: evt.provider,
          usageReported: useCalls ? "calls" : undefined,
          modelCalls: useCalls ? calls.calls : undefined,
          runReportedTokens: useCalls ? reportedTotal : undefined,
          promptTokens: evt.usage?.promptTokens,
          contextLimit: evt.context?.limit,
          contextUsed: evt.context?.used,
          durationMs: evt.durationMs,
        }),
      }),
      startMs: typeof evt.durationMs === "number" ? evt.ts - evt.durationMs : evt.ts,
    });

    // Content resolution reads the session transcript, which is now an async
    // operation (storage-neutral SDK surface / legacy file read both await
    // I/O). Resolve it, attach IO, then end the span — best-effort throughout,
    // so a failed/slow read never blocks or drops the generation itself.
    (async () => {
      let content;
      if (typeof resolveContent === "function") {
        try {
          content = await resolveContent(evt);
        } catch {
          content = undefined;
        }
      }
      if (content) {
        try {
          entry.obs.update(compact({ input: content.input, output: content.output }));
        } catch {
          /* best-effort */
        }
      }
      endEntry(entry, evt.ts);

      if (root) {
        // Trajectory is written by model.usage time: set trace IO and enrich
        // any tools that already completed. We do NOT end/forget the root
        // here — late async tool/context events for this turn still need to
        // resolve it (else they'd spawn a second, orphan trace). The deferred
        // finalize / reaper end it once the turn is quiet.
        setRootIO(root, content);
        await enrichAndEndTools(root);
      } else if (content) {
        // No traceId: standalone generation root — mirror IO onto its own trace.
        const io = compact({ input: content.input, output: content.output });
        if (Object.keys(io).length > 0 && typeof entry.obs.setTraceIO === "function") {
          entry.obs.setTraceIO(io);
        }
      }
    })().catch(() => {
      /* best-effort; never throw into the bus */
    });
  }

  // Every model call's tokens, also of a call that fails after streaming part of an answer.
  function addCallUsage(root, evt) {
    recordCallUsage(evt); // the relay's turn.usage uses the same rule (usage.js)
    if (root) root.callUsage = addCall(root.callUsage, evt.usage);
  }

  function onModelCallError(evt) {
    const root = ensureRoot(evt);
    if (root) root.modelErrors.push(evt.failureKind ?? evt.errorCategory ?? "error");
    addCallUsage(root, evt);
    endEntry(
      createChild(evt, root, {
        name: "model.call.error",
        asType: "span",
        attributes: errorAttributes(evt),
      }),
      evt.ts,
    );
  }

  function onToolStarted(evt) {
    const root = ensureRoot(evt);
    const asType = classifyToolType(evt.toolName);
    const entry = createChild(
      evt,
      root,
      { name: evt.toolName ?? asType, asType, attributes: toolAttributes(evt) },
      [evt.toolCallId],
    );
    entry.toolCallId = evt.toolCallId;
  }

  function onToolTerminal(evt) {
    let entry = evt.toolCallId ? byKey.get(evt.toolCallId) : null;
    const root = ensureRoot(evt);
    if (!entry || entry.ended) {
      // started was dropped: synthesize the span, backdating its start.
      const asType = classifyToolType(evt.toolName);
      entry = createChild(
        evt,
        root,
        {
          name: evt.toolName ?? asType,
          asType,
          attributes: toolAttributes(evt),
          startMs: typeof evt.durationMs === "number" ? evt.ts - evt.durationMs : evt.ts,
        },
        [evt.toolCallId],
      );
      entry.toolCallId = evt.toolCallId;
    }
    const isError =
      evt.type === "tool.execution.error" || evt.type === "tool.execution.blocked";
    entry.completedMs = evt.ts;
    try {
      entry.obs.update(
        compact({
          level: isError ? "ERROR" : undefined,
          statusMessage: evt.errorCategory ?? evt.deniedReason ?? evt.reason,
          metadata: compact({
            durationMs: evt.durationMs,
            errorCategory: evt.errorCategory,
            errorCode: evt.errorCode,
            deniedReason: evt.deniedReason,
          }),
        }),
      );
    } catch {
      // best-effort
    }
    // The tool's args/result land in the trajectory only at turn end. If the run
    // has already completed (or there's no root to wait on — an orphan), the
    // trajectory is written, so enrich and end now (async: the transcript read
    // awaits I/O). Otherwise keep the span OPEN and let model.usage/finalize
    // enrich it once the turn is flushed.
    if (!root || root.runCompleted) {
      const probeEvt = root ? probe(root) : evt;
      toolIOFor(probeEvt, evt.toolCallId)
        .then((io) => {
          applyToolIO(entry, io);
          endEntry(entry, evt.ts);
        })
        .catch(() => {
          endEntry(entry, evt.ts);
        });
    }
  }

  function onContextAssembled(evt) {
    const root = ensureRoot(evt);
    endEntry(
      createChild(evt, root, {
        name: "context.assembled",
        asType: "span",
        attributes: compact({ ...contextAttributes(evt), output: contextSummary(evt) }),
      }),
      evt.ts,
    );
  }

  /** Dispatch a single diagnostic event. Returns true if handled. */
  function handle(evt) {
    try {
      switch (evt?.type) {
        case "run.started":
          onRunStarted(evt);
          return true;
        case "run.completed":
          onRunCompleted(evt);
          return true;
        case "model.call.error":
          onModelCallError(evt);
          return true;
        case "model.failover":
          onFailover(evt);
          return true;
        // No observation of their own (that is model.usage's job), but they are
        // the only events that name the model on a turn whose provider reports
        // no usage — record them so a synthesized generation is not called
        // "model".
        case "model.call.started":
          ensureRoot(evt);
          return true;
        case "model.call.completed": {
          // The call that succeeded answered the turn. Known before run.completed, so the model
          // story is right even when model.usage comes after the deferred finalization.
          const root = ensureRoot(evt);
          if (root && evt.model) root.modelAnswered = evt.model;
          addCallUsage(root, evt);
          return true;
        }
        case "model.usage":
          onModelUsage(evt);
          return true;
        case "tool.execution.started":
          onToolStarted(evt);
          return true;
        case "tool.execution.completed":
        case "tool.execution.error":
        case "tool.execution.blocked":
          onToolTerminal(evt);
          return true;
        case "context.assembled":
          onContextAssembled(evt);
          return true;
        default:
          return false;
      }
    } catch (err) {
      logger?.error?.(
        `benchgen: handler failed (${evt?.type}): ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
      return false;
    }
  }

  /**
   * Backstop for the async event stream: finalize idle roots (enriching tool I/O
   * before ending, in case the deferred finalize was missed), end any other
   * dangling observations, and forget already-ended entries once idle.
   * Finalization is fire-and-forget here (sweep itself stays synchronous); the
   * `finalizing` guard on the root prevents a duplicate concurrent finalize.
   */
  function sweep(nowMs = now()) {
    const cutoff = nowMs - ttlMs;
    for (const entry of [...live]) {
      if (entry.lastMs >= cutoff) continue;
      if (entry.ended) forget(entry); // already closed (e.g. finalized root) → release
      else if (entry.kind === "root") {
        finalizeTrace(entry).catch(() => {
          /* best-effort */
        }); // enrich + soft-end (kept)
      } else {
        // A dangling child: its terminal event was dropped, or it came but the run
        // never completed (a cron trigger). Keep the end it reported.
        endEntry(entry, entry.completedMs ?? nowMs);
      }
    }
  }

  /** Finalize/end every live observation (called on shutdown). Awaits root
   * finalization (transcript reads) so tool I/O is enriched before the
   * exporter is torn down. */
  async function flushAll() {
    // Finalize roots first so their open tool children get enriched + ended.
    await Promise.all(
      [...live]
        .filter((entry) => entry.kind === "root" && !entry.ended)
        .map((entry) => finalizeTrace(entry, { flushing: true }).catch(() => {})),
    );
    const nowMs = now();
    for (const entry of [...live]) {
      if (entry.ended) forget(entry);
      else endEntry(entry, nowMs);
    }
  }

  return { handle, sweep, flushAll };
}
