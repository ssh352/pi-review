# @ssh352/pi-review

Review code and apply behavior-preserving cleanups inside Pi. The extension uses the model selected in your Pi session for all reviewers. Requires Pi 1.6 or later with Git available.

```sh
pi install npm:@ssh352/pi-review
```

To use a local checkout, set this extension’s source in Pi’s `packages` settings to the absolute path of the checkout. Reload Pi to use it.

## Commands

| Command | Behavior |
| --- | --- |
| `/code-review [low\|medium\|high\|xhigh\|max] [target] [--max-findings n\|all\|default] [--fix] [--comment]` | Review changes and report findings with file, line, and concrete evidence. |
| `/review` | Alias for `/code-review`, with identical arguments and preferences. |
| `/simplify [target]` | Four independent reviewers look for reuse, simplification, efficiency, and root-cause improvements. Pi applies the in-scope, behavior-preserving fixes and summarizes skipped suggestions. |

With no target, the review covers the committed branch diff and tracked changes in the working tree. Targets can be a branch, Git revision range, file, directory, GitHub PR number or URL, or GitLab merge request (`!123` or URL). GitHub and GitLab targets require `gh` and `glab` respectively, with access to the target. Findings on remote targets are based on the remote diff. Applying fixes requires matching local files.

Review effort sets the recipe, default finding limit, and the reviewers' thinking level, as in Claude Code. When the model cannot think at the requested level, the review says which level it uses instead.

| Effort | Review recipe | Default limit |
| --- | --- | --- |
| **low** | One pass over the diff hunks, skipping test files. | 4 |
| **medium**, **high** | Eight review angles in one context, with deduplication. | 10 |
| **xhigh** | Ten review angles in one context, followed by a sweep for missed findings. | 15 |
| **max** | Ten review angles delegated to subagents, followed by verification and a sweep. With no subagent tool, Pi runs all angles inline with a deduplication check and a sweep. | 15 |

The command uses the explicit effort, the saved effort, or the session effort, in that order. It falls back to **medium** when the session effort is unavailable. Effort and finding-limit choices made in Pi’s terminal UI persist across sessions.

`--comment` requests inline GitHub PR comments or one GitLab MR note. `--fix` requests edits in the current working tree. A plain review reports its results in Pi.

Set `PI_REVIEW_REPORT_FINDINGS=1` to enable structured findings by default. You can also enable the `report_findings` tool through Pi’s `--tools` option.

With `pi-subagents` enabled, the foreground review delegates finders, verifiers and the sweep through the manager's structured delegation API. The manager tracks each run, applies its spawn budget, and returns the result to the lead. Children receive the captured diff and read-only tools, including during `--fix`. Extensions can observe these launches through the manager's delegation events.

```text
/code-review
/review max 42 --max-findings 12
/code-review high src/payments --fix
/simplify
```
