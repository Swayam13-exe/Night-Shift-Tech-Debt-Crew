# Night crew report, run 2026-12-22T07-48-34-727Z

Ended because the time limit of 9 hours was reached. Verified fixes: 0. Attempts: 9. Verified test pull requests: 6. Gemini requests today: 1.

## Summary (written by Gemini; the lists below come from the log)

This run ended because the time limit of 9 hours was reached, recording 0 verified fixes across 9 attempts. There were 6 verified test pull requests ready for review and merge. One test attempt for `lib/update-v8/updateCrates.js` failed after one repair due to a lint error. The quality gate ran for 6 of 7 test pull requests, resulting in 6 passes and 0 failures.

## Fixed, pull request ready for review

Nothing.

## Unverified (tests or gate did not run; not counted as fixes)

Nothing.

## Failed

Nothing.

## Tests added

- lib/request.js: https://github.com/Swayam13-exe/node-core-utils/pull/12 (coverage of lib/request.js: 54.8% on main, not measured on this PR; local: the new test file alone covers 65.8% of lib/request.js (374 of 568 lines, node's line count, not SonarQube's))
- lib/update-v8/backport.js: https://github.com/Swayam13-exe/node-core-utils/pull/13 (coverage of lib/update-v8/backport.js: 0.0% on main, not measured on this PR; local: the new test file alone covers 62.4% of lib/update-v8/backport.js (191 of 306 lines, node's line count, not SonarQube's))
- lib/cherry_pick.js: https://github.com/Swayam13-exe/node-core-utils/pull/14 (coverage of lib/cherry_pick.js: 45.6% on main, not measured on this PR; local: the new test file alone covers 56.3% of lib/cherry_pick.js (98 of 174 lines, node's line count, not SonarQube's))
- components/git/release.js: https://github.com/Swayam13-exe/node-core-utils/pull/15 (coverage of components/git/release.js: 0.0% on main, not measured on this PR; local: the new test file alone covers 48.4% of components/git/release.js (109 of 225 lines, node's line count, not SonarQube's))
- lib/wpt/index.js: https://github.com/Swayam13-exe/node-core-utils/pull/16 (coverage of lib/wpt/index.js: 69.3% on main, not measured on this PR; local: the new test file alone covers 88.6% of lib/wpt/index.js (209 of 236 lines, node's line count, not SonarQube's))
- components/git/land.js: https://github.com/Swayam13-exe/node-core-utils/pull/17 (coverage of components/git/land.js: 0.0% on main, not measured on this PR; local: the new test file alone covers 66.2% of components/git/land.js (145 of 219 lines, node's line count, not SonarQube's))

## Test attempts that did not pass

- failed after one repair: tests for lib/update-v8/updateCrates.js: lint failed: @stylistic/max-len at test/unit/update_v8_update_crates.test.js:34

## Quality gate

The gate ran for 6 of 7 test pull requests: 6 passed, 0 failed.

## Needs your approval

- Review and merge the tests for lib/request.js: https://github.com/Swayam13-exe/node-core-utils/pull/12
- Review and merge the tests for lib/update-v8/backport.js: https://github.com/Swayam13-exe/node-core-utils/pull/13
- Review and merge the tests for lib/cherry_pick.js: https://github.com/Swayam13-exe/node-core-utils/pull/14
- Review and merge the tests for components/git/release.js: https://github.com/Swayam13-exe/node-core-utils/pull/15
- Review and merge the tests for lib/wpt/index.js: https://github.com/Swayam13-exe/node-core-utils/pull/16
- Review and merge the tests for components/git/land.js: https://github.com/Swayam13-exe/node-core-utils/pull/17

## Skipped

- no tests cover the file and the rule is not a mechanical one: 6 (lib/update-v8/backport.js, components/git/security.js, lib/update-v8/updateCrates.js and 3 more files)
- rule is not on the allowlist for this target: 19 (lib/run.js, lib/promote_release.js, components/git/wpt.js and 16 more files)
- already has a pull request: 9 (lib/ci/failure_aggregator.js, lib/update-v8/common.js, lib/ci/ci_type_parser.js and 6 more files)
- too many uncovered lines (cap 300): 6 (lib/prepare_release.js, lib/landing_session.js, lib/promote_release.js and 3 more files)
- an open pull request already changes this file: 2 (lib/security_blog.js, lib/ci/ci_type_parser.js)
- too few uncovered lines: 29 files

## Approved but not attempted

Nothing.
