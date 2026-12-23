<h1 align="center">Night-Shift-Tech-Debt-Crew</h1>

<p align="center">
  <b>The tech debt night crew.</b> Omega agents read SonarQube Cloud, hand small fixes and missing tests to Tirion,<br>
  and open a pull request only when the tests and the quality gate pass. A person reviews it in the morning.
</p>

<p align="center">
  <a href="https://sonarcloud.io/summary/new_code?id=Swayam13-exe_Night-Shift-Tech-Debt-Crew"><img alt="Quality Gate Status" src="https://sonarcloud.io/api/project_badges/measure?project=Swayam13-exe_Night-Shift-Tech-Debt-Crew&metric=alert_status"></a>
  <img alt="Node 22.18 or later" src="https://img.shields.io/badge/node-%3E%3D22.18-339933?logo=node.js&logoColor=white">
  <img alt="Built with Tirion" src="https://img.shields.io/badge/built%20with-Tirion-6d28d9">
  <img alt="Agents on Omega" src="https://img.shields.io/badge/agents-Omega-1d4ed8">
  <a href="LICENSE"><img alt="MIT License" src="https://img.shields.io/badge/license-MIT-blue"></a>
</p>

<p align="center"><b>Demo video (2:24):</b> <a href="https://youtu.be/DjDZKfsISQ8">https://youtu.be/DjDZKfsISQ8</a></p>

