import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import fs, { chmod, link, lstat, mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import test from "node:test";
import { registerRewind } from "../src/rewind.js";

test("a failed simplify write cannot replace the previous usable checkpoint", async t => {
  const cwd = await realpath(await mkdtemp(join(tmpdir(), "pi-rewind-")));
  const agentDir = join(cwd, "agent-home");
  const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = agentDir;
  t.after(async () => {
    if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
    await rm(cwd, { recursive: true, force: true });
  });

  const tools = new Map();
  const commands = new Map();
  let selected = ["write"];
  const rewind = registerRewind({
    getActiveTools: () => selected,
    getAllTools: () => [{ name: "write", sourceInfo: { path: "builtin:write" } }, ...tools.values()],
    setActiveTools: names => { selected = names; },
    appendEntry() {},
    registerTool: tool => tools.set(tool.name, tool),
    registerCommand: (name, command) => commands.set(name, command),
  });
  const ctx = {
    cwd, sessionManager: { getSessionId: () => "fixture-session" }, hasUI: true,
    waitForIdle: async () => {}, isIdle: () => true, hasPendingMessages: () => false,
    ui: { confirm: async () => true, notify() {} },
  };
  const write = (path, content) => tools.get("pi_simplify_write").execute("fixture", { path, content }, undefined, undefined, ctx);
  const dirty = join(cwd, "dirty.txt");
  await writeFile(dirty, "user original\n");

  await t.test("unavailable checkpoint storage blocks the write", async () => {
    await writeFile(agentDir, "blocks checkpoint directory creation");
    rewind.start(ctx);
    await assert.rejects(write("dirty.txt", "would overwrite\n"), { code: "ENOTDIR" });
    await rewind.stop(ctx);
    assert.equal(await readFile(dirty, "utf8"), "user original\n");
    await rm(agentDir);
  });

  await t.test("a write to a read-only file keeps the previous checkpoint", { skip: process.getuid?.() === 0 || process.platform === "win32" }, async () => {
    rewind.start(ctx);
    await write("dirty.txt", "simplified\n");
    await rewind.stop(ctx);
    const readOnly = join(cwd, "read-only.txt");
    await writeFile(readOnly, "protected\n");
    await chmod(readOnly, 0o444);

    rewind.start(ctx);
    await assert.rejects(write("read-only.txt", "would overwrite\n"), { code: "EACCES" });
    await rewind.stop(ctx);
    await commands.get("rewind").handler("", ctx);
    assert.equal(await readFile(dirty, "utf8"), "user original\n");
    assert.equal(await readFile(readOnly, "utf8"), "protected\n");
  });

  await t.test("a short write leaves the live file intact during simplify and rewind", async t => {
    const target = join(cwd, "partial.txt");
    const original = "original contents\n";
    const simplified = "simplified contents\n";
    await writeFile(target, original);
    if (process.platform !== "win32") await chmod(target, 0o751);
    const mode = (await lstat(target)).mode;
    const open = fs.open;
    let fail = true;
    const hook = t.mock.method(fs, "open", async (path, ...args) => {
      const handle = await open(path, ...args);
      if (fail && basename(path).startsWith(".pi-simplify-")) {
        const writeFile = handle.writeFile.bind(handle);
        handle.writeFile = async bytes => {
          await writeFile(bytes.subarray(0, 4));
          throw Object.assign(new Error("Fixture short write"), { code: "ENOSPC" });
        };
      }
      return handle;
    });
    syncBuiltinESMExports();
    try {
      rewind.start(ctx);
      await assert.rejects(write("partial.txt", simplified), { code: "ENOSPC" });
      assert.equal(await readFile(target, "utf8"), original);
      fail = false;
      await write("partial.txt", simplified);
      await rewind.stop(ctx);
      assert.equal((await lstat(target)).mode, mode);

      fail = true;
      await commands.get("rewind").handler("", ctx);
      assert.equal(await readFile(target, "utf8"), simplified);
      fail = false;
      await commands.get("rewind").handler("", ctx);
      assert.equal(await readFile(target, "utf8"), original);
      assert.equal((await lstat(target)).mode, mode);
      assert.ok(!(await readdir(cwd)).some(name => name.startsWith(".pi-simplify-")));
    } finally {
      hook.mock.restore();
      syncBuiltinESMExports();
    }
  });

  await t.test("rewind can resolve an interrupted checkpoint publication", async t => {
    rewind.start(ctx);
    await write("dirty.txt", "first simplify\n");
    await rewind.stop(ctx);

    const hash = value => createHash("sha256").update(value).digest("hex");
    const root = join(agentDir, "ssh352-pi-review", "simplify", hash(JSON.stringify(["fixture-session", cwd])));
    const latest = join(root, "latest.json");
    const { id: previous } = JSON.parse(await readFile(latest));
    async function stageAttempt(path, original, content) {
      const id = randomUUID();
      const name = ".pi-simplify-" + randomUUID();
      const temp = join(cwd, name);
      await writeFile(temp, content);
      const { dev, ino } = await lstat(temp, { bigint: true });
      await mkdir(join(root, id));
      await writeFile(join(root, id, hash(path) + ".json"), JSON.stringify({
        path, original: original === null ? null : Buffer.from(original).toString("base64"),
        before: original === null ? null : hash(original), after: hash(content),
        staging: { name, dev: String(dev), ino: String(ino) },
      }));
      await writeFile(latest, JSON.stringify({ id, previous }));
      return { id, temp };
    }

    await t.test("keeps the previous checkpoint if the new file state was never installed", async () => {
      const { temp } = await stageAttempt(dirty, "first simplify\n", "second simplify\n");
      await commands.get("rewind").handler("", ctx);
      assert.equal(await readFile(dirty, "utf8"), "user original\n");
      assert.deepEqual(JSON.parse(await readFile(latest)), { id: previous });
      await assert.rejects(lstat(temp), { code: "ENOENT" });
    });

    await t.test("restores a new file published just before the process exited", async () => {
      const created = join(cwd, "interrupted.txt");
      const { id, temp } = await stageAttempt(created, null, "new simplify file\n");
      await link(temp, created);
      await commands.get("rewind").handler("", ctx);
      assert.deepEqual(JSON.parse(await readFile(latest)), { id });
      await assert.rejects(lstat(temp), { code: "ENOENT" });
      await assert.rejects(lstat(created), { code: "ENOENT" });
    });
  });
});
