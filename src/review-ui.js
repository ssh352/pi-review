import { getMarkdownTheme } from "@earendil-works/pi-coding-agent";
import { Container, Input, Markdown, matchesKey, Text, truncateToWidth, visibleWidth, wrapTextWithAnsi } from "@earendil-works/pi-tui";
import { duration, reviewerProgress, rowText, tokens } from "./progress.js";

function statistics({ rows, start }) {
  const tools = rows.reduce((n, row) => n + (row.tools ?? 0), 0);
  const count = rows.reduce((n, row) => n + (row.tokens ?? 0), 0);
  const time = duration(Date.now() - start);
  return [tools && tools + (tools === 1 ? " tool" : " tools"), time, count && tokens(count) + " tokens"].filter(Boolean).join(" · ");
}

function summary(job, width, theme) {
  const active = job.rows.filter(row => !row.status);
  const current = active.find(row => row.activity) ?? active[0];
  const activity = current?.stage === "Review" ? current.activity ?? "Reviewing changes" :
    current?.stage.startsWith("Finder: ") ? "Finding candidates" :
    current?.stage.startsWith("Verify: ") ? "Verifying candidates" : current?.stage;
  const stats = statistics(job);
  const agents = active.length + (active.length === 1 ? " agent" : " agents");
  const label = theme.fg("accent", "◯ code-review") + "  ← " + agents;
  const space = width - visibleWidth(label) - 2;
  const middle = space >= stats.length ? stats : duration(Date.now() - job.start);
  const title = activity && space >= middle.length + 10
    ? truncateToWidth(activity, space - middle.length - 3) + " · " : "";
  return truncateToWidth(label + (space >= middle.length ? "  " + title + middle : ""), width);
}

function supportsStatusSymbols() {
  const { TERM, TERM_PROGRAM, WT_SESSION, TERMINUS_SUBLIME, ConEmuTask, TERMINAL_EMULATOR } = process.env;
  if (process.platform !== "win32") return TERM !== "linux";
  return WT_SESSION || TERMINUS_SUBLIME || ConEmuTask === "{cmd::Cmder}" || TERMINAL_EMULATOR === "JetBrains-JediTerm" ||
    ["Terminus-Sublime", "vscode"].includes(TERM_PROGRAM) ||
    ["xterm-256color", "alacritty", "rxvt-unicode", "rxvt-unicode-256color"].includes(TERM);
}

// Claude Code asks for a second chord within three seconds.
function stopAllShortcut(job, data, tui) {
  function expire() {
    job.prefixUntil = 0;
    job.noticeTimer = setTimeout(() => {
      job.noticeTimer = undefined;
      tui.requestRender();
    }, 3000);
    tui.requestRender();
  }

  const now = Date.now();
  clearTimeout(job.prefixTimer);
  // Input may arrive before the timer runs on a busy event loop.
  if (job.prefixUntil && job.prefixUntil <= now) expire();
  const prefix = job.prefixUntil;
  job.prefixUntil = 0;
  if (prefix) {
    // Ctrl+X Ctrl+B returns to the list just like Ctrl+B.
    if (matchesKey(data, "ctrl+b")) return false;
    if (matchesKey(data, "ctrl+k")) {
      if (job.confirmUntil >= now) job.controller.abort();
      else job.confirmUntil = now + 3000;
    }
    // Consume invalid chords before a plain key like x can stop an agent.
    return true;
  }
  if (matchesKey(data, "ctrl+x")) {
    clearTimeout(job.noticeTimer);
    job.noticeTimer = undefined;
    job.prefixUntil = now + 3000;
    job.prefixTimer = setTimeout(expire, 3000);
    return true;
  }
  return false;
}

function stopAllHint(job, width) {
  if (job.noticeTimer) {
    const notice = "ctrl+x cancelled — no next key within 3s";
    return visibleWidth(notice) < width ? notice : "ctrl+x cancelled";
  }
  if (job.confirmUntil < Date.now()) return "";
  const full = "ctrl+x ctrl+k again to stop agents";
  if (full.length < width) return full;
  return width >= 19 ? "Repeat to stop all" : "Stop all?";
}

function footer(help, width) {
  // Keep the exit key visible. Drop the long shortcut before shortening labels.
  const compact = help.filter(item => item !== "ctrl+x ctrl+k stop all agents");
  for (const line of [help.join("   "), help.join(" "), compact.join(" ")]) {
    if (visibleWidth(line) < width) return line;
  }
  while (compact.length > 1 && visibleWidth(compact.join(" ")) >= width) {
    compact.splice(-2, 1);
  }
  return compact.join(" ");
}