Built for the WeMakeDevs x Sonar x Future AGI **Night Shift** hackathon. Every dev team has jobs nobody wants:
small static-analysis findings, and files with no tests. This crew picks those up overnight, one at a time, and
leaves the result as pull requests on a fork. It never merges anything and it never opens a pull request against
the upstream project. Our target was a fork of [nodejs/node-core-utils](https://github.com/nodejs/node-core-utils), the command line tools Node.js core collaborators use: [Swayam13-exe/node-core-utils](https://github.com/Swayam13-exe/node-core-utils). Every pull request the crew opened is on that fork.

![How the night crew works](docs/flow.svg)

## Results at a glance

| What | Result |
|---|---|
| Unattended run | **9 hours**, 07:48 to 16:48 UTC (13:18 to 22:18 IST). No command was sent to the crew while it ran. |
| Pull requests | **6 verified test pull requests** on the fork (#12 to #17), each with its tests passing and the quality gate OK, all in the first 37 minutes |
| After that | 27 idle rescans, one every 20 minutes, found nothing new that was eligible. The fix job had no new eligible issues on this target, so that run made no fixes. |
| One failure | Tests for `lib/update-v8/updateCrates.js` failed a lint rule even after one repair. The crew opened no pull request for them and said so in the report. |
| Pull the plug | The crew was killed three times mid-job in a fix run and three times in a tests run. Each time `npm start` resumed without repeating finished work. |
| Earlier runs | They also opened fix pull requests (#2 to #4 and #6) and test pull requests (#7 and #9) on the fork. |
| This repository | The SonarQube Cloud quality gate passes on `main`. |

The raw logs of these runs are in [`evidence/`](evidence/); see its [README](evidence/README.md) for which run proves what.

## What the morning report looks like

This is a shortened copy of the `report.md` that the 9 hour run wrote by itself:

```
# Night crew report, run 2026-12-22T07-48-34-727Z

Ended because the time limit of 9 hours was reached. Verified fixes: 0. Attempts: 9.
Verified test pull requests: 6. Gemini requests today: 1.

## Tests added
- lib/request.js: https://github.com/Swayam13-exe/node-core-utils/pull/12 (coverage of lib/request.js: 54.8% on
  main, not measured on this PR; local: the new test file alone covers 65.8% of lib/request.js (374 of 568 lines,
  node's line count, not SonarQube's))
- lib/wpt/index.js: https://github.com/Swayam13-exe/node-core-utils/pull/16 (...)

## Test attempts that did not pass
- failed after one repair: tests for lib/update-v8/updateCrates.js: lint failed:
  @stylistic/max-len at test/unit/update_v8_update_crates.test.js:34

## Quality gate
The gate ran for 6 of 7 test pull requests: 6 passed, 0 failed.

## Needs your approval
- Review and merge the tests for lib/request.js: https://github.com/Swayam13-exe/node-core-utils/pull/12
```

The list under "Needs your approval" is the only place where a person is required. When a run is interrupted and
resumed, the report also has an Interruptions section that lists every resume found in the log.

## What we ran it against

- **Target:** [`Swayam13-exe/node-core-utils`](https://github.com/Swayam13-exe/node-core-utils), a fork of
  [`nodejs/node-core-utils`](https://github.com/nodejs/node-core-utils). Its SonarQube Cloud project had 44 open
  issues, which the scout ranked. The crew's pull requests are listed under
  [pull requests](https://github.com/Swayam13-exe/node-core-utils/pulls) on the fork, and none was opened upstream.
- **Long run settings:** `JOBS=fix,tests`, `RULE_ALLOWLIST=javascript:S7773,javascript:S930,javascript:S2871`,
  `MAX_FIXES=5`, `MAX_TEST_PRS=6`, `MAX_ATTEMPTS=40`, `MIN_UNCOVERED_LINES=5`, `TEST_MAX_UNCOVERED_LINES=300`,
  `RESCAN_MINUTES=20`, `MAX_RUN_HOURS=9`.
- **Versions:** Tirion 0.5.0.983, Omega 1.4.2 (`@future-agi/omega-core`), Node.js 22.18 or later, and Gemini
  `gemini-3.5-flash-lite` on the free tier for the planner veto and the report summary.

## Where each tool is used

- **Tirion** does all the editing. A headless `tirion --prompt` worker gets one issue, or one file that needs tests,
  in a fresh git worktree, with `--prompt-permission-mode fail-on-ask`, a required shell sandbox and no network. This
  repository was built with Tirion too.
- **Omega** runs the crew. Each handoff (scout, planner, fixer, tester, verifier, reporter) is a short Omega workflow
  step, so every handoff is logged, and Omega's tool journal is written to `omega-journal.sqlite` in the run folder.
  Omega's fuller durable-run pattern (a workflow run store with a checkpointer) is not used. Recovery comes from the
  crew's own `state.json`, and the journal is a record next to it.
- **SonarQube Cloud** is both the input and the judge. The scout reads the open issues and the uncovered files from
  it, and the verifier reads the quality gate of each pull request before the pull request is marked ready. This
  repository's own `main` branch is analysed by SonarQube Cloud on every push and must pass the gate.
- **Together:** SonarQube finds the work, Tirion does it, Omega keeps the handoffs recorded and resumable, and the
  SonarQube gate decides whether the result is worth a person's time.

## How it works

Each cycle runs the fix job first and the tests job second. `JOBS` controls which of the two run. A role is a step
of an Omega workflow, so every handoff is written to the log.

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

The planner takes an issue only if all of these hold: not a security or blocker issue; effort within
`MAX_EFFORT_MINUTES`; a source file that is not a test, generated, vendored or sensitive (auth, secrets,
payments, CI, config); and the file has tests, or the rule is a mechanical one such as an unused import.
If `RULE_ALLOWLIST` is set, any other rule is skipped with the reason "rule is not on the allowlist for this target"
and listed under Skipped in the report. `S7773` (Number static methods) is never treated as mechanical: it needs tests.

## Fork, base branch and commit style

- `TARGET_GITHUB_REPO` must belong to `FORK_OWNER`, or the crew will not start. For our runs that is
  `Swayam13-exe/node-core-utils` and `Swayam13-exe`. Before any push or pull request the crew also asks GitHub who
  owns the base repository and refuses unless it is `FORK_OWNER`, so nothing is opened against an upstream project.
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
| `MAX_RUN_HOURS` | 8 | The run ends after this long, counted from the latest start of the crew, so a resumed run gets a full new window |
| `RESCAN_MINUTES` | 0 | When no job finds work, wait this long (up to 240) and scan again; 0 ends the run. Waiting cycles do not count toward `MAX_CYCLES` |
| `GEMINI_MODEL` | `gemini-3.5-flash-lite` | The model, changeable without code changes |
| `GEMINI_RPM` / `GEMINI_RPD` | 12 / 500 | Pacing per minute and hard daily budget |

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

## Pull the plug yourself

1. Run `npm start`.
2. Wait until `timeline.md` shows "Handing tests for ... to Tirion".
3. Stop the crew by the exact PID in `runs\crew.pid.lock`, never by process name.
4. Check that no `tirion` process is left.
5. Run `npm start` again.

Expect a "Resuming run ... (N steps already saved)" line and "already done, skipped (resumed)" lines. The restart
ends only the processes listed in `children.json`.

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

The worker uses your Tirion model settings, not `GEMINI_MODEL`.

## Evidence

The evidence from real runs is in the [`evidence/`](evidence/) folder; see its [README](evidence/README.md).
The raw logs are in `evidence/`, not in `runs/`, because `runs/` is gitignored.

Design notes, trade-offs and known limits: [docs/design.md](docs/design.md).

## Safety

The tests of the target repository run on model-edited code **outside** Tirion's sandbox. They get none of the
crew's secrets in their environment, but they run as you and can read files on your machine. Only point the crew at
a repository you trust.

If you kill the crew while Tirion is working, check that no `tirion` process is left running before you restart.
The crew records the processes it starts in `children.json` and, on restart, ends only those.

## Known limits

- For test-only pull requests SonarQube reports no coverage on the pull request. A passing gate there means no new
  issues, together with green required checks. It does not show a coverage gain.
- Omega's tool journal is written to `omega-journal.sqlite` in the run folder. With `OMEGA_JOURNAL=off`, or if it
  cannot be opened, the run goes on without it and the `OMEGA_WORKFLOW_TOOL_JOURNAL_ABSENT` warning is expected.
  The journal is a record; recovery comes from the crew's own step store in `state.json`, which keeps finished steps
  from being repeated.
- Lint is skipped, not failed, when ESLint or its config is missing.
- On the target we used, the fix job ran out of eligible issues early, so most of a long run is the tests job
  followed by idle rescans.

## Development

`npm test` runs the tests with coverage; they use fakes and need no keys. `.github/workflows/sonarqube.yml`
analyses this repository and needs one repository secret, `SONAR_TOKEN`, with Automatic Analysis turned off.

## License

This project is released under the [MIT License](LICENSE).