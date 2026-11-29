import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { clampThinkingLevel, getSupportedThinkingLevels } from "@earendil-works/pi-ai";

// The five local levels upstream accepts (`fe`); "ultra" is its cloud review.
const LEVELS = ["low", "medium", "high", "xhigh", "max"];

export function parseReview(raw) {
  const words = raw.trim().replace(/(^|\s)--max-findings\s*=\s*/g, "$1--max-findings=")
    .match(/@"[^"]*"|"[^"]*"|'[^']*'|\S+/g) ?? [];
  let effort;
  const ultra = words[0]?.toLowerCase() === "ultra";
  if (ultra) words.shift();
  const target = [];
  const notices = [];
  if (ultra) notices.push("Cloud review is unavailable in Pi. Running a local max-effort review.");
  let limit;
  let invalidLimit = false;
  let fix = false;
  let comment = false;
  let literal = false;
  for (let i = 0; i < words.length; i++) {
    const word = words[i];
    if (literal) target.push(word);
    else if (word === "--") literal = true;
    else if (word === "--fix") fix = true;
    else if (word === "--comment") comment = true;
    else if (word === "--post" || word === "--no-post") {
      if (word === "--post") notices.push("--post applies to cloud review. This local review posts only with --comment.");
    }
    else if (word === "--max-findings" || word.startsWith("--max-findings=")) {
      const next = words[i + 1];
      const value = (word.includes("=") ? word.slice(word.indexOf("=") + 1) : next && !next.startsWith("--") ? words[++i] : "").toLowerCase();
      invalidLimit = false;
      if (value === "all" || value === "default") limit = value;
      else if (/^\d+$/.test(value) && Number.isSafeInteger(Number(value)) && Number(value) > 0) limit = Number(value);
      else {
        limit = undefined;
        invalidLimit = true;
      }
    } else if (!ultra && !effort && !target.length && (LEVELS.includes(word.toLowerCase()) || word.toLowerCase() === "med")) {
      effort = word.toLowerCase() === "med" ? "medium" : word.toLowerCase();
    }
    else target.push(word);
  }
  if (invalidLimit) notices.push("Ignoring invalid --max-findings. Use a positive integer, all, or default.");
  if (!literal && target.length) {
    // Upstream tests the raw token before stripping its decoration, so `/review
    // \`max\`` stays silent instead of warning about an unrecognized effort.
    const first = target[0];
    target[0] = first.replaceAll("`", "").replace(/^#(?=\d+$)/, "");
    if (!effort && !ultra && /^(low|med|hig|xhi|max)[a-z]*$/i.test(first)) {
      notices.push("Unrecognized effort " + first + ". Using the session or saved review effort.");
    }
  }
  return { effort, limit, fix, comment, target: unquote(target.join(" ")), ultra, notices };
}

export function unquote(value) {
  return value.trim().replace(/^"([^"]*)"$|^'([^']*)'$/, (_, a, b) => a ?? b);
}

async function setting(dir, key, update, persist) {
  if (update !== undefined && !persist) return update === "default" ? undefined : update;
  const path = join(dir, key);
  if (update === "default") {
    await rm(path, { force: true });
    return undefined;
  }
  if (update !== undefined) {
    await mkdir(dir, { recursive: true, mode: 0o700 });
    const temp = path + "." + randomUUID();
    try {
      await writeFile(temp, JSON.stringify(update), { mode: 0o600 });
      await rename(temp, path);
    } finally {
      await rm(temp, { force: true });
    }
    return update;
  }
  try { return JSON.parse(await readFile(path, "utf8")); }
  catch (error) {
    if (error.code === "ENOENT" || error instanceof SyntaxError) return undefined;
    throw error;
  }
}

export async function reviewSettings(dir, parsed, sessionEffort, { persist = true } = {}) {
  const [savedEffort, savedLimit] = await Promise.all([
    setting(dir, "effort", parsed.effort, persist),
    setting(dir, "limit", parsed.limit, persist),
  ]);
  const fallback = LEVELS.includes(sessionEffort) ? sessionEffort : "medium";
  const effort = parsed.ultra ? "max" : LEVELS.includes(savedEffort) ? savedEffort : fallback;
  // With no saved limit, the tool uses the recipe's default for this effort.
  const limit = savedLimit === "all" || (Number.isSafeInteger(savedLimit) && savedLimit > 0)
    ? savedLimit : undefined;
  // "default" is a request to clear the saved value, never a limit of its own.
  // `limit` above is already the effective value for the recipe: setting()
  // resolved "default" to undefined, so reviewLimit only ever sees a number or
  // "all". requestedLimit reports what the user typed, for the notice only.
  const requestedLimit = parsed.limit === "default" ? undefined : parsed.limit;
  // Only the terminal UI persists, so a scripted `default` resets this review
  // and leaves the file alone. Say so when a value is still there to surprise.
  let staleLimit;
  if (parsed.limit === "default" && !persist) {
    const saved = await setting(dir, "limit", undefined, persist);
    if (saved === "all" || (Number.isSafeInteger(saved) && saved > 0)) staleLimit = saved;
  }
  const notices = [...parsed.notices];
  if (!parsed.effort && !parsed.ultra && LEVELS.includes(savedEffort)) notices.push("Reusing " + effort + " review effort. Type a level to change it.");
  if (staleLimit !== undefined) notices.push("--max-findings default clears the saved limit only in Pi's terminal UI. This review uses the usual limit and keeps " + staleLimit + " saved.");
  return { ...parsed, effort, limit, requestedLimit, reusedLimit: parsed.limit === undefined && limit !== undefined, notices };
}

// Pi clamps a level the concrete model cannot honour when the request is built
// (pi-ai clampThinkingLevel), and src/worker.js still records the requested
// level in the reviewer transcript, so without a notice the recipe buys
// reasoning the wire never carries. Report it; never rewrite the effort, since
// the cell's angles and caps are worth having at any thinking level.
export function thinkingNotice(model, effort) {
  if (!model || !effort || getSupportedThinkingLevels(model).includes(effort)) return undefined;
  if (!model.reasoning) return "This model has no reasoning, so this " + effort + "-effort review runs without thinking.";
  return "This model does not support " + effort + " thinking, so this " + effort + "-effort review runs at " +
    clampThinkingLevel(model, effort) + ".";
}
