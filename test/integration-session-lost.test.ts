// protects=protocol 1.4.0 lost sessions on the wire: a bound session whose transcript was deleted gets a new session (session.state), durable session.lost (and in sync after a reconnect), session.lost.respond send runs the held prompt there and every gateway learns session.lost.resolved; a gateway that rejects session.lost (older than 1.4.0) gets turn.error instead;
// fails_when=the conversation stays bound to the lost session, the held prompt runs without an answer, session.lost is missing from sync, an old gateway gets no word about the lost turn;
// no_claim=real claude-agent-acp (test:adapters), Telegram rendering (gateway)
import { test } from "node:test";
import assert from "node:assert/strict";
import { rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { SessionRef } from "../src/store/store.ts";
import { claudeTranscriptPath } from "../src/acp/transcript.ts";
import { FakeGateway } from "./helpers/fake-gateway.ts";
import { sleep, startHarness, type Harness } from "./helpers/harness.ts";

/** What Claude Code's cleanup does: the transcript is gone, and the agent cannot load the session. */
function deleteHistory(h: Harness, s: SessionRef): void {
  rmSync(claudeTranscriptPath(s.session_id, s.cwd, h.claudeDir), { force: true });
  writeFileSync(join(h.dir, "agent-state", `gone-${s.session_id}`), "");
}

async function firstTurn(gw: FakeGateway, conv: string): Promise<SessionRef> {
  const from = gw.received.length;
  const acc = await gw.request("conversation.prompt", { conversation_id: conv, text: "one", origin: "text" });
  await gw.waitFor("turn.ended", () => true, 8000, from);
  return acc.session;
}

test("a deleted transcript: new session, session.lost (also in sync), send runs the prompt there", async () => {
  const gw = new FakeGateway();
  await gw.start();
  const h = await startHarness([{ name: "tg", gw }]);
  try {
    await gw.waitFor("sync");
    const old = await firstTurn(gw, "chat-1");
    deleteHistory(h, old);
    const from = gw.received.length;
    const acc = await gw.request("conversation.prompt", { conversation_id: "chat-1", text: "two", origin: "text" });
    assert.equal(acc.session.session_id, old.session_id); // the loss shows up when the turn opens the session
    const lost = await gw.waitFor("session.lost", () => true, 8000, from);
    assert.equal(lost.payload.lost.session_id, old.session_id);
    assert.notEqual(lost.payload.session.session_id, old.session_id);
    assert.deepEqual(lost.payload.conversation_ids, ["chat-1"]);
    assert.equal(lost.payload.prompt_preview, "two");
    assert.equal(lost.payload.attachments, 0);
    const started = await gw.waitFor("turn.started", () => true, 2000, from);
    assert.equal(lost.payload.turn_id, started.payload.turn_id);
    await gw.waitFor("session.state", (p) => p.conversation_id === "chat-1" && p.session?.session_id === lost.payload.session.session_id, 2000, from);

    // still pending after a reconnect
    const from2 = gw.received.length;
    gw.drop(1012);
    const sync = await gw.waitFor("sync", () => true, 5000, from2);
    const pending = sync.payload.pending.find((p) => p.request_id === lost.payload.request_id);
    assert.equal(pending?.kind, "session_lost");
    assert.equal(sync.payload.conversations.find((c) => c.conversation_id === "chat-1")?.session?.session_id, lost.payload.session.session_id);

    const from3 = gw.received.length;
    gw.send("session.lost.respond", { request_id: lost.payload.request_id, action: "send" });
    const resolved = await gw.waitFor("session.lost.resolved", () => true, 3000, from3);
    assert.deepEqual(resolved.payload, { request_id: lost.payload.request_id, by: "user", action: "send" });
    const ended = await gw.waitFor("turn.ended", () => true, 8000, from3);
    assert.equal(ended.payload.session.session_id, lost.payload.session.session_id);
    assert.equal(ended.payload.text, "echo: two");
    assert.equal(gw.received.filter((e) => e.type === "turn.error").length, 0);
  } finally {
    await h.stop();
    await gw.stop();
  }
});

test("a gateway that rejects session.lost (older than 1.4.0) gets turn.error for the lost turn", async () => {
  const gw = new FakeGateway();
  await gw.start();
  const h = await startHarness([{ name: "tg", gw }]);
  try {
    await gw.waitFor("sync");
    gw.onDurable = (env) => (env.type === "session.lost" ? "invalid_message" : undefined);
    const old = await firstTurn(gw, "chat-1");
    deleteHistory(h, old);
    const from = gw.received.length;
    await gw.request("conversation.prompt", { conversation_id: "chat-1", text: "two", origin: "text" });
    const started = await gw.waitFor("turn.started", () => true, 8000, from);
    const err = await gw.waitFor("turn.error", () => true, 8000, from);
    assert.equal(err.payload.turn_id, started.payload.turn_id);
    assert.match(err.payload.message, /no longer exists .*send the message again/);
    await sleep(100);
    assert.equal(gw.received.slice(from).filter((e) => e.type === "session.lost.resolved").length, 0);
    assert.equal(h.daemon.sessions.pendingInteractions().length, 0);
    // the conversation is on the new session: the next prompt just works
    const from2 = gw.received.length;
    const acc = await gw.request("conversation.prompt", { conversation_id: "chat-1", text: "three", origin: "text" });
    assert.notEqual(acc.session.session_id, old.session_id);
    const ended = await gw.waitFor("turn.ended", () => true, 8000, from2);
    assert.equal(ended.payload.text, "echo: three");
  } finally {
    await h.stop();
    await gw.stop();
  }
});
