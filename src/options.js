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

// Everything this extension remembers lives in one file it owns, so a reader has
// one place to look and a change is one atomic write instead of two.
const FILE = "config.json";

async function readJson(path) {
  try { return JSON.parse(await readFile(path, "utf8")); }
  catch (error) {
    if (error.code === "ENOENT" || error instanceof SyntaxError) return undefined;
    throw error;
  }
}

const isLimit = value => value === "all" || (Number.isSafeInteger(value) && value > 0);

async function writeConfig(dir, config) {
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const path = join(dir, FILE);
  const temp = path + "." + randomUUID();
  try {
    await writeFile(temp, JSON.stringify(config, null, 2) + "\n", { mode: 0o600 });
    await rename(temp, path);
  } finally {
    await rm(temp, { force: true });
  }
}

export async function reviewSettings(dir, parsed, sessionEffort, { persist = true, legacy } = {}) {
  const stored = await readJson(join(dir, FILE));
  const saved = stored && typeof stored === "object" && !Array.isArray(stored) ? stored : {};
  // Earlier versions kept one file per value. Read those as a fallback and drop
  // them at the first persisted change so the two stores cannot disagree.
  let savedEffort = saved.effort;
  let savedLimit = saved.limit;
  if (legacy) {
    if (savedEffort === undefined) savedEffort = await readJson(join(legacy, "effort"));
    if (savedLimit === undefined) savedLimit = await readJson(join(legacy, "limit"));
  }
  const next = { ...saved };
  if (parsed.effort !== undefined) next.effort = parsed.effort;
  if (parsed.limit === "default") delete next.limit;
  else if (parsed.limit !== undefined) next.limit = parsed.limit;
  // A typed value wins over the legacy file and "default" clears instead of
  // resurrecting it, so only a key the user did not touch falls back.
  if (next.effort === undefined && parsed.effort === undefined) next.effort = savedEffort;
  if (next.limit === undefined && parsed.limit === undefined) next.limit = savedLimit;
  const state = {};
  if (LEVELS.includes(next.effort)) state.effort = next.effort;
  if (isLimit(next.limit)) state.limit = next.limit;
  if (persist && (parsed.effort !== undefined || parsed.limit !== undefined)) {
    await writeConfig(dir, state);
    if (legacy) await Promise.all(["effort", "limit"].map(key => rm(join(legacy, key), { force: true })));
  }
  const fallback = LEVELS.includes(sessionEffort) ? sessionEffort : "medium";
  const effort = parsed.ultra ? "max" : LEVELS.includes(state.effort) ? state.effort : fallback;
  // "default" is a request to clear the saved value, never a limit of its own:
  // reviewLimit just compares numbers, so it only ever sees a number or "all".
  // requestedLimit reports what the user typed, and only feeds the notice.
  const requestedLimit = parsed.limit === "default" ? undefined : parsed.limit;
  // A typed `default` drops this run to the recipe's own limit either way;
  // upstream's reuse gate only fires when no flag was typed at all. Only the
  // terminal UI persists, so a scripted `default` leaves the file alone — say
  // so when a value is still there to surprise.
  const keptLimit = isLimit(savedLimit) ? savedLimit : undefined;
  const limit = isLimit(state.limit) ? state.limit : undefined;
  const notices = [...parsed.notices];
  if (!parsed.effort && !parsed.ultra && LEVELS.includes(savedEffort)) notices.push("Reusing " + effort + " review effort. Type a level to change it.");
  if (parsed.limit === "default" && !persist && keptLimit !== undefined) notices.push("--max-findings default clears the saved limit only in Pi's terminal UI. This review uses the usual limit and keeps " + keptLimit + " saved.");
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
