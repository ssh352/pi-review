# @ssh352/pi-review

Review code and apply behavior-preserving cleanups inside Pi. The extension uses the model selected in your Pi session for all reviewers. Requires Pi 1.6 or later with Git available.

```sh
pi install npm:@ssh352/pi-review
```

## Commands

| Command | Behavior |
| --- | --- |
| `/code-review [high\|max] [target] [--max-findings n\|all\|default] [--fix] [--comment]` | Review changes and report findings with file, line, and concrete evidence. |
| `/review` | Alias for `/code-review`, with identical arguments and preferences. |
| `/simplify [target]` | Four independent reviewers look for reuse, simplification, efficiency, and root-cause improvements. Pi applies the in-scope, behavior-preserving fixes and summarizes skipped suggestions. |

With no target, the review covers the committed branch diff and tracked changes in the working tree. Targets can be a branch, Git revision range, file, directory, GitHub PR number or URL, or GitLab merge request (`!123` or URL). GitHub and GitLab targets require `gh` and `glab` respectively, with access to the target. Findings on remote targets are based on the remote diff. Applying fixes requires matching local files.

**High** uses one reviewer and eight review angles. The default report limit is 10. **Max** uses ten independent reviewers, deduplicates findings, checks each distinct candidate with a fresh verifier, and runs one final sweep for missed issues. Its default limit is 15. Explicit effort and finding-limit choices persist across Pi sessions. First use defaults to high.

`--comment` requests inline GitHub PR comments or one GitLab MR note. `--fix` requests edits in the current working tree. A plain review reports its results in Pi.

```text
/code-review
/review max 42 --max-findings 12
/code-review high src/payments --fix
/simplify
```