function inspector(job, tui, theme, close) {
  const [tick, cross] = supportsStatusSymbols() ? ["✔", "✘"] : ["√", "×"];
  function agentLine(row, now, width, selected) {
    const completed = row.status === "Done";
    const icon = completed ? tick : row.status ? cross : "●";
    const color = completed ? "success" : row.status === "Stopped" ? "warning" : row.status ? "error" : "accent";
    const label = rowText(completed ? { ...row, status: "Completed" } : row, now, width);
    return theme.fg(color, icon) + " " + (selected ? theme.bold(label) : label);
  }

  // Keep drafts separate even when two reviewers share the same description.
  function editor(row) {
    const drafts = job.drafts ??= new WeakMap();
    if (!drafts.has(row)) {
      const input = new Input({ prompt: "❯ ", placeholder: "Message reviewer…" });
      input.focused = true;
      input.onSubmit = value => {
        const text = value.trim();
        if (text && row.send?.(text)) input.setValue("");
      };
      drafts.set(row, input);
    }
    return drafts.get(row);
  }

  let selected = Math.max(0, job.rows.findIndex(row => !row.status));
  let mode = "list", offset = 0;
  job.prefixUntil = 0;
  job.confirmUntil = -1;
  return {
    invalidate() {},
    handleInput(data) {
      const key = name => matchesKey(data, name);
      const row = job.rows[selected];
      if (stopAllShortcut(job, data, tui)) return tui.requestRender();
      if (key("escape") || (mode !== "foreground" && key("left")) || (mode === "foreground" && key("ctrl+b"))) {
        if (mode === "list") return close();
        mode = "list";
      } else if (mode === "foreground" && !key("up") && !key("down")) {
        if (row.send) {
          // Input strips newlines from pasted text. Preserve word boundaries
          // without changing a standalone Enter key.
          editor(row).handleInput(data.length > 1 ? data.replace(/\r\n?|\n/g, " ") : data);
          if (key("enter")) offset = 0;
        }
      } else if (key("x") && row && !row.status) {
        // A child has its own cancellation scope. The lead owns the review.
        if (row.stop) row.stop();
        else job.controller.abort();
      } else if (key("f") && row && !row.status) {
        mode = "foreground";
        offset = 0;
      } else if (mode === "list" && (key("enter") || key("right"))) {
        mode = "detail";
        offset = 0;
      } else if (key("up") || key("down")) {
        const step = key("up") ? -1 : 1;
        if (mode === "foreground") offset = Math.max(0, offset - step);
        else if (mode === "detail") offset = Math.max(0, offset + step);
        else selected = Math.max(0, Math.min(selected + step, job.rows.length - 1));
      }
      tui.requestRender();
    },
    render(width) {
      const { rows } = job;
      const now = Date.now();
      const row = rows[selected];
      const input = mode === "foreground" && row.send ? editor(row) : undefined;
      const height = Math.max(1, tui.terminal.rows - 2 - (input ? 1 : 0));
      const active = rows.filter(item => !item.status).length;
      const heading = mode === "foreground" ? "Viewing agent · " + row.stage :
        "Local agents · " + active + (active === 1 ? " active agent" : " active agents");
      const stop = row && !row.status ? ["x stop"] : [];
      const actions = stop.length ? ["f foreground", ...stop] : [];
      const stopAll = active > 1 ? ["ctrl+x ctrl+k stop all agents"] : [];
      let lines, help;
      if (mode === "foreground") {
        lines = [agentLine(row, now, undefined, true), ...(row.transcript ?? []), ...(row.result ? [row.result] : [])]
          .flatMap(line => wrapTextWithAnsi(line, Math.max(1, width - 2)));
        offset = Math.min(offset, Math.max(0, lines.length - height));
        lines = lines.slice(Math.max(0, lines.length - offset - height), lines.length - offset);
        if (input) lines.push(...input.render(Math.max(1, width - 2)));
        help = [row.queued ? row.queued + (row.status ? " unsent" : " queued") : "",
          input ? "enter send" : "", "↑↓ scroll", "ctrl+b background", ...stopAll, "esc back"].filter(Boolean);
      } else if (mode === "detail" && row) {
        const result = [];
        if (row.result && row.status === "Failed") {
          result.push("", theme.fg("error", theme.bold("Error")), theme.fg("error", row.result));
        } else if (row.result) result.push(row.result);
        lines = [agentLine(row, now, undefined, true), ...result, ...(row.history ?? []).toReversed()]
          .flatMap(line => wrapTextWithAnsi(line, Math.max(1, width - 2)));
        offset = Math.min(offset, Math.max(0, lines.length - height));
        lines = lines.slice(offset, offset + height);
        help = ["↑↓ scroll", ...actions, ...stopAll, "esc back"];
      } else {
        const first = Math.max(0, Math.min(rows.length - height, selected - Math.floor(height / 2)));
        lines = rows.slice(first, first + height).map((item, i) => {
          const focused = first + i === selected;
          return (focused ? "❯ " : "  ") + agentLine(item, now, width - 5, focused);
        });
        help = ["↑↓ select", "enter view", ...actions, ...stopAll, "esc close"];
      }
      const hint = stopAllHint(job, width) || footer(help, width);
      return [theme.fg("accent", heading), ...lines, theme.fg("muted", hint)]
        .map(line => truncateToWidth(" " + line, width));
    },
  };
}

