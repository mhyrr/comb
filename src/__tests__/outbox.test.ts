import { expect, test } from "bun:test";

import { boxAfter, BoxWatch, inSendOrder, Outbox, SENT_TTL_MS, sendStatus, unsettled, type Outgoing, type Turn } from "../page/ui/outbox";
import { pageSignature, parseLines } from "../transcript";

const T0 = Date.parse("2026-11-17T22:00:00Z");
const iso = (ms: number) => new Date(ms).toISOString();
const turn = (text: string, at: number, from = "greg"): Turn => ({ k: "in", from, text, at: iso(at) });
const out = (text: string, at: number, state: Outgoing["state"] = "sent", id = text): Outgoing => ({ id, to: "maya", text, at, state });

/** A post the test settles by hand, so it can look at the in-between state. */
function gate() {
  let open!: (r: { ok: true; woke: boolean } | { ok: false; error: string }) => void;
  const calls: string[] = [];
  const post = (_to: string, text: string) => {
    calls.push(text);
    return new Promise<{ ok: true; woke: boolean } | { ok: false; error: string }>((r) => { open = r; });
  };
  return { post, calls, answer: (r: Parameters<typeof open>[0]) => open(r) };
}

test("a message shows as sending, then sent, then gives way to its real turn with no duplicate", async () => {
  const g = gate();
  const box = new Outbox(g.post);
  const { done } = box.send("maya", "Ship it", T0);
  expect(box.for("maya").map((o) => o.state)).toEqual(["sending"]);

  g.answer({ ok: true, woke: false });
  expect(await done).toBe(true);
  expect(box.for("maya").map((o) => o.state)).toEqual(["sent"]);

  // Not yet in the transcript: it stays.
  box.settle("maya", [turn("older words", T0 - 60_000)], T0 + 2_000);
  expect(box.for("maya")).toHaveLength(1);

  // The transcript records the turn: the optimistic copy goes, so one shows.
  box.settle("maya", [turn("Ship it", T0 + 1_500)], T0 + 2_000);
  expect(box.for("maya")).toEqual([]);
});

test("a failed send keeps its text, says why, and Retry delivers it", async () => {
  const g = gate();
  const box = new Outbox(g.post);
  const { item, done } = box.send("maya", "Ship it", T0);
  g.answer({ ok: false, error: "comb's server is not answering." });
  expect(await done).toBe(false);
  expect(item.state).toBe("failed");
  expect(item.text).toBe("Ship it");
  expect(sendStatus(item, "Maya")).toBe("Not sent. comb's server is not answering.");

  // A failure never settles away by time, and never looks sent.
  box.settle("maya", [], T0 + SENT_TTL_MS * 2);
  expect(box.for("maya")).toEqual([item]);

  const again = box.retry(item.id, T0 + 5_000)!;
  expect(item.state).toBe("sending");
  g.answer({ ok: true, woke: true });
  expect(await again).toBe(true);
  expect(sendStatus(item, "Maya")).toBe("Sent. Maya was asleep and is waking up.");
  expect(g.calls).toEqual(["Ship it", "Ship it"]);
});

test("a message the relay delivered says the text may have been retyped (TK-014)", async () => {
  const box = new Outbox(async () => ({ ok: true, woke: false, retyped: "Claude Code 2.1.400 is not a version comb has tested" }));
  const { item, done } = box.send("maya", "Ship it", T0);
  await done;
  expect(item.retyped).toBe("Claude Code 2.1.400 is not a version comb has tested");
  expect(sendStatus(item, "Maya")).toBe("Sent by the Haiku relay: the text may have been retyped.");
  const exact = new Outbox(async () => ({ ok: true, woke: false }));
  const sent = exact.send("maya", "Ship it", T0);
  await sent.done;
  expect(sendStatus(sent.item, "Maya")).toBe("Sent");
});

test("a message the agent could not be woken for says where it went, not Sent", () => {
  const item: Outgoing = { id: "o", to: "acme-api", text: "hi", at: T0, state: "sent", woke: false, forwardedTo: "maya" };
  expect(sendStatus(item, "acme-api")).toBe("Not delivered: acme-api could not be woken. maya has the message instead.");
});

test("sending the same text again replaces the failed copy instead of doubling it", async () => {
  const g = gate();
  const box = new Outbox(g.post);
  const first = box.send("maya", "Ship it", T0);
  g.answer({ ok: false, error: "No." });
  await first.done;
  box.send("maya", "Ship  it\n", T0 + 3_000);
  expect(box.for("maya").map((o) => o.state)).toEqual(["sending"]);
});

test("an old turn with the same words does not settle a new message", () => {
  // Greg said "go" an hour ago and says it again now.
  const left = unsettled([out("go", T0)], [turn("go", T0 - 3_600_000)], T0 + 1_000);
  expect(left.map((o) => o.text)).toEqual(["go"]);
});

