# Evidence

Raw run folders from the crew, copied unchanged after a secret scan. Times are UTC (the Z); IST is UTC plus 5:30.

| Run folder | What it proves |
|---|---|
| `2026-12-22T07-48-34-727Z` | The long unattended run. Started 07:48:34Z (13:18 IST), finished 16:48:34Z (22:18 IST): exactly 9 hours, no commands sent to the crew. The crew stopped by itself at its time limit. |
| `2026-12-19T08-57-07-333Z` | Pull-the-plug test, fix job. The crew was killed 3 times mid-job and resumed each time without repeating finished work. Ended with PR #6. |
| `2026-12-20T18-58-36-492Z` | Pull-the-plug test, tests job. Killed 3 times, including right after a test commit; it resumed with "already done, skipped" and opened PR #9. |

## The 9 hour run in plain words
- The first 37 minutes did all the work: 6 test pull requests (#12 to #17) on the fork, each with tests passing and the quality gate OK (from 07:56Z to 08:25Z).
- One attempt (`lib/update-v8/updateCrates.js`) failed after one repair on a lint rule, and the crew closed it without pushing anything as ready.
- After 08:25Z nothing eligible was left, so the crew scanned every 20 minutes (27 scans) and found no new work. The report says this.
- No pull request was merged by the crew. They are all waiting for a human.

## Notes
- The long run used the crew code at commit `ac5e4aa`. The two pull-the-plug runs used earlier versions of the crew, before later fixes.
- Each folder has `timeline.md` (readable), `log.jsonl` (the same, one record per line), `state.json` (the saved steps the crew resumes from), `report.md` and `children.json`. The long run also has `omega-journal.sqlite`.
- Rehearsal runs are not included on purpose.