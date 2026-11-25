import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DIFF_PAGE_SIZE } from "./diff.js";

// Native reviewers run in separate sessions. Share the bytes the lead captured,
// including attachment tool results and PR diffs from outside the checkout.
export async function childEvidence(scope, canRead) {
  let directory;
  // The native API limits a whole assignment to 1 MiB. Reserve room for
  // the lead's task when a restricted session can only pass text inline.
  let inlineBytes = 768 * 1024;
  const dispose = async () => {
    if (directory) await rm(directory, { recursive: true, force: true });
  };
  const save = async (name, data) => {
    directory ??= await mkdtemp(join(tmpdir(), "pi-review-evidence-"));
    const file = join(directory, name);
    await writeFile(file, data, { mode: 0o600, flag: "wx" });
    return JSON.stringify(file);
  };
  const shareText = async (label, name, text) => {
    const bytes = Buffer.byteLength(text);
    if (bytes <= inlineBytes && (!canRead || text.length <= 2 * DIFF_PAGE_SIZE)) {
      inlineBytes -= bytes;
      return label + ":\n" + text;
    }
    if (canRead) return label + " is captured in " + await save(name, text) +
      ". Use read with offset and limit to inspect the relevant pages.";
    return label + " exceeds the inline limit. Review the excerpts in your assignment and report any missing evidence.";
  };
  try {
    const parts = ["Target: " + (scope.target || "current diff")];
    if (scope.remote) parts.push("Review the captured " + scope.remote + " diff. The local checkout may have different contents.");
    if (scope.staged) parts.push("Review the captured Git index. Working-tree files may have different contents.");
    parts.push(scope.patch === undefined ? "The lead resolves this target. Use the diff excerpts supplied in your assignment." :
      await shareText("Patch", "review.diff", scope.patch));
    let number = 0;
    for (const block of scope.attachments ?? []) {
      number++;
      if (block.type === "text") parts.push(await shareText("Attachment", "attachment-" + number + ".txt", block.text));
      if (block.type === "image" && canRead) {
        const ext = { "image/jpeg": "jpg", "image/png": "png", "image/gif": "gif", "image/webp": "webp" }[block.mimeType] ?? "img";
        parts.push("Read the captured image at " + await save("attachment-" + number + "." + ext, Buffer.from(block.data, "base64")) + ".");
      }
    }
    return { text: parts.join("\n\n"), dispose };
  } catch (error) {
    await dispose();
    throw error;
  }
}
