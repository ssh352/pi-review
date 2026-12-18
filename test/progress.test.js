import test from "node:test";
import assert from "node:assert/strict";
import { visibleWidth } from "@earendil-works/pi-tui";
import { reviewerProgress, rowText, trackReviewer } from "../src/progress.js";
import { registerReviewUI } from "../src/review-ui.js";

test("the last tool remains visible after completion", async () => {
  let last;
  const progress = reviewerProgress(result => { last = result; });
  progress("Gather diff", "main");
  await trackReviewer(progress, "Review", async update => {
    update("Review", "read add.js", { tool: true });
    assert.match(last.content[0].text, /^Reviewing changes · read add.js · 1 tool use · \d+s$/);
    update("Review", "read completed", { finished: true });
    assert.match(last.content[0].text, /Read add.js · 1 tool use/);
  });
  assert.match(last.content[0].text, /Done \(1 tool use/);
});

test("parallel assignments keep distinct rows and cumulative usage stays per agent", async () => {
  let last;
  const progress = reviewerProgress(result => { last = result; });
  await Promise.all(Array.from({ length: 10 }, (_, i) => trackReviewer(progress, "Check", async update => {
    update("Check", "read " + i + ".js", { tool: "first" });
    update("Check", "read next.js", { tool: "second" });
    update("Check", undefined, { tokens: 1200 });
    update("Check", undefined, { tokens: 100 });
  })));
  assert.equal((last.details.expanded.match(/Done \(2 tool uses · \d+s · 1.3k tokens\)/g) ?? []).length, 10);
  assert.match(last.content[0].text, /2 more/);
});

test("reviewer errors remain visible and propagate", async () => {
  let last;
  const progress = reviewerProgress(result => { last = result; });
  await assert.rejects(trackReviewer(progress, "Verify", async () => { throw Error("failed"); }), /failed/);
  assert.match(last.content[0].text, /Verify · Failed/);
});

test("a failed first progress update releases the reviewer timer", async t => {
  const clear = t.mock.method(globalThis, "clearInterval");
  let rows;
  const progress = reviewerProgress(undefined, frame => {
    if (!rows) {
      rows = frame;
      throw Error("display failed");
    }
  });
  await assert.rejects(trackReviewer(progress, "Review", () => assert.fail("unexpected run")), /display failed/);
  assert.equal(rows[0].status, "Failed");
  assert.equal(clear.mock.callCount(), 1);
});

test("expanded details retain the five most recent activities", async () => {
  let last;
  const progress = reviewerProgress(result => { last = result; });
  await trackReviewer(progress, "Review", async update => {
    for (let i = 1; i <= 6; i++) update("Review", "read file" + i);
    assert.doesNotMatch(last.details.expanded, /file1/);
    assert.match(last.details.expanded, /file2/);
    assert.match(last.content[0].text, /file6/);
    assert.doesNotMatch(last.content[0].text, /file2/);
  });
});

test("a failed parallel read does not replace the active file", async () => {
  let last;
  const progress = reviewerProgress(result => { last = result; });
  await trackReviewer(progress, "Review", async update => {
    update("Review", "read add.js", { tool: "a" });
    update("Review", "read missing.js", { tool: "b" });
    update("Review", "read failed", { finished: "b", failed: true });
    assert.match(last.content[0].text, /read add.js/);
    assert.match(last.details.expanded, /missing.js failed/);
  });
});

test("the inspector keeps a bounded history and a readable result for each agent", async () => {
  let rows;
  const progress = reviewerProgress(undefined, frame => { rows = frame; });
  await trackReviewer(progress, "Finder: removed behavior", async update => {
    for (let i = 0; i < 60; i++) update("Finder: removed behavior", "read long/path/to/file-" + i + ".js", { tool: i + 1 });
    update("Finder: removed behavior", undefined, { tokens: 18800 });
    const display = rowText(rows[0], Date.now(), 79);
    assert.ok(visibleWidth(display) <= 79);
    assert.match(display, /60 tool uses · \d+s · 18.8k tokens/);
    return [{ file: "file.js", line: 1, summary: "Wrong\noperator" }];
  });
  await trackReviewer(progress, "Verify: file.js:1", async () => ({ verdict: "confirmed", reason: "Uses subtraction" }));
  assert.equal(rows[0].history.length, 50);
  assert.equal(rows[0].transcript.length, 50);
  assert.equal(rows[0].result, "file.js:1 Wrong operator");
  assert.equal(rows[1].result, "confirmed Uses subtraction");
});

test("the task list fits a long search once and preserves the full activity for foreground viewing", async () => {
  let rows;
  const progress = reviewerProgress(undefined, frame => { rows = frame; });
  const search = "Search pi-review node_modules/@ssh352/pi-review/src/worker.js";
  await trackReviewer(progress, "Review", async update => {
    update("Review", search, { tool: "grep" });
    const line = rowText(rows[0], Date.now(), 79);
    assert.ok(visibleWidth(line) <= 79);
    assert.equal(line.split("…").length, 2);
    assert.equal(rows[0].transcript[0], search);
  });
});

test("the foreground view shows a completed reviewer's final message once, including long answers", async () => {
  let rows;
  const progress = reviewerProgress(undefined, frame => { rows = frame; });
  for (const answer of ["No problems found.", "a".repeat(2500)]) {
    await trackReviewer(progress, "Child", async update => {
      update("Child", "read review.txt", { tool: "read" });
      update("Child", undefined, { text: answer });
      return answer;
    });
    assert.deepEqual(rows.at(-1).transcript, ["read review.txt"]);
    assert.equal(rows.at(-1).result, answer);
  }
});

test("Alt+A shows child outcomes during a review and closes when the lead returns a diagnostic", async () => {
  const hooks = new Map();
  const ready = Promise.withResolvers();
  const finish = Promise.withResolvers();
  const closed = Promise.withResolvers();
  const delivered = Promise.withResolvers();
  const reviews = registerReviewUI({
    on: (name, handler) => hooks.set(name, handler),
    registerShortcut: (key, { handler }) => hooks.set(key, handler),
    registerCommand: (key, { handler }) => hooks.set(key, handler),
    registerMessageRenderer() {},
    sendMessage: delivered.resolve,
  });
  const theme = { bold: text => text, fg: (color, text) => `<${color}>${text}</${color}>` };
  let view, widget, notice, signal;
  const ctx = { mode: "tui", ui: {
    setWidget(_name, value) { widget = value; },
    notify(text) { notice = text; },
    custom(create) {
      view = create({ terminal: { rows: 20 }, requestRender() {} }, theme, {}, closed.resolve);
      return closed.promise;
    },
  } };
  reviews.queue(ctx, "max", async (active, progress) => {
    signal = active;
    const answer = await trackReviewer(progress, "Review", async (_update, markFailed) => {
      await assert.rejects(trackReviewer(progress, "Check", async () => {
        throw Error("API Error: rejected");
      }), /rejected/);
      await trackReviewer(progress, "Finder", async () => "Checked");
      await assert.rejects(trackReviewer(progress, "Verify", async () => {
        throw new DOMException("Cancelled", "AbortError");
      }), { name: "AbortError" });
      ready.resolve();
      await finish.promise;
      markFailed();
      return "API Error: lead rejected";
    });
    return { content: [{ type: "text", text: answer }] };
  });
  hooks.get("agent_settled")({ aborted: false });
  await ready.promise;
  assert.equal(reviews.running, true);
  assert.ok(widget);
  assert.equal(hooks.has("tasks"), false);
  const inspecting = hooks.get("alt+a")(ctx);
  const list = view.render(100).join("\n");
  assert.match(list, /<error>[✘×]<\/error> Check · Failed/);
  assert.match(list, /<success>[✔√]<\/success> Finder · Completed/);
  assert.match(list, /<warning>[✘×]<\/warning> Verify · Stopped/);
  view.handleInput("\x1b[B");
  view.handleInput("\r");
  const detail = view.render(42);
  assert.ok(detail.some(line => line.includes("<error>Error</error>")));
  assert.ok(detail.some(line => line.includes("<error>API Error: rejected</error>")));
  assert.ok(detail.every(line => visibleWidth(line) <= 42));
  finish.resolve();
  const report = await delivered.promise;
  await inspecting;
  assert.equal(report.content, "API Error: lead rejected");
  assert.equal(signal.aborted, false);
  assert.equal(reviews.running, false);
  assert.equal(widget, undefined);
  await hooks.get("review-agents")("", ctx);
  assert.equal(notice, "No active review agents.");
});

test("an aborted launch and a session switch cannot deliver a stale report", async () => {
  const hooks = new Map();
  const reports = [];
  const reviews = registerReviewUI({
    on: (name, handler) => hooks.set(name, handler),
    registerShortcut() {}, registerCommand() {}, registerMessageRenderer() {},
    sendMessage: message => reports.push(message),
  });
  let signal, finish;
  const work = active => {
    signal = active;
    return new Promise(resolve => { finish = resolve; });
  };
  const ctx = { ui: { setWidget() {} } };
  reviews.queue(ctx, "max", work);
  hooks.get("agent_settled")({ aborted: true });
  assert.equal(signal, undefined);
  reviews.queue(ctx, "max", work);
  hooks.get("agent_settled")({ aborted: false });
  assert.equal(signal.aborted, false);
  hooks.get("session_shutdown")();
  assert.equal(signal.aborted, true);
  finish({ content: [{ type: "text", text: "Old result" }] });
  await Promise.resolve();
  assert.deepEqual(reports, []);
});

test("foreground transcript keeps parallel tool outcomes after activity changes", async () => {
  let row;
  const progress = reviewerProgress(undefined, rows => { row = rows[0]; });
  await trackReviewer(progress, "Check", async update => {
    update("Check", "read a.js", { tool: "a" });
    update("Check", "read b.js", { tool: "b" });
    update("Check", "read failed", { finished: "b", failed: true });
    update("Check", "read completed", { finished: "a" });
    update("Check", undefined, { text: " \n " });
    update("Check", "Thinking");
    return "Done";
  });
  assert.deepEqual(row.transcript, ["read a.js", "read b.js", "read b.js failed", "read a.js completed"]);
});

function openInspector(work) {
  const hooks = new Map();
  const delivered = Promise.withResolvers();
  const reviews = registerReviewUI({
    on: (name, handler) => hooks.set(name, handler),
    registerShortcut: (key, { handler }) => hooks.set(key, handler),
    registerCommand() {}, registerMessageRenderer() {}, sendMessage: delivered.resolve,
  });
  let view;
  const closed = Promise.withResolvers();
  const ctx = { mode: "tui", ui: {
    setWidget() {},
    custom(create) {
      view = create({ terminal: { rows: 11 }, requestRender() {} },
        { bold: s => s, fg: (_, s) => s }, {}, closed.resolve);
      return closed.promise;
    },
  } };
  reviews.queue(ctx, "max", work);
  hooks.get("agent_settled")({});
  const inspecting = hooks.get("alt+a")(ctx);
  return { view, inspecting, delivered };
}

test("narrow inspector keeps exit keys, restores editing after chord timeout and reports undelivered input", async t => {
  let sent, signal;
  const finish = Promise.withResolvers();
  const { view, inspecting, delivered } = openInspector(async (active, progress) => {
    signal = active;
    progress("Review", undefined, { id: 1, send(text) {
      sent = text;
      progress("Review", undefined, { id: 1, queued: 1 });
      return true;
    } });
    progress("Child", undefined, { id: 2 });
    await finish.promise;
    progress("Child", undefined, { id: 2, status: "Done" });
    progress("Review", undefined, { id: 1, status: "Failed" });
    throw Error("provider rejected");
  });
  for (const width of [20, 42, 72, 80, 84]) {
    assert.match(view.render(width).at(-1), /esc close/);
    assert.ok(view.render(width).every(line => visibleWidth(line) <= width));
  }
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: Date.now() });
  view.handleInput("\x18");
  view.handleInput("x");
  assert.equal(signal.aborted, false, "an invalid chord must not stop the lead");
  view.handleInput("f");
  view.handleInput("\x18");
  view.handleInput("\x02");
  assert.match(view.render(72).at(-1), /esc close/);
  view.handleInput("f");
  assert.match(view.render(72).at(-1), /esc back/);
  view.handleInput("\x1b[200~check a.js\r\nthen b.js\x1b[201~");
  view.handleInput("\x01");
  view.handleInput("\x18");
  t.mock.timers.tick(2999);
  assert.doesNotMatch(view.render(100).at(-1), /cancelled/);
  t.mock.timers.tick(1);
  assert.match(view.render(100).at(-1), /ctrl\+x cancelled .*no next key within 3s/);
  view.handleInput("\x0b");
  assert.doesNotMatch(view.render(100).at(-1), /again/);
  assert.match(view.render(100).at(-2), /reviewer…/);
  view.handleInput("\x19"); // Ctrl+Y restores the text cut by Ctrl+K.
  t.mock.timers.tick(3000);
  assert.match(view.render(100).at(-1), /esc back/);
  view.handleInput("\x18");
  t.mock.timers.tick(1600);
  view.handleInput("\x0b");
  assert.match(view.render(100).at(-1), /again/);
  for (const width of [20, 30, 34]) assert.match(view.render(width).at(-1), /repeat to stop all/i);
  view.handleInput("\r");
  assert.equal(sent, "check a.js then b.js");
  finish.resolve();
  const report = await delivered.promise;
  await inspecting;
  assert.match(report.content, /provider rejected[\s\S]*Review: 1 message was not delivered/);
});

test("stop-all accepts confirmation at 3000 ms and renews it at 3001 ms", async t => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 0 });
  let signal;
  const { view, inspecting, delivered } = openInspector(async (active, progress) => {
    signal = active;
    progress("Review", undefined, { id: 1 });
    progress("Child", undefined, { id: 2 });
    await new Promise(resolve => active.addEventListener("abort", resolve, { once: true }));
    progress("Child", undefined, { id: 2, status: "Stopped" });
    progress("Review", undefined, { id: 1, status: "Stopped" });
    return { content: [{ text: "" }] };
  });
  function chord() {
    view.handleInput("\x18");
    view.handleInput("\x0b");
  }
  chord();
  assert.equal(signal.aborted, false);
  t.mock.timers.tick(3001);
  assert.doesNotMatch(view.render(100).at(-1), /again/);
  chord();
  assert.equal(signal.aborted, false);
  t.mock.timers.tick(3000);
  assert.match(view.render(100).at(-1), /again/);
  chord();
  assert.equal(signal.aborted, true);
  await inspecting;
  assert.equal((await delivered.promise).content, "Review stopped.");
});
