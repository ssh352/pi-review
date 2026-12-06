import { createHash, randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { access, link, lstat, mkdir, open, readFile, readdir, realpath, rename, rm, unlink, writeFile } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import {
  createEditToolDefinition, createWriteToolDefinition, getAgentDir, withFileMutationQueue,
} from "@earendil-works/pi-coding-agent";

const writers = { edit: "pi_simplify_edit", write: "pi_simplify_write" };
const checkpointToolNames = Object.values(writers);
const toolSelectionEntry = "ssh352-pi-review:simplify-tools";
const hash = data => createHash("sha256").update(data).digest("hex");
const digest = content => content === null ? null : hash(content);

export const checkpointInstructions = "Keep delegated reviewers read-only. Apply fixes only with pi_simplify_edit or pi_simplify_write. " +
  "These tools save a checkpoint for /rewind. Use shell and other tools only for operations that leave working-tree files unchanged. " +
  "If a checkpointed tool is unavailable or rejects a change, report the skipped fix.";

async function readIfPresent(path) {
  try { return await readFile(path); }
  catch (error) {
    if (error.code === "ENOENT") return null;
    throw error;
  }
}

async function replaceRecord(path, value) {
  const temp = path + "." + randomUUID();
  try {
    await writeFile(temp, JSON.stringify(value), { flag: "wx", mode: 0o600 });
    await rename(temp, path);
  } finally {
    await rm(temp, { force: true });
  }
}

async function fileContents(path) {
  try {
    const info = await lstat(path);
    if (!info.isFile() || info.nlink !== 1) throw new Error("Expected a regular file with one link.");
    return await readFile(path, { flag: constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK });
  } catch (error) {
    if (error.code === "ENOENT") return null;
    throw error;
  }
}

async function replaceContents(path, content, expected, saveCheckpoint) {
  const parent = dirname(path);
  const previous = expected === null ? null : await lstat(path);
  if (previous) await access(path, constants.W_OK);
  const temp = join(parent, ".pi-simplify-" + randomUUID());
  const file = await open(temp, "wx", previous ? 0o600 : 0o666);
  let staging;
  let leftover;
  try {
    try {
      await file.writeFile(content);
      if (previous) {
        const staged = await file.stat();
        if (staged.uid !== previous.uid || staged.gid !== previous.gid) await file.chown(previous.uid, previous.gid);
        await file.chmod(previous.mode & 0o777);
      }
      await file.sync();
      if (saveCheckpoint) {
        const info = await file.stat({ bigint: true });
        staging = { name: basename(temp), dev: String(info.dev), ino: String(info.ino) };
      }
    } finally {
      await file.close();
    }
    await saveCheckpoint?.(staging);
    if (await realpath(parent) !== parent) throw new Error("The parent directory changed.");
    if (previous) {
      const current = await lstat(path);
      if (current.dev !== previous.dev || current.ino !== previous.ino || current.mode !== previous.mode ||
          current.uid !== previous.uid || current.gid !== previous.gid || current.nlink !== previous.nlink ||
          digest(await fileContents(path)) !== expected) {
        throw new Error("The file changed before it could be replaced.");
      }
      await rename(temp, path);
    } else {
      // Publish a new file without replacing a path created while the contents were staged.
      await link(temp, path);
    }
  } finally {
    // A published file is valid even if cleanup fails. Its record can clean up on /rewind.
    if (!staging) await rm(temp, { force: true }).catch(() => {});
    else if (!await removeStaging(path, staging)) leftover = staging;
  }
  return leftover;
}

async function isStagedFile(path, staging) {
  const info = await lstat(path, { bigint: true }).catch(error => {
    if (error.code !== "ENOENT") throw error;
    return null;
  });
  return info?.isFile() && String(info.dev) === staging.dev && String(info.ino) === staging.ino;
}

async function removeStaging(path, staging) {
  if (!/^\.pi-simplify-[a-f\d-]{36}$/.test(staging.name)) return false;
  const temp = join(dirname(path), staging.name);
  try {
    if (await isStagedFile(temp, staging)) await unlink(temp);
    return true;
  } catch {
    return false;
  }
}

function sessionDirectory(ctx) {
  const key = hash(JSON.stringify([ctx.sessionManager.getSessionId(), resolve(ctx.cwd)]));
  return join(getAgentDir(), "ssh352-pi-review", "simplify", key);
}

function newCheckpoint(root) {
  const id = randomUUID();
  const directory = join(root, id);
  const latest = join(root, "latest.json");
  let initialized;
  let published;
  let previous;
  let changed = false;
  return {
    async write(path, content) {
      // The tool factory calls this inside its resolved file's mutation queue.
      previous ??= resolveCheckpoint(root).catch(error => {
        previous = undefined;
        throw error;
      });
      const prior = await previous;
      const before = await fileContents(path);
      const after = Buffer.from(content, "utf8");
      if (before?.equals(after)) return;
      const canonical = before === null ? join(await realpath(dirname(path)), basename(path)) : await realpath(path);
      const recordPath = join(directory, hash(canonical) + ".json");
      const record = await readIfPresent(recordPath);
      const existing = record && JSON.parse(record);
      const current = digest(before);
      if (existing && current !== existing.before && current !== existing.after) {
        throw new Error("This file changed during /simplify. The original checkpoint is still available.");
      }
      const attempt = {
        path: canonical, original: existing ? existing.original : before?.toString("base64") ?? null,
        before: current, after: hash(after),
      };
      let recorded = false;
      let leftover;
      try {
        leftover = await replaceContents(canonical, after, current, async staging => {
          initialized ??= mkdir(directory, { recursive: true, mode: 0o700 }).catch(error => {
            initialized = undefined;
            throw error;
          });
          await initialized;
          await replaceRecord(recordPath, { ...attempt, staging });
          recorded = true;
          published ??= replaceRecord(latest, { id, previous: prior?.id ?? null }).catch(error => {
            published = undefined;
            throw error;
          });
          await published;
        });
        changed = true;
      } catch (error) {
        if (recorded) {
          if (existing) await replaceRecord(recordPath, existing);
          else await unlink(recordPath);
        }
        throw error;
      }
      // Before the atomic replacement, both digests describe complete file states.
      await replaceRecord(recordPath, { ...attempt, before: attempt.after, ...(leftover && { staging: leftover }) });
    },
    async finish() {
      if (!published) return false;
      const prior = await previous;
      const current = await readIfPresent(latest);
      if (current && JSON.parse(current).id === id) {
        if (changed) await replaceRecord(latest, { id });
        else if (prior) await replaceRecord(latest, prior);
        else await unlink(latest);
      }
      return changed;
    },
  };
}

async function checkpointRecords(root, id) {
  if (!/^[a-f\d-]{36}$/.test(id)) throw new Error("Invalid /simplify checkpoint ID.");
  const directory = join(root, id);
  const records = [];
  for (const name of (await readdir(directory)).sort()) {
    if (!/^[a-f\d]{64}\.json$/.test(name)) continue;
    const recordPath = join(directory, name);
    const record = JSON.parse(await readFile(recordPath));
    if (!isAbsolute(record.path) || name !== hash(record.path) + ".json") throw new Error("Invalid checkpoint path.");
    records.push({ ...record, recordPath });
  }
  return records;
}

async function resolveCheckpoint(root) {
  const path = join(root, "latest.json");
  const contents = await readIfPresent(path);
  if (!contents) return null;
  const latest = JSON.parse(contents);
  if (!Object.hasOwn(latest, "previous")) return latest;

  // Resolve a run interrupted between publishing its record and replacing its first file.
  let resolved = latest.previous === null ? null : { id: latest.previous };
  for (const record of await checkpointRecords(root, latest.id)) {
    if (record.staging && await realpath(dirname(record.path)).catch(() => undefined) === dirname(record.path)) {
      await removeStaging(record.path, record.staging);
    }
    if (record.before === record.after || (record.staging && await isStagedFile(record.path, record.staging))) {
      resolved = { id: latest.id };
      break;
    }
  }
  if (resolved) await replaceRecord(path, resolved);
  else await unlink(path);
  return resolved;
}

async function restoreFile(record) {
  const { path, original, before, after, recordPath, staging } = record;
  return withFileMutationQueue(path, async () => {
    if (await realpath(dirname(path)) !== dirname(path)) throw new Error("The parent directory changed.");
    if (staging && !await removeStaging(path, staging)) throw new Error("Could not remove the staged file.");
    const current = digest(await fileContents(path));
    const bytes = original === null ? null : Buffer.from(original, "base64");
    if (current !== digest(bytes)) {
      if (current !== before && current !== after) throw new Error("The file changed after it was checkpointed.");
      if (bytes === null) await unlink(path);
      else await replaceContents(path, bytes, current);
    }
    await unlink(recordPath);
  });
}

export function registerRewind(pi) {
  let active;
  let restoring = false;

  function prepareLoadout() {
    return { hiddenDeclarations: active ? Object.keys(writers) : checkpointToolNames };
  }

  function removeAddedTools(added) {
    if (added.length) pi.setActiveTools(pi.getActiveTools().filter(name => !added.includes(name)));
  }

  function recoverTools(_event, ctx) {
    const branch = ctx.sessionManager.getBranch();
    const lastUser = branch.findLastIndex(entry => entry.type === "message" && entry.message.role === "user");
    if (lastUser === -1) return;
    const content = branch[lastUser].message.content;
    const text = typeof content === "string" ? content : content.find(part => part.type === "text")?.text;
    if (!text?.includes(checkpointInstructions)) return;

    const boundary = branch.findLast((entry, index) => index < lastUser &&
      ((entry.type === "custom" && entry.customType === toolSelectionEntry) ||
        (entry.type === "message" && entry.message.role === "user")));
    if (boundary?.type === "custom") {
      removeAddedTools(boundary.data);
      return;
    }

    // Earlier sessions did not save the baseline. Undo the known builtin substitutions.
    const current = pi.getActiveTools();
    const available = new Map(pi.getAllTools().map(tool => [tool.name, tool.sourceInfo?.path]));
    const replaced = Object.keys(writers).filter(name => available.get(name) === "builtin:" + name &&
      current.includes(writers[name]) && !current.includes(name));
    if (replaced.length) {
      const added = replaced.map(name => writers[name]);
      pi.setActiveTools([...current.filter(name => !added.includes(name)), ...replaced]);
    }
  }

  for (const [name, factory, operations] of [
    ["edit", createEditToolDefinition, { readFile, access: path => access(path, constants.R_OK | constants.W_OK) }],
    ["write", createWriteToolDefinition, { mkdir: path => mkdir(path, { recursive: true }) }],
  ]) {
    pi.registerTool({
      ...factory("."), name: writers[name], defaultActive: false,
      prepareLoadout,
      async execute(id, args, signal, onUpdate, ctx) {
        const checkpoint = active?.checkpoint;
        if (!checkpoint) throw new Error("This tool is available during /simplify runs.");
        return factory(ctx.cwd, { operations: { ...operations, writeFile: checkpoint.write } })
          .execute(id, args, signal, onUpdate, ctx);
      },
    });
  }

  pi.registerCommand("rewind", {
    description: "Restore files from the latest /simplify checkpoint in this session",
    async handler(_args, ctx) {
      if (restoring) return;
      if (!ctx.hasUI) return ctx.ui.notify("/rewind requires a confirmation dialog.", "warning");
      restoring = true;
      try {
        await ctx.waitForIdle();
        const directory = sessionDirectory(ctx);
        const latest = await resolveCheckpoint(directory);
        const records = latest ? await checkpointRecords(directory, latest.id) : [];
        if (!records.length) return ctx.ui.notify("This session has no /simplify checkpoint to restore.", "info");
        const paths = records.map(record => relative(ctx.cwd, record.path));
        if (!await ctx.ui.confirm("Undo the latest /simplify?", paths.join("\n"))) return;
        if (!ctx.isIdle() || ctx.hasPendingMessages()) {
          return ctx.ui.notify("Wait for the active session work to finish, then run /rewind again.", "warning");
        }
        const skipped = [];
        for (const [index, record] of records.entries()) {
          try { await restoreFile(record); }
          catch (error) { skipped.push(paths[index] + " — " + error.message); }
        }
        const summary = `Restored ${records.length - skipped.length} of ${records.length} checkpointed files.`;
        ctx.ui.notify([summary, ...skipped].join("\n"), skipped.length ? "warning" : "info");
      } catch (error) {
        ctx.ui.notify("Could not restore the /simplify checkpoint. " + error.message, "error");
      } finally {
        restoring = false;
      }
    },
  });

  return {
    get running() { return active !== undefined; },
    prepareLoadout,
    recoverTools,
    start(ctx) {
      const original = pi.getActiveTools();
      const available = new Map(pi.getAllTools().map(tool => [tool.name, tool.sourceInfo?.path]));
      const replaced = original.filter(name => Object.hasOwn(writers, name));
      const checkpointTools = replaced.filter(name => available.get(name) === "builtin:" + name && available.has(writers[name]))
        .map(name => writers[name]);
      const added = checkpointTools.filter(name => !original.includes(name));
      // Keep the baseline tools in the transcript. Only their provider declarations are hidden.
      const selected = [...original, ...added];
      pi.appendEntry(toolSelectionEntry, added);
      active = { added, checkpoint: newCheckpoint(sessionDirectory(ctx)) };
      pi.setActiveTools(selected);
      if (ctx.hasUI && !checkpointToolNames.some(name => selected.includes(name))) {
        ctx.ui.notify("/simplify can suggest fixes. Its checkpointed edit and write tools are disabled.", "info");
      }
    },
    async stop(ctx) {
      if (!active) return;
      const { added, checkpoint } = active;
      active = undefined;
      // A reload is also needed when all checkpoint tools were already selected.
      pi.setActiveTools(pi.getActiveTools().filter(name => !added.includes(name)));
      try {
        if (await checkpoint.finish() && ctx?.hasUI) ctx.ui.notify("Use /rewind to restore the checkpointed files.", "info");
      } catch (error) {
        if (ctx?.hasUI) ctx.ui.notify("Could not finalize the /simplify checkpoint. " + error.message, "warning");
      }
    },
  };
}