test("each turn settles one message: two sends of the same words need two turns", () => {
  const sent = [out("go", T0, "sent", "a"), out("go", T0 + 1_000, "sent", "b")];
  expect(unsettled(sent, [turn("go", T0 + 500)], T0 + 2_000).map((o) => o.id)).toEqual(["b"]);
  expect(unsettled(sent, [turn("go", T0 + 500), turn("go", T0 + 1_400)], T0 + 2_000)).toEqual([]);
});

test("only Greg's own turns settle his messages, whitespace aside", () => {
  const msg = [out("Line one\n\nline two", T0)];
  expect(unsettled(msg, [turn("Line one\n\nline two", T0 + 100, "comb-chat-turns")], T0)).toHaveLength(1);
  expect(unsettled(msg, [{ k: "say", text: "Line one\n\nline two", at: iso(T0 + 100) }], T0)).toHaveLength(1);
  expect(unsettled(msg, [turn("  Line one\nline two ", T0 + 100)], T0)).toEqual([]);
});

test("a turn a moment before the send, by clock skew, still settles it", () => {
  expect(unsettled([out("go", T0)], [turn("go", T0 - 2_000)], T0)).toEqual([]);
});

test("an accepted message the transcript never shows stops showing after a while", () => {
  expect(unsettled([out("go", T0)], [], T0 + SENT_TTL_MS - 1)).toHaveLength(1);
  expect(unsettled([out("go", T0)], [], T0 + SENT_TTL_MS + 1)).toEqual([]);
  // A message still sending is not dropped by age.
  expect(unsettled([out("go", T0, "sending")], [], T0 + SENT_TTL_MS + 1)).toHaveLength(1);
});

test("messages to other agents are left alone", async () => {
  const box = new Outbox(async () => ({ ok: true, woke: false }));
  await box.send("maya", "go", T0).done;
  await box.send("comb-x", "go", T0).done;
  box.settle("maya", [turn("go", T0 + 100)], T0 + 200);
  expect(box.items.map((o) => o.to)).toEqual(["comb-x"]);
});

/**
 * A composer as app.ts wires it: a BoxWatch, checked on every outbox change
 * against what the box holds, clearing the box when told to.
 */
function composerOver(box: Outbox, to: string, text: string) {
  const watch = new BoxWatch(box, to);
  const c = { text, failedHint: false, watch };
  box.subscribe(() => {
    const after = watch.check(c.text);
    if (after.clear) c.text = "";
    c.failedHint = after.failedHere;
  });
  return c;
}

test("the box clears on accept even when the transcript settled the message first", async () => {
  // Greg's bug (2026-11-18): the real relay writes the turn before /api/send
  // answers, so settle() drops the message while it still reads "sending".
  const g = gate();
  const box = new Outbox(g.post);
  const c = composerOver(box, "maya", "Ship it");
  const { done } = c.watch.send(c.text, T0);

  box.settle("maya", [turn("Ship it", T0 + 300)], T0 + 400);
  expect(box.for("maya")).toEqual([]); // one copy: the real turn
  expect(c.text).toBe("Ship it"); // not accepted yet
  expect(c.watch.inFlight(c.text)).toBe(true); // Enter again would double it

  g.answer({ ok: true, woke: false });
  await done;
  expect(c.text).toBe("");
  expect(c.watch.inFlight("Ship it")).toBe(false);
});

test("the box clears on accept in the plain order too: accepted, then the turn", async () => {
  const g = gate();
  const box = new Outbox(g.post);
  const c = composerOver(box, "maya", "Ship it");
  const { done } = c.watch.send(c.text, T0);
  g.answer({ ok: true, woke: true });
  await done;
  expect(c.text).toBe("");
});

test("a failed send keeps the text in the box and says so; Retry then clears it", async () => {
  const g = gate();
  const box = new Outbox(g.post);
  const c = composerOver(box, "maya", "Ship it");
  const { item, done } = c.watch.send(c.text, T0);
  g.answer({ ok: false, error: "comb's server is not answering." });
  await done;
  expect(c.text).toBe("Ship it");
  expect(c.failedHint).toBe(true);

  const again = box.retry(item.id, T0 + 5_000)!;
  g.answer({ ok: true, woke: false });
  await again;
  expect(c.text).toBe("");
  expect(c.failedHint).toBe(false);
});

test("accepting a message leaves a box alone once Greg has typed something else", async () => {
  const g = gate();
  const box = new Outbox(g.post);
  const c = composerOver(box, "maya", "Ship it");
  const { done } = c.watch.send(c.text, T0);
  c.text = "And one more thing";
  g.answer({ ok: true, woke: false });
  await done;
  expect(c.text).toBe("And one more thing");
});

test("a failed message that was sent again stops counting as failed", () => {
  const failed = out("Ship it", T0, "failed", "a");
  const after = boxAfter([failed], "Ship it", new Set()); // the resend took it out of the outbox
  expect(after.failed).toEqual([]);
  expect(after.held).toEqual([]);
  expect(after.clear).toBe(false);
});

// TK-013. The transcript lines below have the shapes Claude Code writes for a
// message the page sent to a live agent. The words are made up.

