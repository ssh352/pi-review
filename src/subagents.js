// Claude Code's default Agent limit is shared by review and cleanup tasks.
export const MAX_CONCURRENT_SUBAGENTS = 20;
const active = new Map();

// Keep the original ID through teardown. An in-memory Pi fork can reuse
// the session manager before the outgoing reviewers have settled.
export async function runSubagent(sessionId, run) {
  const running = active.get(sessionId) ?? 0;
  if (running >= MAX_CONCURRENT_SUBAGENTS) {
    throw new Error(`Concurrent subagent limit reached. You can run ${MAX_CONCURRENT_SUBAGENTS} subagents at once. Do not retry.`);
  }
  active.set(sessionId, running + 1);
  try {
    return await run();
  } finally {
    const remaining = active.get(sessionId) - 1;
    if (remaining) active.set(sessionId, remaining);
    else active.delete(sessionId);
  }
}
