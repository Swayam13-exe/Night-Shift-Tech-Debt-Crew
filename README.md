# Night-Shift-Tech-Debt-Crew

A crew of [Omega](https://github.com/future-agi/omega) agents that fixes small, safe SonarQube Cloud issues
overnight. Each fix is made by a headless `tirion --prompt` worker, and a pull request is opened only when the
tests and the SonarQube quality gate pass on the fix branch. The crew never merges anything.

## The agents

Each role is a step of an Omega workflow, so every handoff is written to the log.

| Role | What it does | Uses Gemini |
|---|---|---|
| scout | Reads the open issues of the target project and ranks them | No |
| planner | Applies fixed safety rules and logs every skip; Gemini may then veto a candidate | Yes, one call per cycle |
| fixer | Gives one issue to Tirion in a fresh git worktree and checks what it changed | No |
| verifier | Runs the tests, analyses the branch, reads the quality gate, then opens the pull request | No |
| reporter | Writes the morning report from what was recorded, with a short summary | Yes, one call per run |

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
| `MAX_CYCLES` | 0 | Scout-to-verify rounds; 0 means no limit |
| `MAX_RUN_HOURS` | 8 | No new fix starts after this long |
| `RESCAN_MINUTES` | 0 | When no job finds work, wait this long (up to 240) and scan again; 0 ends the run. Waiting cycles do not count toward `MAX_CYCLES` |
| `GEMINI_MODEL` | `gemini-3.5-flash-lite` | The model, changeable without code changes |
| `GEMINI_RPM` / `GEMINI_RPD` | 12 / 500 | Pacing per minute and hard daily budget |

For a long night, raise `MAX_FIXES` (for example to 40). After each round the crew reads the issues again, and it
ends as soon as no eligible issue is left, unless `RESCAN_MINUTES` is set: then it waits and scans again
until `MAX_RUN_HOURS` or `MAX_CYCLES`. How long a run lasts depends on your backlog.

A rate-limit reply makes the crew wait and retry. A daily quota error stops the run, saves it and writes the
report; the next `npm start` continues it.

## What is saved

Everything is in `runs/<run id>/`, which is **not** ignored by git, so you can commit it.

| File | Content |
|---|---|
| `log.jsonl` | One line per step, append-only |
| `timeline.md` | The same steps for people, append-only |
| `state.json` | Progress, replaced in one rename after every step |
| `report.md` | What was fixed, failed, skipped, whether the gate passed, and what needs you |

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

Set `VORTEX_CLOUD=eu` (or `us`) and `SONAR_ORGANIZATION` to pass the worker the `TIRION_VORTEX_*` variables.
It is off by default. With a made-up token, `tirion vortex status` read those variables and rejected the token,
so the headless setup path works. A worker run with a real token has **not** been tried. To try it:

```
node --env-file=.env scripts/trial-worker.js
```

That script fixes one planted issue in a temporary repository. With Vortex on, edited files are sent to SonarQube
for analysis.

## Safety

The tests of the target repository run on model-edited code **outside** Tirion's sandbox. They get none of the
crew's secrets in their environment, but they run as you and can read files on your machine. Only point the crew at
a repository you trust.

If you kill the crew while Tirion is working, check that no `tirion` process is left running before you restart.

## Development

`npm test` runs the tests with coverage; they use fakes and need no keys. `.github/workflows/sonarqube.yml`
analyses this repository and needs one repository secret, `SONAR_TOKEN`, with Automatic Analysis turned off.

Licensed under the [MIT License](LICENSE).