// The inspector belongs to the running background review.
export function registerReviewUI(pi) {
  let current, pending;
  async function inspect(ctx) {
    const job = current;
    if (!job?.rows.length || ctx.mode !== "tui") return ctx.ui.notify("No active review agents.", "info");
    if (job.close) return;
    try {
      await ctx.ui.custom((tui, theme, _keys, done) => {
        job.close = done;
        return inspector(job, tui, theme, done);
      }, { overlay: true, overlayOptions: { width: "100%", maxHeight: "100%" } });
    } finally {
      clearTimeout(job.prefixTimer);
      clearTimeout(job.noticeTimer);
      job.noticeTimer = job.close = undefined;
    }
  }
  const description = "Inspect code review agents";
  pi.registerShortcut("alt+a", { description, handler: inspect });
  pi.registerCommand("review-agents", { description, handler: (_args, ctx) => inspect(ctx) });
  pi.registerMessageRenderer("code-review", (message, { outputPad }, theme) => {
    if (!message.details?.stats) return;
    const view = new Container();
    view.addChild(new Text(theme.bold("⏺ Code review") + theme.fg("muted", " · " + message.details.stats), outputPad, 0));
    view.addChild(new Markdown(message.content, outputPad, 0, getMarkdownTheme()));
    return view;
  });

  function clear() {
    const job = current;
    current = pending = undefined;
    job?.close?.();
    job?.ui.setWidget("code-review", undefined);
  }
  function cancel() {
    const job = current;
    clear();
    job?.controller.abort();
  }
  pi.on("session_tree", cancel);
  pi.on("session_shutdown", cancel);
  // The launch turn runs through Pi's tool hooks. Start workers after Pi has
  // restored the chat model and released its foreground cancellation signal.
  pi.on("agent_settled", event => {
    if (!pending) return;
    const run = pending;
    pending = undefined;
    if (event.aborted) return cancel();
    void run(current);
  });

  return {
    get running() { return !!current; },
    queue(ctx, effort, work) {
      cancel();
      current = { effort, ui: ctx.ui, rows: [], start: Date.now(), controller: new AbortController() };
      pending = async job => {
        const { signal } = job.controller;
        let redraw, content, details;
        job.ui.setWidget("code-review", (tui, theme) => {
          redraw = () => tui.requestRender();
          // Left is free only when the prompt is empty. Leave cursor movement
          // and any other extension's dialogs alone.
          const editor = tui.getFocusedComponent();
          const dispose = job.ui.onTerminalInput(data => {
            if (tui.hasOverlay() || tui.getFocusedComponent() !== editor || job.close) return;
            if (!matchesKey(data, "left") || job.ui.getEditorText()) return;
            void inspect(ctx);
            return { consume: true };
          });
          return { dispose, invalidate() {}, render: width => job.close ? [] : [summary(job, width, theme)] };
        });
        const progress = reviewerProgress(undefined, rows => {
          job.rows = rows;
          if (job === current) redraw?.();
        });
        try {
          const result = await work(signal, progress);
          content = result.content[0].text;
          // Pi excludes custom message details from session totals. The launch
          // tool has already returned, so background usage stays with the report.
          details = { ...result.details, usage: result.usage };
        } catch (error) {
          content = "Review failed. " + error.message;
        }
        if (job !== current) return;
        clear();
        if (signal.aborted) content = "Review stopped.";
        for (const row of job.rows) {
          if (row.queued) content += "\n\n" + row.stage + ": " + row.queued +
            (row.queued === 1 ? " message was" : " messages were") + " not delivered.";
        }
        pi.sendMessage({ customType: "code-review", display: true, content,
          details: { ...details, stats: job.effort + " · " + statistics(job) } }, { triggerTurn: false });
      };
    },
  };
}
