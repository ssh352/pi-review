import { join } from "node:path";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { parseReview, reviewSettings, unquote } from "./src/options.js";
import { reviewDiff } from "./src/diff.js";
import { inlineReview, runWorkflow } from "./src/workflow.js";
import { makeReviewer } from "./src/worker.js";

function reportPrompt(options, hasReviewTool) {
  const { operation, effort, target, limit, fix, comment } = options;
  const request = { operation, target, ...(operation === "review" ? { effort, limit } : {}) };
  const steps = [
    hasReviewTool
      ? "Call pi_review_changes once with exactly these arguments:\n" + JSON.stringify(request) + "\nThe tool gathers the diff and runs the reviewers. If the review fails, tell the user what failed."
      : inlineReview(options),
    "Report findings in English, most serious first. Give each file and line, the issue, and a concrete scenario or cost. If none were found, say so.",
  ];
  if (operation === "review") steps.push("Open the report with the selected " + effort + " effort and its finding limit (" + limit + ").");
  if (comment) steps.push(
    "The user requested --comment. For a GitHub PR target, post each finding as an inline comment with gh api or the active GitHub tool. Resolve the exact PR head and diff side, and post only comments that can be anchored. For a GitLab merge request, post one consolidated note with glab. For local targets or unavailable posting tools, show findings in Pi and explain which comments were skipped. Report actual posting outcomes.");
  if (fix || operation === "simplify") steps.push(
    "Apply the actionable findings to the working tree. Check each finding against the current files, preserve intended behavior, and keep edits within the reviewed scope. Skip stale, incorrect or out-of-scope suggestions. Check the edits and summarize what you fixed or skipped. Leave commits and pushes to the user.");
  if (!fix && operation === "review") steps.push("The user requested a report only. Leave working files untouched.");
  if (!comment) steps.push("Keep all results in this Pi session.");
  return steps.join("\n\n");
}

export default function register(pi) {
  pi.on("input", async (event) => {
    const match = /^\/(code-review|review|simplify)(?:\s+([\s\S]*))?$/.exec(event.text.trim());
    if (!match) return { action: "continue" };
    const raw = match[2] || "";
    const operation = match[1] === "simplify" ? "simplify" : "review";
    let options;
    try {
      options = operation === "simplify" ? { target: unquote(raw) }
        : await reviewSettings(join(getAgentDir(), "ssh352-pi-review"), parseReview(raw));
    } catch (error) {
      return { action: "transform", text: "Tell the user their /" + match[1] + " command could not start: " + error.message };
    }
    return { action: "transform", text: reportPrompt({ operation, ...options }, pi.getActiveTools().includes("pi_review_changes")) };
  });

  pi.registerTool({
    name: "pi_review_changes", label: "Review changes",
    description: "Review a Git diff using the current Pi model. Review uses high or max effort. Simplify finds behavior-preserving cleanups. All worker agents are read-only.",
    parameters: Type.Object({
      operation: Type.Union([Type.Literal("review"), Type.Literal("simplify")]),
      target: Type.String({ description: "Empty for the current diff, otherwise a PR, merge request, branch or path." }),
      effort: Type.Optional(Type.Union([Type.Literal("high"), Type.Literal("max")])),
      limit: Type.Optional(Type.Union([Type.Integer({ minimum: 1 }), Type.Literal("all")])),
    }),
    async execute(_id, request, signal, onUpdate, ctx) {
      if (!ctx.model) throw new Error("Select a model in Pi before starting a review.");
      const stop = new AbortController();
      const runSignal = signal ? AbortSignal.any([stop.signal, signal]) : stop.signal;
      const scope = await reviewDiff(ctx.cwd, request.target, runSignal);
      const effort = request.effort ?? "high";
      const limit = request.limit ?? (effort === "max" ? 15 : 10);
      const progress = stage => onUpdate?.({ content: [{ type: "text", text: stage }], details: { stage } });
      let findings = [];
      try {
        if (scope.patch.trim()) {
          const thinking = request.operation === "simplify" ? (ctx.thinkingLevel ?? pi.getThinkingLevel()) : effort;
          const ask = makeReviewer(ctx, scope, thinking, runSignal, progress);
          findings = await runWorkflow({ operation: request.operation, effort, limit }, ask);
        }
      } finally {
        stop.abort();
      }
      const result = { operation: request.operation, target: scope.target || "current diff", remote: scope.remote, emptyDiff: !scope.patch.trim(), findings };
      return { content: [{ type: "text", text: JSON.stringify(result) }], details: result };
    },
  });
}
