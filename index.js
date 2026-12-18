import { join, resolve } from "node:path";
import { randomUUID } from "node:crypto";
import { stat } from "node:fs/promises";
import { homedir } from "node:os";
import { getAgentDir, SettingsManager } from "@earendil-works/pi-coding-agent";
import { Container, Text } from "@earendil-works/pi-tui";
import { Type } from "typebox";
import { parseReview, reviewSettings, thinkingNotice, unquote } from "./src/options.js";
import { diffPage, gitLabReference, reviewDiff, reviewHost, reviewTarget, stagedPath } from "./src/diff.js";
import { registerReviewUI } from "./src/review-ui.js";
import { foregroundDispatch } from "./src/dispatch.js";
import { foregroundReview, planFor, runWorkflow, simplifyReview } from "./src/workflow.js";
import { forkReviewer, makeReviewer, reviewerProgress, ReviewUsage, reviewRetryPolicy } from "./src/worker.js";
import { forkReport, formatFindings } from "./src/parse.js";
import { cellFor, reviewLimit } from "./src/cells.js";
import { reportedFindings, reportParameters } from "./src/schema.js";
import { checkpointInstructions, registerRewind } from "./src/rewind.js";

const fixInstruction = "Apply the actionable findings to the working tree. Check each finding against the current files, preserve intended behavior, and keep edits within the reviewed scope. Skip stale, incorrect or out-of-scope suggestions. Check the edits and summarize what you fixed or skipped. Leave commits and pushes to the user.";
function commentInstruction(host, target) {
  if (host === "GitHub") return "Post each anchored finding using the GitHub inline-comment tool. Include a suggestion block only when it fully fixes the issue. Fall back to gh api for inline PR comments if needed. Report actual posting outcomes.";
  if (host === "GitLab") {
    const mr = gitLabReference(target);
    const id = mr.id;
    const repo = mr.repo ? " with -R " + JSON.stringify(mr.repo) : " from the current checkout";
    return "Post one general GitLab MR note using glab mr note " + id + repo + ". Include each file and line, the issue and the suggested fix. Report the actual outcome.";
  }
  return "Show findings in Pi and tell the user --comment was ignored because this target is local.";
}

const reviewMarker = message => message.role === "custom" && message.customType === "code-review" &&
  message.details?.isolatedReview;
const finalReviewReply = message => message?.role === "assistant" &&
  !message.content.some(part => part.type === "toolCall");

async function attachmentCalls(cwd, attachments, tools) {
  return Promise.all(attachments.map(async ({ mention, args }) => {
    const path = args.path === "~" || args.path.startsWith("~/") ? join(homedir(), args.path.slice(1)) : args.path;
    const directory = await stat(resolve(cwd, path)).then(info => info.isDirectory(), () => false);
    if (directory && tools.includes("ls")) return { mention, name: "ls", args: { path } };
    if (directory && tools.includes("bash")) {
      const quoted = "'" + path.replaceAll("'", "'\\''") + "'";
      return { mention, name: "bash", args: { command: "ls -1A -- " + quoted } };
    }
    if (!directory && tools.includes("read")) return { mention, name: "read", args };
    return { mention };
  }));
}

async function branchPullRequest(ctx, branch, signal) {
  if (!ctx.tools.some(tool => tool.name === "bash")) return;
  const quotedBranch = "'" + branch.replaceAll("'", "'\\''") + "'";
  const outcome = await ctx.executeTool("bash", {
    command: "gh pr view --json url,headRefName,state -- " + quotedBranch,
  }, { signal });
  signal?.throwIfAborted();
  if (outcome.isError) return;
  try {
    const response = outcome.result.content.filter(block => block.type === "text").map(block => block.text).join("\n");
    const { url, headRefName, state } = JSON.parse(response);
    if (headRefName === branch && state === "OPEN" && await reviewHost(ctx.cwd, url, signal) === "GitHub") return url;
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
  }
}

function retryFor(pi, text) {
  const settings = pi.getSettings();
  return reviewRetryPolicy(SettingsManager.inMemory(settings).getRetrySettings(), settings, text);
}

