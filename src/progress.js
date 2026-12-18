import { truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";

const transcriptEntryLimit = 2000;

export function duration(ms) {
  const seconds = Math.floor(ms / 1000);
  return (seconds >= 60 ? Math.floor(seconds / 60) + "m " : "") + seconds % 60 + "s";
}

function clean(value) {
  return String(value).replace(/[\x00-\x1f\x7f-\x9f]+/g, " ").trim();
}

export function tokens(count) {
  return count < 1000 ? String(count) : (count / 1000).toFixed(1) + "k";
}

export function rowText(row, now, width) {
  const stats = [];
  if (row.tools != null) stats.push(row.tools + (row.tools === 1 ? " tool use" : " tool uses"));
  stats.push(duration((row.end ?? now) - row.start));
  if (row.tokens) stats.push(tokens(row.tokens) + " tokens");
  let label = row.stage === "Review" ? "Reviewing changes" : row.stage;
  let activity = row.activity;
  if (width) {
    const remaining = width - visibleWidth(stats.join(" · ")) - 3;
    label = truncateToWidth(label, Math.max(12, remaining - (row.status ? row.status.length + 3 : 0)), "…");
    const space = remaining - visibleWidth(label) - 3;
    if (activity) activity = space < 4 ? "" : truncateToWidth(activity, space, "…");
  }
  if (row.status) return label + " · " + row.status + " (" + stats.join(" · ") + ")";
  return [label, activity, ...stats].filter(Boolean).join(" · ");
}

function resultText(answer) {
  if (Array.isArray(answer)) {
    if (!answer.length) return "No findings.";
    return answer.map(item => item.finding ?? item)
      .map(item => clean(item.file + (item.line ? ":" + item.line : "") + " " + item.summary)).join("\n");
  }
  return clean(answer?.verdict ? [answer.verdict, answer.reason].join(" ") : answer);
}

export function reviewerProgress(onUpdate, onFrame) {
  if (!onUpdate && !onFrame) return () => {};
  const rows = new Map();
  const history = [];
  let timer, latest, previous;
  function render() {
    const now = Date.now();
    const all = [...rows.values()];
    onFrame?.(all);
    if (!onUpdate) return;
    const active = all.filter(row => !row.status);
    const done = all.filter(row => row.status);
    const visible = active.slice(0, 8);
    if (visible.length < 8) visible.push(...done.slice(visible.length - 8));
    const lines = visible.map((row, i) => (i === 0 ? "" : i === visible.length - 1 ? "  └─ " : "  ├─ ") + rowText(row, now));
    if (visible.length < all.length) lines.push("  … " + (all.length - visible.length) + " more");
    const text = lines.join("\n");
    const expanded = [
      ...history,
      ...done.map(row => rowText(row, now)),
      ...active.map(row => rowText(row, now)),
    ].join("\n");
    if (previous === expanded) return;
    previous = expanded;
    onUpdate({ content: [{ type: "text", text }], details: { ...latest, expanded } });
  }
  return (stage, activity, event = {}) => {
    const key = event.id ?? "setup";
    if (event.id) rows.delete("setup");
    const row = rows.get(key) ?? { start: Date.now() };
    rows.set(key, row);
    row.stage = clean(stage);
    if (onFrame && event.send) row.send = event.send;
    if (onFrame && event.queued != null) row.queued = event.queued;
    if (onFrame && event.stop) row.stop = event.stop;
    if (onFrame && (event.text || event.tool || event.finished)) {
      const start = row.pending?.get(event.finished);
      const outcome = start && start + (event.failed ? " failed" : " completed");
      const line = clean(event.text || outcome || activity || "");
      if (line) {
        (row.transcript ??= []).push(line.slice(0, transcriptEntryLimit));
        if (row.transcript.length > 50) row.transcript.shift();
      }
    }
    if (event.tool) row.tools = (row.tools ?? 0) + 1;
    if (event.tokens) row.tokens = (row.tokens ?? 0) + event.tokens;
    if (event.status) {
      delete row.stop;
      delete row.send;
      row.status = event.status;
      row.end = Date.now();
      if (onFrame && event.result != null) {
        row.result = resultText(event.result).slice(0, 4000);
        // The foreground view appends the longer result after the transcript.
        if (row.transcript?.at(-1) === row.result.slice(0, transcriptEntryLimit)) row.transcript.pop();
      }
    }
    if (event.finished) {
      const last = row.pending?.get(event.finished);
      row.pending?.delete(event.finished);
      const current = row.pending && [...row.pending.values()].at(-1);
      if (current) row.activity = current;
      else if (last) row.activity = event.failed ? last + " failed" :
        last.startsWith("read ") ? "Read " + last.slice(5) : last + " completed";
      if (last && event.failed) activity = last + " failed";
    }
    if (activity) {
      const line = clean(activity);
      if (onFrame && (!event.finished || event.failed)) {
        (row.history ??= []).push(line.slice(0, 512));
        if (row.history.length > 50) row.history.shift();
      }
      // The terminal view already fits activity to the actual column budget.
      if (!event.finished) row.activity = onFrame ? line.slice(0, 512) : line.length > 32 ? line.slice(0, 10) + "…" + line.slice(-21) : line;
      if (event.tool) (row.pending ??= new Map()).set(event.tool, row.activity);
      const entry = row.stage + " · " + line;
      if (history.at(-1) !== entry) history.push(entry);
      if (history.length > 5) history.shift();
    }
    latest = { stage, activity };
    if (event.id && !timer) timer = setInterval(render, 1000).unref();
    if (event.status && [...rows.values()].every(item => item.status)) {
      clearInterval(timer);
      timer = undefined;
    }
    render();
  };
}

// Each invocation owns one row, even when two agents have the same assignment.
export async function trackReviewer(progress, stage, run, stop) {
  const id = Symbol(stage);
  const update = (name, activity, event) => progress(name, activity, { ...event, id });
  try {
    update(stage, undefined, { stop });
    // A lead can return a diagnostic to the caller even when its review failed.
    let status = "Done";
    const answer = await run(update, () => { status = "Failed"; });
    update(stage, undefined, { status, result: answer });
    return answer;
  } catch (error) {
    update(stage, undefined, { status: error.name === "AbortError" ? "Stopped" : "Failed", result: error.message });
    throw error;
  }
}
