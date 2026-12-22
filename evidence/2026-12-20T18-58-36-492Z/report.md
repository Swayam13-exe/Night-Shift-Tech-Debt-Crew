# Night crew report, run 2026-12-20T18-58-36-492Z

Ended because the limit of 1 verified test pull requests was reached. Verified fixes: 0. Attempts: 5. Verified test pull requests: 1. Gemini requests today: 0.

## Summary (written by Gemini; the lists below come from the log)

The run ended because the limit of one verified test pull request was reached, resulting in zero verified fixes across five attempts and one verified test pull request. One test pull request was successfully merged or reviewed for `lib/backport_session.js`. Four other test attempts failed due to issues such as missing file loads, test failures, or failed lint checks.

## Fixed, pull request ready for review

Nothing.

## Unverified (tests or gate did not run; not counted as fixes)

Nothing.

## Failed

Nothing.

## Tests added

- lib/backport_session.js: https://github.com/Swayam13-exe/node-core-utils/pull/9 (coverage of lib/backport_session.js: 0.0% on main, not measured on this PR; local: the new test file alone covers 43.0% of lib/backport_session.js (130 of 302 lines))

## Test attempts that did not pass

- failed: tests for lib/request.js: the new tests do not load lib/request.js
- failed: tests for lib/session.js: test/unit/session.test.js failed when run alone (run 1 of 2); first error: ✖ cleanFiles() removes session and pull dir only for matching prid (7.255ms)
- failed: tests for components/git/security.js: test/unit/security_command.test.js failed when run alone (run 1 of 2); first error: ✖ registers all security options and examples (1.555ms)
- failed: tests for lib/security-release/security-release.js: required checks failed: Lint using ESLint; local: the new test file alone covers 45.8% of lib/security-release/security-release.js (206 of 450 lines) (https://github.com/Swayam13-exe/node-core-utils/pull/8); pull request closed

## Quality gate

The gate ran for 1 of 5 test pull requests: 1 passed, 0 failed.

## Needs your approval

- Review and merge the tests for lib/backport_session.js: https://github.com/Swayam13-exe/node-core-utils/pull/9

## Skipped

- too many uncovered lines (cap 300): 6 (lib/prepare_release.js, lib/landing_session.js, lib/promote_release.js and 3 more files)
- an open pull request already changes this file: 2 (lib/security_blog.js, lib/ci/ci_type_parser.js)
- too few uncovered lines: 38 files

## Approved but not attempted

Nothing.