async function textReview(ctx, scope, { effort, stated, runSignal, progress, usage, retry, notices }) {
  const cell = cellFor(effort);
  const subagents = planFor(cell).kind === "fanout";
  // The lead controls delegation in both modes. Backgrounding only changes
  // how Pi runs the review and delivers its progress and report.
  const delegationErrors = [];
  const stopped = [];
  const review = forkReviewer(ctx, scope, effort, runSignal, progress, {
    subagents, usage, retry,
    onReviewerStopped: description => stopped.push(description),
    onDelegationError: message => delegationErrors.push(message),
  });
  const gather = scope.patch === undefined
    ? "## Gather the diff\nInterpret the supplied review target. Use read_review_diff for each file or revision it refers to, following all diff cursors. " +
      (scope.branch ? "Choose the comparison that represents the named branch in this checkout. Use an explicit base...head or base..head range in read_review_diff. " : "") +
      "Use file reads for context. If the scope cannot be resolved, explain what is missing."
    : scope.staged ? "## Gather the diff\nReview the captured staged changes in Git's index. Use the working copy only for context and distinguish it from the index." : undefined;
  const recipe = foregroundReview(cell, stated, { subagents, typed: false, captured: true, gather });
  const empty = cell === "low" ? "(none)" : "[]";
  const answer = scope.patch?.trim() === "" && !scope.attachments?.length ? empty :
    await review("Review", [recipe, ctx.reviewActions?.instructions].filter(Boolean).join("\n\n"));
  const report = forkReport(answer);
  const findings = report.findings ?? (["(none)", "No findings."].includes(answer) ? [] : undefined);
  const launchNotice = delegationErrors.length ? "Pi reported " + delegationErrors.length +
    (delegationErrors.length === 1 ? " failed reviewer attempt. " : " failed reviewer attempts. ") + delegationErrors[0] : undefined;
  const text = [...notices, launchNotice, ...stopped.map(name => name + " stopped by user."),
    ctx.printRawReport ? answer : report.text]
    .filter(Boolean).join("\n\n");
  return { content: [{ type: "text", text }], usage: usage.total,
    details: { effort, limit: stated, findings, answer, ...(stopped.length ? { stopped } : {}), ...(delegationErrors.length ? { delegationErrors } : {}),
      ...(ctx.printRawReport !== undefined ? { foreground: true } : {}) } };
}

