// protects=a bound session whose history is gone (session/load → resourceNotFound, for Claude also no transcript) is replaced by a new session: conversations are rebound, the turn's prompt is held until session.lost is answered (send runs it in the new session, cancel drops it), /stop and a new prompt drop it, a gateway without protocol 1.4.0 gets turn.error, replies to the lost session go to the new one, attach fails with unknown_session;
// fails_when=the binding stays on the lost session (every prompt fails again), a held prompt runs without the user's answer or after cancel, Claude's resourceNotFound with the transcript present (CLI start-up failure) is taken for a deleted session;
// no_claim=what claude-agent-acp answers for a deleted transcript (verified in node_modules: acp-agent.js resourceNotFound), Telegram rendering (gateway tests)
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ProtocolError } from "@brain-boost-academy/agent-protocol";
import { SessionManager, type PendingInteraction, type SessionEvents } from "../src/acp/session-manager.ts";
import type { Config } from "../src/daemon/config.ts";
import type { SessionRef } from "../src/store/store.ts";
import { claudeTranscriptPath } from "../src/acp/transcript.ts";
import { createLogger } from "../src/log.ts";

process.env.AGENT_CONNECTOR_LOG ??= "error";

type Lost = Extract<PendingInteraction, { kind: "session_lost" }>;
const from = { gateway: "g", conversation_id: "c" };
const tick = () => new Promise((r) => setTimeout(r, 5));
async function until(pred: () => boolean, what: string): Promise<void> {
  for (const end = Date.now() + 3000; !pred(); await tick()) if (Date.now() > end) assert.fail(`timed out waiting for ${what}`);
}

function setup(o: { kind?: string; claudeDir?: string; newFails?: boolean } = {}) {
  const gone = new Set<string>();
  const prompts: Array<{ sessionId: string; text: string }> = [];
  let n = 0;
  const conn = {
    newSession: async () => {
      if (o.newFails && n > 0) throw new Error("agent is down");
      return { sessionId: `s${++n}`, modes: null };
    },
    loadSession: async (p: { sessionId: string }) => {
      if (gone.has(p.sessionId)) throw Object.assign(new Error(`Resource not found: ${p.sessionId}`), { code: -32002 });
      return {};
    },
    closeSession: async () => ({}),
    prompt: async (p: { sessionId: string; prompt: Array<{ type: string; text?: string }> }) => {
      prompts.push({ sessionId: p.sessionId, text: p.prompt.map((b) => b.text ?? "").join("") });
      return { stopReason: "end_turn" };
    },
    cancel: async () => {},
    signal: { aborted: false },
  };
  const live = { conn, caps: { loadSession: true, listSessions: true, closeSession: true, images: false, systemPrompt: false }, generation: 1 };
  const env = o.claudeDir ? { CLAUDE_CONFIG_DIR: o.claudeDir } : {};
  const agent = { id: "a", generation: 1, running: true, cfg: { kind: o.kind ?? "other", env }, get: async () => live };
  const pool = { agents: new Map([["a", agent]]), has: (id: string) => id === "a", agent: () => agent };
  const log = {
    replaced: [] as Array<[string, string]>, lostUnbound: [] as string[], requested: [] as Lost[], resolved: [] as Array<{ id: string; by: string; action?: string }>,
    errors: [] as string[], ended: 0,
  };
  const events: SessionEvents = {
    boundTargets: () => [from], turnStarted() {}, update() {}, stateChanged() {},
    turnEnded: () => void log.ended++,
    turnError: (_t, m) => void log.errors.push(m),
    interactionRequested: (p) => void (p.kind === "session_lost" && log.requested.push(p)),
    interactionResolved: (p, by) => void log.resolved.push({ id: p.request_id, by, ...(p.kind === "session_lost" && p.action ? { action: p.action } : {}) }),
    sessionLost: (r) => void log.lostUnbound.push(r.session_id),
    sessionReplaced: (a, b) => void log.replaced.push([a.session_id, b.session_id]),
  };
  const cfg = { session_lifecycle: { mode: "after_turn", max_open_sessions: 3, idle_close_minutes: 30, busy_hold_minutes: 10 }, permission_timeout_s: 1800 } as Config;
  const sm = new SessionManager(cfg, pool as never, events, createLogger("test"), () => 0);
  const send = (ref: SessionRef, text: string, uploads = 0) =>
    sm.enqueue(ref, { text, origin: "text", uploads: Array.from({ length: uploads }, (_, i) => ({ path: `/u/${i}`, name: `${i}.txt`, mime: "text/plain", size: 1 })), from });
  /** A session that ran a turn and was closed (after_turn), then lost its history. */
  async function lostSession(): Promise<SessionRef> {
    const ref = await sm.newSession("a", "/w");
    send(ref, "first");
    await until(() => log.ended === 1, "the first turn");
    await tick(); // the after_turn close
    gone.add(ref.session_id);
    prompts.length = 0;
    log.ended = 0;
    return ref;
  }
  return { sm, gone, prompts, log, send, lostSession };
}

