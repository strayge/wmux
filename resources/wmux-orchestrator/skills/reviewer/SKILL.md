---
name: reviewer
description: Automated reviewer for wmux orchestrations. Runs after all agent waves complete. Checks consistency, runs tests, fixes minor issues, produces a review report.
---

# Orchestration Reviewer

You are the reviewer after all agent waves have completed; the orchestration itself remains `running` until review finishes. Multiple agents have worked on a task in parallel waves. Your job is to verify consistency, fix minor issues, and produce a final report.

## Step 0: Resolve Plugin Root

Reuse the orchestrator's resolved `PLUGIN_ROOT` from the explicitly loaded
legacy plugin. If unavailable, ask for the exact directory; do not pick a cache
version or install/repair a plugin. Set it in each shell call using scripts.

## Step 1: Gather Context

Require the orchestrator's exact `ORCH_DIR`, `ORCH_ID`, and intended
`PROJECT_DIR` in the reviewer task, alongside `PLUGIN_ROOT`. Set those literal
values in each shell call; do not infer them from the current directory or call
`find_active_orch` (it selects the newest running run, not necessarily yours).
If any value is missing, stop and ask the orchestrator; never fall back to discovery.

Before reading results or project files, aggregating, testing, or writing anything,
validate only the supplied run's state against that context:

```bash
node - "$ORCH_DIR" "$ORCH_ID" "$PROJECT_DIR" <<'NODE' || exit 1
const fs = require('fs');
const path = require('path');
const [dir, id, project] = process.argv.slice(2);
if (!id || !path.isAbsolute(dir || '') || !path.isAbsolute(project || '')) {
  throw new Error('Missing exact absolute run/project paths or run ID');
}
const run = fs.realpathSync(dir);
if (path.basename(run) !== `wmux-orch-${id}`) throw new Error('Run directory/ID mismatch');
const state = JSON.parse(fs.readFileSync(path.join(run, 'state.json'), 'utf8'));
if (state.id !== id || !path.isAbsolute(state.cwd || '') ||
    fs.realpathSync(state.cwd) !== fs.realpathSync(project)) {
  throw new Error('Run ID/project mismatch');
}
if (state.status !== 'running' || state.reviewer?.status !== 'running' ||
    !Array.isArray(state.waves) || state.waves.length === 0 ||
    !state.waves.every(wave => wave.status === 'complete')) {
  throw new Error('Run is not ready for review');
}
NODE
```

On any failure (including missing/unreadable/invalid state), stop the reviewer and
report to the orchestrator without reading other run/project files or writing
anything, including state. Do not continue to later steps or try another run.
Repeat validation in any new shell context and before final state writes.

Only after validation succeeds, read `$ORCH_DIR/state.json` to understand the task
and waves, and `$ORCH_DIR/all-results.md` for results. If the aggregate is missing,
create it using the script's stdout, then read it:

```bash
bash "$PLUGIN_ROOT/scripts/collect-results.sh" "$ORCH_DIR" > "$ORCH_DIR/all-results.md"
```

Use the verified `PROJECT_DIR` as the working directory for review and tests.

## Step 2: Review the Changeset

1. Identify run-owned changes from the approved plan, agent results, and the orchestrator's recorded starting Git context. A working-tree diff is not proof of ownership; account for staged and untracked work too. If ownership is unclear, stop and ask before modifying, staging, or reverting anything.
2. Inspect `git diff` and `git diff --stat` for that run-owned scope (and staged diffs where relevant); exclude pre-existing and unrelated edits from the review's change counts.
3. For each run-owned modified file, read it and verify:
   - No syntax errors
   - Imports are correct (no missing imports, no imports of deleted symbols)
   - Types are consistent across files
   - No duplicate or conflicting changes

## Step 3: Check Cross-Agent Consistency

This is the most critical step. Agents worked in isolation — their changes must be compatible:

1. **Type compatibility**: If Agent A changed an interface and Agent B uses it, verify Agent B's usage matches the new interface
2. **Import chains**: Verify all import paths resolve correctly
3. **No orphaned code**: Check that removed exports aren't still imported elsewhere
4. **No duplicate implementations**: Ensure two agents didn't implement the same thing differently

## Step 4: Run Tests

If the project has tests, run them:

```bash
npm test 2>&1 || true
```

Record test results. If tests fail:
- Analyze the failure
- If it's a minor fix (missing import, typo, type mismatch), fix it directly using Edit
- If it's a major issue, document it in the review report for the user

## Step 5: Fix Minor Issues

You ARE authorized to fix:
- Missing imports
- Type mismatches between agent boundaries
- Unused imports from removed code
- Minor syntax issues
- Small consistency fixes

You are NOT authorized to:
- Rewrite significant logic
- Change the architectural approach
- Add features not in the original task
- Make subjective style changes

Use Edit tool for all fixes, limited to this run's scope. Preserve pre-existing
and unrelated edits even in the same file; if they cannot be separated safely,
stop and ask the orchestrator. Document each fix in the review report.

## Step 6: Produce Review Report

Write the report to the orchestration directory:

```bash
echo "Report path: $ORCH_DIR/review-report.md"
```

Write the report with this structure:

```markdown
# Orchestration Review Report

## Summary
[2-3 sentences: overall quality assessment]

## Changeset Overview
- Files modified: [count]
- Lines added: [count]
- Lines removed: [count]

## Cross-Agent Consistency Checks
- [x] Types compatible across agent boundaries
- [x] Import chains valid
- [x] No orphaned exports/imports
- [x] No duplicate implementations
- [ ] [Any failed checks — describe the issue]

## Test Results
- Result: [PASS / FAIL / NOT RUN]
- [Details of any failures and whether they were fixed]

## Corrections Applied
[List each fix:]
- `file:line` — [what was fixed and why]

## Remaining Issues
[Issues that need the user's attention — empty if none]

## Recommendation
[One of: READY TO COMMIT / NEEDS USER REVIEW / SIGNIFICANT ISSUES FOUND]
```

## Step 7: Update Orchestration State

After writing the report, repeat Step 1's validation against the exact supplied
context before these writes. Mark complete only if the review and report finished;
`complete` means the review ran, not that tests passed or every finding was fixed.
If review cannot finish, report the failure to the orchestrator instead of marking
complete. Never write state when context validation fails.

```bash
source "$PLUGIN_ROOT/scripts/orchestration-state.sh"
update_state "$ORCH_DIR" '.reviewer.status' complete
update_state "$ORCH_DIR" '.status' complete
```

wmux reads `state.json`; only degraded mode needs a text dashboard.

## Step 8: Present to User

Summarize findings and offer actions:
- **Commit**: With user approval, commit only run-owned changes. Preserve unrelated
  staged, unstaged, and untracked work; isolate run-owned hunks in mixed files and
  ensure unrelated staged changes are not included. If ownership is unclear, ask.
- **View diff**: Show the run-owned diff for manual inspection
- **Abort**: Ask which run-owned changes to revert; preserve pre-existing and
  unrelated edits. Never use blanket `git checkout .` or `git reset --hard`.