export default function register(pi) {
  const dispatch = foregroundDispatch(pi);
  const reviews = registerReviewUI(pi);
  const rewind = registerRewind(pi);
  const pendingReviews = new Map();
  const pendingSimplifies = new Set();
  const deferredInputs = [];
  let sessionShutdown = new AbortController();
  let borrowedEffort;
  let nativeChildModel;
  let isolatedReview;
  function startReview(event, recipe, thinking, childModel, attachmentReads, isolated) {
    if (event.streamingBehavior) return { action: "transform", text: recipe };
    const label = "`" + event.text.trim() + "`";
    pendingReviews.set(label, { recipe, thinking, childModel, attachmentReads, isolated });
    return { action: "transform", text: label };
  }
  function restoreEffort() {
    isolatedReview = undefined;
    nativeChildModel = undefined;
    if (borrowedEffort && pi.getThinkingLevel() === borrowedEffort.active) {
      pi.setThinkingLevel(borrowedEffort.previous);
    }
    borrowedEffort = undefined;
  }
  pi.on("before_agent_start", async (event, ctx) => {
    if (pendingSimplifies.delete(event.prompt)) {
      rewind.start(ctx);
      return;
    }
    const review = pendingReviews.get(event.prompt);
    if (!review) return;
    pendingReviews.delete(event.prompt);
    if (review.request) {
      await dispatch.start(ctx, review.request, review.actions, review.notices);
      return;
    }
    nativeChildModel = review.childModel;
    if (review.isolated) {
      const { appendSystemPrompt, customPrompt } = event.systemPromptOptions;
      isolatedReview = { id: randomUUID(), customPrompt, appendSystemPrompt };
      await dispatch.startRestricted(ctx, review.attachmentReads, review.thinking, retryFor(pi, true));
    } else {
      const previous = pi.getThinkingLevel();
      if (review.thinking && previous !== review.thinking) {
        pi.setThinkingLevel(review.thinking);
        borrowedEffort = { previous, active: pi.getThinkingLevel() };
      }
      if (review.attachmentReads.length) await dispatch.startAttachments(ctx, review.attachmentReads);
    }
    return { message: { customType: "code-review", content: review.recipe, display: false,
      details: { isolatedReview: isolatedReview?.id } } };
  });
  pi.on("context_with_system", ({ messages }) => {
    if (isolatedReview) {
      const start = messages.findLastIndex(message => reviewMarker(message) === isolatedReview.id);
      if (start < 0) return;
      return { messages: messages.flatMap((message, index) => {
        if (message.role === "system") {
          const sections = { ...message.sections };
          if (sections.addendum === "<addendum>\n" + isolatedReview.appendSystemPrompt + "\n</addendum>") delete sections.addendum;
          if (isolatedReview.customPrompt && sections.preamble === isolatedReview.customPrompt) {
            sections.preamble = "You are an independent code reviewer. Follow the review assignment and use only the tools enabled for this session.";
          }
          return [{ ...message, sections }];
        }
        return index >= start ? [message] : [];
      }) };
    }
    // Pi can exclude extension context from the provider while keeping the
    // original transcript available for history and local inspection.
    if (!messages.some(reviewMarker)) return;
    let reviewing = false;
    return { messages: messages.filter(message => {
      if (reviewMarker(message)) {
        reviewing = true;
        return false;
      }
      if (!reviewing || message.role === "system") return true;
      if (message.role === "user") {
        reviewing = false;
        return true;
      }
      if (finalReviewReply(message)) {
        reviewing = false;
        return true;
      }
      return false;
    }) };
  });
  pi.on("session_before_compact", () => {
    if (isolatedReview) return { cancel: true };
  });
  pi.on("agent_before_settle", event => {
    if (!isolatedReview) return;
    const entries = event.context.contextEntries;
    const start = entries.findLastIndex(entry => entry.messages.some(message => reviewMarker(message) === isolatedReview.id));
    if (start < 0) return;
    const review = entries.slice(start);
    const reply = review.findLast(entry => entry.messages.some(finalReviewReply));
    return { entries: review.filter(entry => entry !== reply &&
      (entry.sourceEntry.type === "custom_message" ||
        entry.messages.some(message => message.role === "assistant" || message.role === "toolResult")))
      .map(entry => ({ type: "context_edit", targetId: entry.sourceEntry.id, replacement: null })) };
  });
  pi.on("tool_call", event => {
    if (rewind.running && (event.toolName === "edit" || event.toolName === "write")) {
      return { block: true, reason: "Use the checkpointed file tools for /simplify." };
    }
    if (!nativeChildModel || event.toolName !== "subagent") return;
    const args = event.input;
    if (args.action) return;
    const setChildModel = child => {
      if (!child?.agent) return;
      // A bare model lets an explicitly selected profile supply its own effort.
      child.model = child.agent === "reviewer" ? nativeChildModel.qualified : nativeChildModel.model;
    };
    if (args.agent) setChildModel(args);
    const tasks = args.workflow === "parallel" ? args.args?.tasks : args.tasks;
    if (Array.isArray(tasks)) tasks.forEach(setChildModel);
    if (Array.isArray(args.chain)) {
      for (const step of args.chain) {
        if (Array.isArray(step?.parallel)) step.parallel.forEach(setChildModel);
        else setChildModel(step);
      }
    }
    // The native workflow runner forwards this default to each materialized
    // child, including launches computed inside a file or reply-block script.
    if (args.workflow || args.options?.script) args.model = nativeChildModel.qualified;
  });
  pi.on("session_start", rewind.recoverTools);
  pi.on("session_tree", rewind.recoverTools);
  pi.on("session_shutdown", async () => {
    sessionShutdown.abort();
    sessionShutdown = new AbortController();
    pendingReviews.clear();
    pendingSimplifies.clear();
    deferredInputs.length = 0;
    await rewind.stop();
    restoreEffort();
  });
  pi.on("agent_settled", async (event, ctx) => {
    await rewind.stop(ctx);
    restoreEffort();
    if (event.aborted) deferredInputs.length = 0;
    const input = deferredInputs.shift();
    if (input) pi.sendUserMessage(input, { expandPromptTemplates: true });
  });

  pi.on("input", async (event, ctx) => {
    const match = /^\/(code-review|review|simplify)(?:\s+([\s\S]*))?$/.exec(event.text.trim());
    // A fork has its own conversation. Give input received during it a real
    // session turn. Keep simplify and its checkpoint scoped to one run.
    if (event.streamingBehavior && (dispatch.running || isolatedReview || rewind.running || match)) {
      deferredInputs.push([{ type: "text", text: event.text }, ...(event.images ?? [])]);
      if (ctx.hasUI) ctx.ui.notify("Queued for the next turn.", "info");
      return { action: "handled" };
    }
    if (!match) return { action: "continue" };
    const raw = match[2] || "";
    if (match[1] === "simplify") {
      const builtIn = pi.getActiveTools().includes("pi_review_changes");
      const target = /^`([^`]+)`$/.exec(raw)?.[1] ?? (builtIn ? unquote(raw) : raw.trim());
      if (raw === "``" || stagedPath(target) === "``") {
        const message = "Empty /simplify target. Supply a path or omit the target to clean the whole diff.";
        if (ctx.hasUI) ctx.ui.notify(message, "warning");
        else console.error(message);
        return { action: "handled" };
      }
      const text = simplifyReview(target, builtIn) + "\n" + checkpointInstructions;
      pendingSimplifies.add(text);
      return { action: "transform", text };
    }
    const parsed = parseReview(raw);
    let options;
    try {
      options = await reviewSettings(join(getAgentDir(), "extensions", "ssh352-pi-review"), parsed, ctx.thinkingLevel,
        { persist: ctx.mode === "tui", legacy: join(getAgentDir(), "ssh352-pi-review") });
    } catch (error) {
      return { action: "transform", text: "Tell the user their /" + match[1] + " command could not start: " + error.message };
    }
    const tools = pi.getActiveTools();
    const thinking = options.effort;
    const cell = cellFor(thinking);
    const typed = ctx.mode !== "print" && tools.includes("report_findings");
    const limit = reviewLimit(cell, options.limit, typed);
    if (options.reusedLimit) options.notices.push("Reusing --max-findings " + options.limit + ". Pass --max-findings default to restore the usual limit.");
    if (options.requestedLimit !== undefined && limit !== options.requestedLimit) options.notices.push("This review supports up to " + limit + " findings.");
    const clamped = parsed.effort ? undefined : thinkingNotice(ctx.model, thinking);
    if (clamped) options.notices.push(clamped);
    const { target, attachments } = await reviewTarget(ctx.cwd, options.target);
    if (attachments.length) options.target = unquote(target);
    const calls = await attachmentCalls(ctx.cwd, attachments, tools);
    const attachmentReads = calls.filter(call => call.name);
    const unavailable = calls.filter(call => !call.name);
    if (unavailable.length) options.notices.push("No enabled tool can read these attachments: " +
      unavailable.map(file => file.mention).join(", "));
    const host = options.target ? await reviewHost(ctx.cwd, options.target, ctx.signal) : undefined;
    const targetHint = host ? "The target is a " + host + (host === "GitLab" ? " merge request. Use glab." : " pull request. Use gh.") : "";
    if (options.comment) options.posting = commentInstruction(host, options.target);
    if (!typed && tools.includes("pi_review_changes")) {
      if (reviews.running) {
        ctx.ui.notify("A code review is already running. Use /review-agents to view it.", "info");
        return { action: "handled" };
      }
      const label = "`" + event.text.trim() + "`";
      pendingReviews.set(label, { request: { operation: "review", target: options.target, effort: options.effort, limit: options.limit, format: "text" },
        actions: { fix: options.fix, comment: options.comment, postingHost: options.comment && host, attachmentReads,
          instructions: [options.posting, options.fix && fixInstruction].filter(Boolean).join("\n\n") },
        notices: options.notices });
      return { action: "transform", text: label };
    }
    const outcomes = typed && options.fix
      ? "After applying fixes, call report_findings again with the original findings and each outcome: fixed, skipped, or no_change_needed. Do this before any prose summary, then give one line explaining each skipped finding." : "";
    const laterOutcomes = typed
      ? "If later work fixes a reported finding, update report_findings immediately after the edits and before summarizing, using the same findings with their fixed, skipped, or no_change_needed outcomes." : "";
    const useDiffTool = !tools.includes("bash") && tools.includes("pi_review_changes");
    const gather = useDiffTool ? "Read the diff by calling pi_review_changes with " +
      JSON.stringify({ operation: "review", target: options.target, format: "diff" }) +
      ". If the result gives a cursor, repeat the same call with that cursor until you have read every page." : undefined;
    // Structured reports and reviews without pi_review_changes use the session's
    // tools. An active subagent lets max verify findings independently.
    // Otherwise the lead checks all ten angles and verifies its own findings.
    const subagents = tools.includes("subagent");
    const plan = planFor(cell);
    const nativeParams = subagents && plan.kind === "fanout" &&
      pi.getAllTools().find(tool => tool.name === "subagent")?.parameters?.properties;
    const sessionModel = ctx.model && ctx.model.provider + "/" + ctx.model.id;
    const childModel = sessionModel && nativeParams?.model && nativeParams.agent
      ? { model: sessionModel, qualified: sessionModel + ":" + thinking } : undefined;
    const parts = [
      ...options.notices,
      options.target && "Review target: " + JSON.stringify(options.target),
      targetHint,
      "Run this " + options.effort + "-effort review directly with Pi's tools. " +
        (gather ? "Use pi_review_changes only to read the diff." : "Do not call pi_review_changes."),
    ];
    parts.push(foregroundReview(cell, limit, { typed, subagents, gather }));
    if (plan.angles) parts.push("The user-level Pi agent directory is " + JSON.stringify(resolve(getAgentDir())) +
      ". Include this path and the conventions instructions in any delegated conventions check.");
    if (childModel) parts.push("Use the read-only reviewer agent for standard finders, verifiers and the sweep. Its review model and effort are " +
      JSON.stringify(childModel.qualified) + ". If deliberately using a different read-only profile, pass the session model " +
      JSON.stringify(childModel.model) + " without an effort suffix on that child, including inside workflow scripts, so its profile supplies its effort. Wait for the findings before moving to the next phase.");
    if (options.fix) parts.push("After reporting, apply the in-scope fixes. Skip false positives and changes that alter intended behavior. Explain each skipped finding.");
    else parts.push("Read-only review. Leave the working tree untouched.");
    if (outcomes) parts.push(outcomes);
    if (laterOutcomes) parts.push(laterOutcomes);
    if (options.comment) parts.push(host ? options.posting :
      "If the target is a branch, check whether it identifies an open GitHub pull request before considering posting. Review that PR diff before posting inline findings. If there is no matching PR, print the findings locally.");
    else parts.push("Keep the findings in this session.");
    const text = parts.filter(Boolean).join("\n\n");
    return startReview(event, text, thinking, childModel, attachmentReads, !typed);
  });

  pi.registerTool({
    name: "report_findings", label: "Review findings",
    // The review runs in a fork by default. Enabling this tool runs it inline.
    defaultActive: /^(?:1|true|yes|on)$/i.test(process.env.PI_REVIEW_REPORT_FINDINGS ?? ""),
    description: "Present the ranked findings of a code review, or update the same findings with their fix outcomes.",
    parameters: reportParameters,
    // Upstream registers ReportFindings with `strict: !0` (chunk-00726.js:2295).
    // pi's equivalent is `prefer`: strict sampling whenever the provider offers
    // it, and a plain schema otherwise. `"require"` is pi's forcing mode and
    // throws `requires JSON-schema constrained sampling, but strict tools are
    // unsupported` both on providers without strict support (the chat-completions
    // default is off) and on a schema that cannot be made strict, which would
    // break the review there. pi's own built-in tools ship `strict: "prefer"` too.
    constrainedSampling: { type: "json_schema", strict: "prefer" },
    renderCall(args, theme) {
      const count = args.findings?.length;
      const label = count === undefined ? "" : " · " + count + (count === 1 ? " finding" : " findings");
      return new Text(theme.bold("Review findings") + (args.level ? " · " + args.level : "") + label, 0, 0);
    },
    renderResult(result) {
      const text = result.details?.findings ? formatFindings(result.details.findings) : result.content.map(block => block.text).join("\n");
      return new Text(text, 0, 0);
    },
    async execute(_id, args) {
      return reportedFindings(args);
    },
  });

  pi.registerTool({
    name: "pi_review_changes", label: "Review changes",
    prepareLoadout: rewind.prepareLoadout,
    description: "Review a Git diff using the current Pi model. Effort runs from low (one pass) to max (fan-out, verify, sweep); the effort table picks the cell. Simplify finds behavior-preserving cleanups. All worker agents are read-only.",
    parameters: Type.Object({
      operation: Type.Union([Type.Literal("review"), Type.Literal("simplify")]),
      target: Type.String({ description: "Empty for the current diff, otherwise a PR, merge request, branch or path." }),
      effort: Type.Optional(Type.Union([
        Type.Literal("low"), Type.Literal("medium"), Type.Literal("high"), Type.Literal("xhigh"), Type.Literal("max"),
      ], { description: "Review effort. The effort table picks the cell; low runs one pass, medium/high inline angles with dedup, xhigh/max fan out and verify." })),
      limit: Type.Optional(Type.Union([Type.Integer({ minimum: 1 }), Type.Literal("all")])),
      format: Type.Optional(Type.Union([Type.Literal("text"), Type.Literal("diff")], { description: "text runs a foreground fork. diff returns the patch for the current reviewer to inspect." })),
      cursor: Type.Optional(Type.String({ description: "Continuation from the previous diff page." })),
      staged: Type.Optional(Type.Boolean({ description: "Read the staged changes in Git's index." })),
    }),
    renderCall(args, theme) {
      const title = args.format === "diff" ? "Read review diff" : args.operation === "simplify" ? "Simplify" : "Code review";
      return new Text([theme.bold(title), args.effort, args.target].filter(Boolean).join(" · "), 0, 0);
    },
    renderResult(result, { expanded, isPartial }) {
      if (isPartial && expanded && result.details?.expanded) return new Text(result.details.expanded, 0, 0);
      if (!isPartial && !expanded && result.details?.foreground) return new Container();
      return new Text(result.content.filter(block => block.type === "text").map(block => block.text).join("\n"), 0, 0);
    },
    async execute(_id, request, signal, onUpdate, ctx) {
      ctx = dispatch.reviewerContext(ctx, _id);
      const progress = reviewerProgress(onUpdate);
      progress("Gather diff", request.target || "current working tree");
      const useFork = request.operation === "review" && request.format === "text";
      let scope = await reviewDiff(ctx.cwd, request.target, signal, { allowUnresolved: useFork, staged: request.staged });
      if (scope.branch && ctx.reviewActions?.comment) {
        const url = await branchPullRequest(ctx, scope.branch, signal);
        if (url) {
          try {
            scope = await reviewDiff(ctx.cwd, url, signal);
            ctx = Object.create(ctx, { reviewActions: { value: {
              ...ctx.reviewActions, postingHost: "GitHub",
              instructions: [commentInstruction("GitHub", url), ctx.reviewActions.fix && fixInstruction].filter(Boolean).join("\n\n"),
            } } });
          } catch (error) {
            signal?.throwIfAborted();
            ctx = Object.create(ctx, { reviewNotices: { value: [
              ...(ctx.reviewNotices ?? []), "The PR diff could not be retrieved. Reviewing the branch locally.",
            ] } });
          }
        }
      }
      if (request.format === "diff") return diffPage(scope.patch, request.cursor);
      if (!ctx.model) throw new Error("Select a model in Pi before starting a review.");
      const stop = new AbortController();
      const runSignal = AbortSignal.any([stop.signal, sessionShutdown.signal, ...(signal ? [signal] : [])]);
      const usage = new ReviewUsage();
      const retry = retryFor(pi, useFork);
      const effort = request.effort ?? "high";
      const cell = cellFor(effort);
      if (useFork) {
        const stated = reviewLimit(cell, request.limit, false);
        const notices = [...(ctx.reviewNotices ?? []), scope.scopeNotice].filter(Boolean);
        const run = (signal, progress) => textReview(ctx, scope, {
          effort, stated, runSignal: signal, progress, usage, retry, notices,
        });
        try {
          scope.attachments = [...(ctx.reviewActions?.images ?? [])];
          for (const { mention, name, args } of ctx.reviewActions?.attachmentReads ?? []) {
            runSignal.throwIfAborted();
            progress("Read attachment", mention);
            const outcome = await ctx.executeTool(name, args, { signal: runSignal });
            scope.attachments.push({ type: "text", text: "User-supplied attachment @" + mention +
              (outcome.isError ? " could not be read:" : ":") }, ...outcome.result.content);
          }
          if (ctx.mode === "tui" && ctx.reviewActions && !ctx.reviewActions.fix && !ctx.reviewActions.comment &&
              (scope.patch?.trim() !== "" || scope.attachments.length)) {
            runSignal.throwIfAborted();
            reviews.queue(ctx, effort, run);
            const text = [...notices, "Running in the background as @code-review"].join("\n\n");
            return { content: [{ type: "text", text }], details: { foreground: true } };
          }
          try {
            return await run(runSignal, progress);
          } catch (error) {
            if (runSignal.aborted) throw error;
            return { content: [{ type: "text", text: error.message ?? String(error) }], details: {}, usage: usage.total, isError: true };
          }
        } finally {
          stop.abort();
        }
      }
      const limit = request.operation === "simplify" ? (request.limit ?? "all") : reviewLimit(cell, request.limit, true);
      let findings = [];
      let coverage = { failedStages: [], deduplicated: true, narrative: "" };
      try {
        if (scope.patch.trim()) {
          const thinking = request.operation === "simplify"
            ? (ctx.thinkingLevel ?? pi.getThinkingLevel())
            : effort;
          const ask = makeReviewer(ctx, scope, thinking, runSignal, progress, { usage, retry });
          const sessionId = ctx.sessionManager.getSessionId();
          ({ findings, coverage } = await runWorkflow({ operation: request.operation, effort, limit, cell, sessionId }, ask, () => runSignal.aborted));
        }
      } catch (error) {
        if (signal?.aborted) throw error;
        coverage = {
          failedStages: [...coverage.failedStages, error?.message ?? String(error)],
          deduplicated: false,
          narrative: String(error?.lastText ?? "").slice(0, 4000),
        };
      } finally {
        stop.abort();
      }
      // A degraded run still answers: what survived, what each failed stage was,
      // and the reviewers' prose when nothing could be parsed.
      const degraded = coverage.failedStages.length > 0 || !coverage.deduplicated || coverage.narrative;
      // The reported verdict is upstream's enum, in upstream's case: 'CONFIRMED' |
      // 'PLAUSIBLE' (sdk-tools.d.ts:1093). REFUTED rows never reach the report.
      const reported = findings.map(finding =>
        finding.verdict ? { ...finding, verdict: String(finding.verdict).toUpperCase() } : finding,
      );
      const result = { operation: request.operation, target: scope.target || "current diff", remote: scope.remote, effort, limit, emptyDiff: !scope.patch.trim(), findings: reported, ...(degraded ? { coverage } : {}) };
      return { content: [{ type: "text", text: JSON.stringify(result) }], details: result, usage: usage.total };
    },
  });
}
