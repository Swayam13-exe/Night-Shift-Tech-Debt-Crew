# Night-Shift-Tech-Debt-Crew

A crew of [Omega](https://github.com/future-agi/omega) agents that fixes small, safe SonarQube Cloud issues
overnight. Each fix is made by a headless `tirion --prompt` worker, and a pull request is opened only when the
tests and the SonarQube quality gate pass on the fix branch. The crew also writes tests for uncovered files. The crew never merges anything.

## The agents

Each role is a step of an Omega workflow, so every handoff is written to the log.

| Role | What it does | Uses Gemini |
|---|---|---|
| scout | Reads the open issues of the target project and ranks them | No |
| planner | Applies fixed safety rules and logs every skip; Gemini may then veto a candidate | Yes, one call per cycle |
| fixer | Gives one issue to Tirion in a fresh git worktree and checks what it changed | No |
| verifier | Runs the tests, analyses the branch, reads the quality gate, then opens the pull request | No |
| reporter | Writes the morning report from what was recorded, with a short summary | Yes, one call per run |
| tests_scout | Ranks source files by uncovered lines and applies the skip rules of the tests job | No |
| tester | Gives one file to Tirion in a fresh git worktree and commits the tests it wrote | No |
| test_verifier | Checks and runs the new tests, then opens and reviews their pull request | No |

Each cycle runs the fix job first and the tests job second. `JOBS` controls which of the two run.

The planner takes an issue only if all of these hold: not a security or blocker issue; effort within
`MAX_EFFORT_MINUTES`; a source file that is not a test, generated, vendored or sensitive (auth, secrets,
payments, CI, config); and the file has tests, or the rule is a mechanical one such as an unused import.
If `RULE_ALLOWLIST` is set, any other rule is skipped with the reason "rule is not on the allowlist for this target"
and listed under Skipped in the report. `S7773` (Number static methods) is never treated as mechanical: it needs tests.

## Your fork, base branch and commit style

- `TARGET_GITHUB_REPO` must belong to `FORK_OWNER`, or the crew will not start. Before any push or pull request the
  crew also asks GitHub who owns the base repository and refuses unless it is `FORK_OWNER`, so nothing is opened
  against an upstream project.
- `TARGET_BASE_BRANCH` (default `main`) is the base of every fix branch and pull request.
- Commit messages and pull request titles are conventional: `fix: resolve S930 in lib/a.js`, or `refactor: ...` for
  restyling rules such as S7773.

## Tests: baseline and environment

Before anything is changed, the crew runs `TARGET_TEST_COMMAND` once on a clean checkout of the base branch and saves
the names of the failing tests in `state.json` (`baseline:tests`; a resumed run does not repeat it). A fix passes the
tests when it adds no failure beyond that baseline. A failing run that names no test counts as a failure, and a run
whose output mentions `tmp-N` is repeated once. Tests are read from `node --test` spec or TAP output; two tests
with the same name in different files are treated as one.

`TARGET_TEST_ENV` (comma separated `KEY=VALUE`) is set for the test child process only: never for setup, the worker
or global git settings.

A fix is refused if the worker changed other source files, deleted a file, removed lines from a test or added
`NOSONAR`. If SonarQube cannot analyse the branch, the fix stays on a local `crew/*` branch for you to look at.

## The tests job

The tests job asks Tirion for tests of files that SonarQube reports as uncovered. It takes files with the most
uncovered lines first and skips a file when:

- it has fewer than `MIN_UNCOVERED_LINES` uncovered lines (these are only counted, not listed one by one);
- it has more than `TEST_MAX_UNCOVERED_LINES` uncovered lines (0 means no cap);
- it is not in the repository, is not a source code file, or is a test file (including anything under
  `TARGET_TEST_DIR`);
- it is generated or vendored;
- a fix holds it, or an open pull request on the fork already changes it. If the open pull requests cannot be read,
  the job takes nothing in that cycle;
- the crew's test branch for it already has a pull request.

Before anything is pushed, the test change must pass these checks:

- it touches files only under `TARGET_TEST_DIR`, and deletes or renames nothing;
- it is purely additive: no existing line is removed or changed;
- it adds no `skip`, `only` or `todo` test, no empty test and no trivial assertion, and the added lines of each
  changed file hold an assertion call;
- it loads the file under test (this check reads the whole changed test file, not only its added lines);
- its added lines do not import `http`, `https`, `net`, `dns`, `tls` or `child_process`, and do not use `fetch` or
  `XMLHttpRequest`;
- it adds no Windows line endings and no token-shaped string.

Each new or changed test file then runs alone twice with `TARGET_TEST_FILE_COMMAND`, and the full suite runs against
the clean-base baseline. ESLint from the target repository runs on the new test files before the push.

If a test file fails when run alone, does not load the file under test or fails lint, Tirion gets one repair attempt,
provided `MAX_ATTEMPTS` still has room for it. The repaired change goes through the checks again.

The pull request is opened as a draft and is marked ready only after the required checks and the quality gate pass.
When SonarQube has no coverage for the file on the pull request, the crew also measures the new test file's coverage
locally. That figure is informational and never decides a result. The crew never merges.

## Setup

You need Node.js 22.18 or later, git, and Tirion signed in to a model provider.

1. `npm ci --ignore-scripts`
2. Copy `.env.example` to `.env` and fill it in. `.env` is ignored by git.
3. Point `TARGET_REPO_DIR` at a local clone of a **separate** repository, `TARGET_GITHUB_REPO` at your fork of it on
   GitHub, and `FORK_OWNER` at the account that owns the fork.
4. On that repository's SonarQube Cloud project:
   - turn **Automatic Analysis** off, so the crew can analyse fix branches;
   - make sure the main branch has been analysed;
   - report test coverage (for example `sonar.javascript.lcov.reportPaths` in `sonar-project.properties`, with
     `TARGET_TEST_COMMAND` producing that file). Without it, a gate that requires coverage on new code fails.
5. `npm start`

### Where `git` and `tirion` come from

The crew resolves both to absolute paths once, at startup, logs them, and starts them only by those paths.
It takes `GIT_BIN` and `TIRION_BIN` if set, and otherwise the first match on `PATH` (on Windows, following
`PATHEXT` for `.exe` and `.com` files). Relative paths are rejected, and relative `PATH` entries are ignored.

**Set both variables to avoid trusting `PATH` at all to find these two tools.** This does not cover
`TARGET_SETUP_COMMAND`, `TARGET_TEST_COMMAND` or programs that git and Tirion start themselves: those still
use `PATH`.

Branch analysis before a pull request exists needs a public project or a paid SonarQube Cloud plan.

To run it every night, have cron or Windows Task Scheduler call `npm start` in this folder.

## Limits and long runs

| Setting | Default | Meaning |
|---|---|---|
| `MAX_FIXES` | 5 | Verified fixes (ready pull requests) before the run stops |
| `MAX_ATTEMPTS` | 10 | Attempts, failed and unverified ones included, before the run stops. A test file that fails alone, does not load its source or fails lint gets one repair, which counts as one more attempt |
| `JOBS` | `fix,tests` | Which jobs run; the fix job always goes first |
| `MAX_TEST_PRS` | 3 | Verified test pull requests before the tests job stops; 0 means none |
| `MIN_UNCOVERED_LINES` | 10 | The tests job takes only files with at least this many uncovered lines |
| `TEST_MAX_UNCOVERED_LINES` | 300 | The tests job skips files with more uncovered lines than this; 0 means no cap |
| `TARGET_TEST_DIR` | `test` | The folder of the target where the tests job may add or change files |
| `TARGET_TEST_FILE_COMMAND` | `node --test` | Runs one test file; the file's path is appended |
| `OMEGA_JOURNAL` | `on` | `on` or `off`: whether Omega's tool journal is written to `omega-journal.sqlite` in the run folder |
| `MAX_CYCLES` | 0 | Scout-to-verify rounds; 0 means no limit |
| `MAX_RUN_HOURS` | 8 | The run ends after this long, counted from the latest start |
| `RESCAN_MINUTES` | 0 | When no job finds work, wait this long (up to 240) and scan again; 0 ends the run. Waiting cycles do not count toward `MAX_CYCLES` |
| `GEMINI_MODEL` | `gemini-3.5-flash-lite` | The model, changeable without code changes |
| `GEMINI_RPM` / `GEMINI_RPD` | 12 / 500 | Pacing per minute and hard daily budget |

`MAX_RUN_HOURS` counts from the latest start of the crew, so a resumed run gets a full new window.

For a long night, raise `MAX_FIXES` (for example to 40). After each round the crew reads the issues again, and it
ends as soon as no eligible issue is left, unless `RESCAN_MINUTES` is set: then it waits and scans again
until `MAX_RUN_HOURS` or `MAX_CYCLES`. How long a run lasts depends on your backlog.

A rate-limit reply makes the crew wait and retry. A daily quota error stops the run, saves it and writes the
report; the next `npm start` continues it.

## What is saved

Everything is in `runs/<run id>/`. `runs/` is in `.gitignore`. Evidence runs are copied unchanged into
`evidence/<name>/` after a secret scan and committed on purpose.

| File | Content |
|---|---|
| `log.jsonl` | One line per step, append-only |
| `timeline.md` | The same steps for people, append-only |
| `state.json` | Progress, replaced in one rename after every step |
| `report.md` | What was fixed, failed, skipped, whether the gate passed, and what needs you. Its Interruptions section lists every resume found in `log.jsonl` |
| `children.json` | The processes the crew started; on restart it ends only those |
| `omega-journal.sqlite` | Omega's tool journal (see `OMEGA_JOURNAL`) |

After a crash or kill, `npm start` resumes the newest unfinished run. Finished steps are not repeated; the step
that was interrupted runs again from a clean worktree. Known tokens are masked in the log and the report.

## Headless Tirion: access and approvals

The worker is started like this:

```
tirion --prompt @task.md -C <worktree> --access workspace --prompt-permission-mode fail-on-ask
  --shell-sandbox required --no-subagents --no-memory-auto-save --timeout 900 --result-file result.json
```

- A `--prompt` run never waits for a person.
- `--prompt-permission-mode` answers what would need approval. The default, `allow-and-record`, allows eligible
  requests once. The crew uses `fail-on-ask`, which denies them and exits 1, so an unusual request fails that one
  issue.
- Network requests are denied without `--allow-network`, which the crew does not pass.
- Permission rules still apply, including `Allow` rules in a target repository you have trusted.
- The worker's environment has no SonarQube, GitHub or Gemini secrets and no `TIRION_TRUST_*` switches.

The worker uses your Tirion model settings, not `GEMINI_MODEL`, and its model usage is billed separately.

## Vortex in the worker

Vortex is not used. It is off by default and no run or result here depends on it.

## Evidence

The evidence from real runs is in the [`evidence/`](evidence/) folder; see its [README](evidence/README.md).
The raw logs are in `evidence/`, not in `runs/`, because `runs/` is gitignored.

## Real run

In one real run, the first 37 minutes produced 6 verified test pull requests. After that, 27 idle rescans, one every
20 minutes, found nothing new. The run lasted 9 hours in total. The fix job had no new eligible issues on this
target, so it produced no fixes in that run.

## Safety

The tests of the target repository run on model-edited code **outside** Tirion's sandbox. They get none of the
crew's secrets in their environment, but they run as you and can read files on your machine. Only point the crew at
a repository you trust.

If you kill the crew while Tirion is working, check that no `tirion` process is left running before you restart.
The crew records the processes it starts in `children.json` and, on restart, ends only those.

## Pull the plug yourself

1. Run `npm start`.
2. Wait until `timeline.md` shows "Handing tests for ... to Tirion".
3. Stop the crew by the exact PID in `runs\crew.pid.lock`, never by process name.
4. Check that no `tirion` process is left.
5. Run `npm start` again.

Expect a "Resuming run ... (N steps already saved)" line and "already done, skipped (resumed)" lines.
`children.json` lists the processes the crew started, and the restart ends only those.

## Known limits

- For test-only pull requests SonarQube reports no coverage on the pull request. A passing gate there means no new
  issues, together with green required checks. It does not show a coverage gain.
- Omega's tool journal is written to `omega-journal.sqlite` in the run folder. With `OMEGA_JOURNAL=off`, or if it
  cannot be opened, the run goes on without it and the `OMEGA_WORKFLOW_TOOL_JOURNAL_ABSENT` warning is expected.
  Either way the crew's own step store in `state.json` keeps finished steps from being repeated.
- The Omega journal is a record; recovery comes from the crew's own `state.json`.
- Lint is skipped, not failed, when ESLint or its config is missing.

## Development

`npm test` runs the tests with coverage; they use fakes and need no keys. `.github/workflows/sonarqube.yml`
analyses this repository and needs one repository secret, `SONAR_TOKEN`, with Automatic Analysis turned off.

Licensed under the [MIT License](LICENSE).
