import { getMarkdownTheme } from "@earendil-works/pi-coding-agent";
import { Container, Markdown, matchesKey, Text, truncateToWidth, visibleWidth, wrapTextWithAnsi } from "@earendil-works/pi-tui";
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
  const hint = theme.fg("muted", "  alt+a");
  const space = width - visibleWidth(label + hint) - 2;
  const middle = space >= stats.length ? stats : duration(Date.now() - job.start);
  const title = activity && space >= middle.length + 10
    ? truncateToWidth(activity, space - middle.length - 3) + " · " : "";
  return truncateToWidth(label + (space >= middle.length ? "  " + title + middle : "") + hint, width);
}

function supportsStatusSymbols() {
  const { TERM, TERM_PROGRAM, WT_SESSION, TERMINUS_SUBLIME, ConEmuTask, TERMINAL_EMULATOR } = process.env;
  if (process.platform !== "win32") return TERM !== "linux";
  return WT_SESSION || TERMINUS_SUBLIME || ConEmuTask === "{cmd::Cmder}" || TERMINAL_EMULATOR === "JetBrains-JediTerm" ||
    ["Terminus-Sublime", "vscode"].includes(TERM_PROGRAM) ||
    ["xterm-256color", "alacritty", "rxvt-unicode", "rxvt-unicode-256color"].includes(TERM);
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

  let selected = Math.max(0, job.rows.findIndex(row => !row.status));
  let detail = false, offset = 0;
  return {
    invalidate() {},
    handleInput(data) {
      const key = name => matchesKey(data, name);
      if (key("escape") || key("left")) {
        if (!detail) return close();
        detail = false;
      } else if (key("enter") || key("right")) {
        detail = true;
        offset = 0;
      } else if (key("up") || key("down")) {
        const step = key("up") ? -1 : 1;
        if (detail) offset = Math.max(0, offset + step);
        else selected = Math.max(0, Math.min(selected + step, job.rows.length - 1));
      } else if (key("x") && !detail) {
        job.controller.abort();
      }
      tui.requestRender();
    },
    render(width) {
      const { rows } = job;
      const height = Math.max(1, tui.terminal.rows - 2);
      const now = Date.now();
      const row = rows[selected];
      const active = rows.filter(item => !item.status).length;
      const heading = "Review agents · " + job.effort + " · " + active + " running · " + (selected + 1) + "/" + rows.length;
      let lines, help;
      if (detail && row) {
        const result = [];
        if (row.result && row.status === "Failed") {
          result.push("", theme.fg("error", theme.bold("Error")), theme.fg("error", row.result));
        } else if (row.result) result.push(row.result);
        lines = [agentLine(row, now, undefined, true), ...result, ...(row.history ?? []).toReversed()]
          .flatMap(line => wrapTextWithAnsi(line, Math.max(1, width - 2)));
        offset = Math.min(offset, Math.max(0, lines.length - height));
        lines = lines.slice(offset, offset + height);
        help = "↑↓ scroll   esc back";
      } else {
        const first = Math.max(0, Math.min(rows.length - height, selected - Math.floor(height / 2)));
        lines = rows.slice(first, first + height).map((item, i) => {
          const focused = first + i === selected;
          return (focused ? "❯ " : "  ") + agentLine(item, now, width - 5, focused);
        });
        help = "↑↓ select   enter details   esc close   x stop review";
      }
      return [theme.fg("accent", heading), ...lines, theme.fg("muted", help)]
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
    await ctx.ui.custom((tui, theme, _keys, done) => {
      job.close = done;
      return inspector(job, tui, theme, done);
    }, { overlay: true, overlayOptions: { width: "100%", maxHeight: "100%" } });
    job.close = undefined;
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
            if (!matchesKey(data, "left") || tui.hasOverlay() || tui.getFocusedComponent() !== editor ||
                job.ui.getEditorText() || job.close) return;
            void inspect(ctx);
            return { consume: true };
          });
          return { dispose, invalidate() {}, render: width => [summary(job, width, theme)] };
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
        pi.sendMessage({ customType: "code-review", display: true, content,
          details: { ...details, stats: job.effort + " · " + statistics(job) } }, { triggerTurn: false });
      };
    },
  };
}
