# Design and trade-offs

This page explains why the night crew is built the way it is, what it will never do, and where it is weak. For how to run it, see the [README](../README.md).

## The problem

Every team has jobs nobody wants: small static-analysis findings, and files with no tests. They are safe to do, easy to postpone and boring to review. The crew does them overnight and leaves the result as pull requests on a fork. A person decides in the morning.

## The crew

Each handoff is a short Omega workflow step, so it is logged. SonarQube Cloud is both the input and the judge. Tirion does all the editing.

| Job | Role | What it does |
|---|---|---|
| Fix | scout | Reads and ranks the open SonarQube issues |
| Fix | planner | Applies fixed safety rules and logs every skip; Gemini may veto a candidate (one call per cycle) |
| Fix | fixer | Gives one issue to Tirion in a fresh git worktree and checks what changed |
| Fix | verifier | Runs the tests, analyses the branch, reads the quality gate, opens the pull request |
| Both | reporter | Writes the morning report from the log, with a short summary (one Gemini call per run) |
| Tests | tests_scout | Ranks files by uncovered lines and applies the skip rules |
| Tests | tester | Gives one file to Tirion in a fresh worktree and commits the tests |
| Tests | test_verifier | Checks and runs the new tests, then opens and reviews their pull request |

A pull request is opened as a draft. It is marked ready only after the required checks and the SonarQube quality gate pass. If they fail, the crew closes it and deletes its branch.

## What the crew will never do

- Merge anything, or mark a pull request ready by hand.
- Push or open a pull request anywhere but the fork. Before any push it asks GitHub who owns the base repository and refuses unless it is `FORK_OWNER`.
- Give Tirion secrets or network access. The worker runs with `fail-on-ask`, a required shell sandbox and no network.
- Weaken a test to make it pass: tests are only added, never changed or removed. The verifier rejects `skip`, `only`, `todo`, empty or trivial tests, edits outside the test folder, `NOSONAR`, and network or process use in the added lines.

## Recovery after a kill

The crew keeps its own state. `state.json` is replaced in one rename after every step, so a kill leaves either the old file or the new one. `children.json` lists the processes the crew started, and a lock file holds its PID. On the next `npm start` the crew ends only the processes in `children.json`, takes over the stale lock, says "Resuming run (N steps already saved)", skips finished steps and runs the interrupted step again from a clean worktree. This was tested with kills in the fix job, in the tests job, during the Tirion call, after the commit and during the pull request wait. The evidence is in `evidence/`.

## Decisions and trade-offs

- **A fork and draft pull requests.** A crew that opens pull requests against someone else's project is a nuisance. On a fork, the worst outcome is a closed pull request. A draft cannot be merged by accident, and "ready" then means something.
- **The gate decides, not the model.** Whether a change is worth a person's time comes from tests and the SonarQube gate, not from an LLM's opinion. Gemini is used only for a veto on candidates and for a short summary, and a summary that claims anything was merged, approved or reviewed is replaced by a fixed text from the log counts.
- **Recovery in the crew, not in Omega's durable pattern.** Each handoff is a short workflow run with no checkpointer, and recovery is the crew's `state.json`. That was simpler to test with real kills. Omega's tool journal (`omega-journal.sqlite`) is written per run as a record. The fuller durable-run pattern is not used.
- **Required checks exclude macOS.** The crew waits for `sonar`, `commit`, `eslint` and `ubuntu`. The macOS jobs of the target are slow and depend on GitHub runners; on at least one pull request (#15) their first attempt did not get a runner at all. The crew does not wait for them, and they are not part of the "verified" claim.
- **The verifier reads the whole test file.** An early version only read the added lines, and rejected a good test file that already imported its target. The load check now reads the whole resulting file.
- **Additive tests only.** A test change that only adds lines cannot hide a problem by editing an old test.
- **9 hours, not 6.** The unattended run was long enough to show a stable end state: six verified test pull requests in the first 37 minutes, then idle rescans.

## Known limits

- On test-only pull requests SonarQube shows no coverage on the pull request. A passing gate there means no new issues plus green required checks. It does not show a coverage gain. The crew also measures the new test file's coverage locally, but that figure is informational and never decides a result.
- The tests the crew adds are checked for form and for passing. They are not proof that the tests are meaningful. That is the job of the person who reviews the pull request.
- The tests of the target run on model-edited code outside Tirion's sandbox. They get none of the crew's secrets, but they run as the user. Only point the crew at a repository you trust.
- On our target the fix job ran out of eligible issues early, so most of a long run is the tests job followed by idle rescans.
- On Windows, Tirion's sandbox blocks Git's `sh.exe`, so some test runs inside Tirion fail where they pass outside it. The crew's own verification runs outside the sandbox and is the authority.

## Checks on the crew itself

`npm test` runs more than 200 tests that use fakes and need no keys, with 97.8% line coverage on `src/` at the time of writing. This repository's `main` is analysed by SonarQube Cloud on every push and passes the quality gate.