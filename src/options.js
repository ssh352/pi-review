import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";

export function parseReview(raw) {
  const words = raw.trim().split(/\s+/).filter(Boolean);
  let effort;
  if (["high", "max"].includes(words[0])) effort = words.shift();
  else if (["low", "medium", "xhigh", "ultra"].includes(words[0])) {
    throw new Error("Choose high or max review effort.");
  }
  const target = [];
  let limit;
  let fix = false;
  let comment = false;
  let literal = false;
  for (let i = 0; i < words.length; i++) {
    const word = words[i];
    if (literal) target.push(word);
    else if (word === "--") literal = true;
    else if (word === "--fix") fix = true;
    else if (word === "--comment") comment = true;
    else if (word === "--max-findings" || word.startsWith("--max-findings=")) {
      const value = word.includes("=") ? word.slice(word.indexOf("=") + 1) : words[++i];
      if (value === "all" || value === "default") limit = value;
      else if (/^[1-9]\d*$/.test(value) && Number.isSafeInteger(Number(value))) limit = Number(value);
      else throw new Error("--max-findings takes a positive integer, all, or default.");
    } else if (word.startsWith("--")) throw new Error("Unknown review option: " + word);
    else target.push(word);
  }
  return { effort, limit, fix, comment, target: unquote(target.join(" ")) };
}

export function unquote(value) {
  return value.trim().replace(/^"([\s\S]*)"$|^'([\s\S]*)'$/, (_, a, b) => a ?? b);
}

async function setting(dir, key, update) {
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

export async function reviewSettings(dir, parsed) {
  const [savedEffort, savedLimit] = await Promise.all([
    setting(dir, "effort", parsed.effort),
    setting(dir, "limit", parsed.limit),
  ]);
  const effort = savedEffort === "max" ? "max" : "high";
  const limit = savedLimit === "all" || (Number.isSafeInteger(savedLimit) && savedLimit > 0)
    ? savedLimit : effort === "max" ? 15 : 10;
  return { ...parsed, effort, limit };
}