test("a lost session is replaced: conversations rebound, the prompt held, send runs it in the new session", async () => {
  const t = setup();
  const old = await t.lostSession();
  t.send(old, "continue please", 2);
  await until(() => t.log.requested.length > 0, "session.lost");
  assert.deepEqual(t.log.replaced, [[old.session_id, "s2"]]);
  assert.equal(t.log.errors.length, 0, "no turn.error: the gateway closes the turn from session.lost");
  assert.equal(t.log.ended, 0);
  assert.equal(t.prompts.length, 0, "nothing runs before the user answers");
  const p = t.log.requested[0]!;
  assert.equal(p.lost.session_id, old.session_id);
  assert.equal(p.session.session_id, "s2");
  assert.equal(p.preview, "continue please");
  assert.equal(p.attachments, 2);
  assert.deepEqual(p.targets, [from]);
  assert.equal(t.sm.info(p.session).busy, true, "held: the new session waits");
  assert.equal(t.sm.current(old).session_id, "s2", "replies to the lost session go to the new one");

  assert.equal(t.sm.respondSessionLost(p.request_id, "send"), true);
  await until(() => t.log.ended === 1, "the held turn");
  assert.deepEqual(t.log.resolved, [{ id: p.request_id, by: "user", action: "send" }]);
  assert.deepEqual(t.prompts.map((x) => x.sessionId), ["s2"]);
  assert.match(t.prompts[0]!.text, /^continue please/);
  assert.equal(t.log.ended, 1);
  assert.equal(t.sm.respondSessionLost(p.request_id, "send"), false, "answered once");
});

test("cancel drops the held prompt; the new session takes the next prompt as usual", async () => {
  const t = setup();
  const old = await t.lostSession();
  t.send(old, "continue");
  await until(() => t.log.requested.length > 0, "session.lost");
  const p = t.log.requested[0]!;
  t.sm.respondSessionLost(p.request_id, "cancel");
  await tick();
  assert.deepEqual(t.log.resolved, [{ id: p.request_id, by: "user", action: "cancel" }]);
  assert.equal(t.prompts.length, 0);
  assert.equal(t.sm.info(p.session).busy, false);
  t.send(p.session, "hello");
  await until(() => t.log.ended === 1, "the next turn");
  assert.deepEqual(t.prompts, [{ sessionId: "s2", text: "hello" }]);
});

test("a new prompt while session.lost is open drops the held prompt and runs alone", async () => {
  const t = setup();
  const old = await t.lostSession();
  t.send(old, "continue");
  await until(() => t.log.requested.length > 0, "session.lost");
  const p = t.log.requested[0]!;
  assert.equal(t.send(t.sm.current(old), "something else"), 0, "starts now");
  await until(() => t.log.ended === 1, "the new turn");
  assert.deepEqual(t.log.resolved, [{ id: p.request_id, by: "cancelled" }]);
  assert.deepEqual(t.prompts, [{ sessionId: "s2", text: "something else" }]);
  assert.equal(t.sm.respondSessionLost(p.request_id, "send"), false);
});

test("/stop while session.lost is open drops the held prompt", async () => {
  const t = setup();
  const old = await t.lostSession();
  t.send(old, "continue");
  await until(() => t.log.requested.length > 0, "session.lost");
  const p = t.log.requested[0]!;
  assert.equal(await t.sm.cancel(p.session), true);
  await tick();
  assert.deepEqual(t.log.resolved, [{ id: p.request_id, by: "cancelled" }]);
  assert.equal(t.prompts.length, 0);
  assert.equal(t.sm.pendingInteractions().length, 0);
});

test("no gateway can show session.lost (older than 1.4.0): the turn ends with turn.error, the held prompt is dropped", async () => {
  const t = setup();
  const old = await t.lostSession();
  t.send(old, "continue");
  await until(() => t.log.requested.length > 0, "session.lost");
  const p = t.log.requested[0]!;
  assert.equal(t.sm.cancelInteraction(p.request_id), true);
  await tick();
  assert.equal(t.log.errors.length, 1);
  assert.match(t.log.errors[0]!, /no longer exists .*send the message again/);
  assert.equal(t.prompts.length, 0);
  assert.equal(t.sm.info(p.session).busy, false);
});

test("the new session cannot be started: turn.error and the lost session is unbound", async () => {
  const t = setup({ newFails: true });
  const old = await t.lostSession();
  t.send(old, "continue");
  await until(() => t.log.errors.length > 0, "turn.error");
  assert.equal(t.log.requested.length, 0);
  assert.deepEqual(t.log.lostUnbound, [old.session_id]);
  assert.match(t.log.errors[0]!, /no longer exists .*agent is down/);
});

test("attach of a lost session fails with unknown_session", async () => {
  const t = setup();
  const old = await t.lostSession();
  await assert.rejects(t.sm.attach(old), (e: unknown) => e instanceof ProtocolError && e.code === "unknown_session" && /history was deleted/.test(e.message));
  assert.equal(t.log.replaced.length, 0);
});

test("claude: resourceNotFound with the transcript still there is not a lost session", async () => {
  const dir = mkdtempSync(join(tmpdir(), "lost-"));
  const t = setup({ kind: "claude", claudeDir: dir });
  const old = await t.lostSession();
  const path = claudeTranscriptPath(old.session_id, old.cwd, dir);
  mkdirSync(join(path, ".."), { recursive: true });
  writeFileSync(path, "{}\n");
  t.send(old, "continue");
  await until(() => t.log.errors.length > 0, "turn.error");
  assert.equal(t.log.replaced.length, 0);
  assert.match(t.log.errors[0]!, /cannot load session/);
});

test("claude: resourceNotFound and no transcript is a lost session", async () => {
  const dir = mkdtempSync(join(tmpdir(), "lost-"));
  const t = setup({ kind: "claude", claudeDir: dir });
  const old = await t.lostSession();
  t.send(old, "continue");
  await until(() => t.log.requested.length > 0 || t.log.errors.length > 0, "session.lost");
  assert.deepEqual(t.log.replaced, [[old.session_id, "s2"]]);
  assert.equal(t.log.errors.length, 0);
});