const SHOT = "[Screenshot: /home/x/.comb/inbox/2026-11-17T21-59-00-000Z-0a1b2c3d.png]";
const OTHER_SHOT = "[Screenshot: /home/x/.comb/inbox/2026-11-17T21-59-30-000Z-4e5f6a7b.png]";
/** Pasted from a PDF: hard line breaks, bullets, curly quotes. */
const LONG = [
  "I’m reading this and find it fascinating..",
  "“Managers: highly\npersistent agents.\n• They run for weeks, not little chunks.\n• Think of a “virtual department”, not a “virtual intern.”\n”",
  "\nWhat would you change about our setup to get there?",
].join("\n\n");
/** What the relay's model typed: the same words, straight quotes. */
const retyped = (s: string) => s.replace(/’/g, "'").replace(/[“”]/g, '"');

const wrapped = (message: string) =>
  `<cross-session-message from="uds:/tmp/cc-socks/1.sock" from-name="comb-fd" from-mode="prompting">\n`
  + `${pageSignature("Greg")}\n(Greg reads your answer on the page. Answer in your reply; do not use agent_send for it.)\n\n${message}\n</cross-session-message>`;
/** Delivered to an idle agent: a meta user line. */
const idleLine = (message: string, at: number) => JSON.stringify({
  type: "user", isMeta: true, uuid: `u${at}`, timestamp: iso(at),
  message: { role: "user", content: `Another Claude session sent a message:\n${wrapped(message)}\n\nThis came from another Claude session.` },
});
/** Delivered mid-turn: a queued command, and no user line. */
const queuedLine = (message: string, at: number) => JSON.stringify({
  type: "attachment", uuid: `q${at}`, timestamp: iso(at),
  attachment: { type: "queued_command", commandMode: "prompt", isMeta: true, prompt: wrapped(message) },
});

for (const [how, line] of [["to an idle agent", idleLine], ["mid-turn", queuedLine]] as const) {
  test(`a long message with a screenshot, retyped by the relay and delivered ${how}, settles against its turn`, () => {
    const sent = `${LONG}\n\n${SHOT}`;
    const events = parseLines([line(retyped(sent), T0 + 6_000)], "greg");
    expect(events.map((e) => e.k)).toEqual(["in"]);
    expect(unsettled([out(sent, T0)], events, T0 + 8_000)).toEqual([]);
  });
}

test("a long multi-line message with no screenshot settles when the relay straightens its quotes and dashes", () => {
  const sent = `${LONG}\n\nThe Navier–Stokes run — and the rest…`;
  const typed = retyped(sent).replace("–", "-").replace("—", "--").replace("…", "...");
  expect(unsettled([out(sent, T0)], parseLines([idleLine(typed, T0 + 6_000)], "greg"), T0 + 8_000)).toEqual([]);
});

test("a long message that differs in its words does not settle", () => {
  const events = parseLines([idleLine(retyped(LONG).replace("weeks", "days"), T0 + 6_000)], "greg");
  expect(unsettled([out(LONG, T0)], events, T0 + 8_000)).toHaveLength(1);
});

test("a screenshot settles its message even when the relay changed the words", () => {
  const events = parseLines([idleLine(`Look at this chart.\n\n${SHOT}`, T0 + 6_000)], "greg");
  expect(unsettled([out(`Look at this chrat.\n\n${SHOT}`, T0)], events, T0 + 8_000)).toEqual([]);
  expect(unsettled([out(`Look at this chart.\n\n${OTHER_SHOT}`, T0)], events, T0 + 8_000)).toHaveLength(1);
  // A turn with only one of two screenshots is not that message.
  expect(unsettled([out(`Both.\n\n${SHOT}\n\n${OTHER_SHOT}`, T0)], events, T0 + 8_000)).toHaveLength(1);
});

test("a failed message edited and sent again with the same screenshot leaves the turn to the resend", () => {
  const failed = out(`First try.\n\n${SHOT}`, T0, "failed");
  const resent = out(`Second try.\n\n${SHOT}`, T0 + 1_000);
  const left = unsettled([failed, resent], [turn(`Second try, retyped.\n\n${SHOT}`, T0 + 6_000)], T0 + 8_000);
  expect(left).toEqual([failed]);
});

test("a queued background-task notice is not a message", () => {
  const notice = JSON.stringify({
    type: "attachment", uuid: "n", timestamp: iso(T0),
    attachment: { type: "queued_command", commandMode: "task-notification", prompt: "<task-notification>done</task-notification>" },
  });
  expect(parseLines([notice], "greg")).toEqual([]);
});

test("a waiting message sits at its send time, above what came after it", () => {
  const block = (name: string, at: number) => ({ name, at: iso(at) });
  const rows = inSendOrder([block("before", T0 - 1_000), block("reply", T0 + 60_000)], [out("late", T0 + 120_000), out("mine", T0)]);
  expect(rows.map((r) => ("out" in r ? r.out.text : r.block.name))).toEqual(["before", "mine", "reply", "late"]);
});
