Found in a real Night Shift test on GitHub Actions: the morning report only describes the last loop cycle. Cycle 1 kept 8 fixes and took Crumb & Co from grade D (55) to A (100); cycles 2 and 3 found nothing new, and each one rewrote runs/<run-id>/MORNING_REPORT.md and .html, so the final report says "No fixes were kept" and "A -> A". Read src/reporter.js, src/loop.js and the loop code in src/cli.js first. Do not edit anything under .github/.

1. Whole-night report
- The morning report for a run covers every cycle of that run (including cycles resumed on another machine after a restart), not just the latest one. Keep a run-level summary in the run directory (for example runs/<run-id>/night.json, atomic writes) that each cycle merges into: first grade seen per site, latest grade, every fix kept / rejected / blocked / deferred / already fixed with its cycle number and time, regressions, failed audits, needs-human items (deduplicated by fingerprint), cycles completed, total duration, model calls, Tirion calls and estimated cost.
- Rewrite MORNING_REPORT.md and .html from that summary after every cycle, so the file is always complete even if the night is killed.
- Header: the run id (not a cycle id), the night's start and end time, number of cycles, and "Before -> After" using the first and latest grade for each site.
- Add a short "Timeline" section: one line per cycle (time, what was audited, what changed), with quiet cycles grouped as "cycles 2-14: re-checked, nothing new".
- Use " | " or separate lines instead of the "·" character anywhere in the report.

2. Pull request
- The pull request step fails with a truncated "GraphQL: Something went wrong ..." message. Log the full gh error (still ANSI-stripped, cap 500 characters for this message only). If a pull request for the branch already exists, update its body instead of creating a new one. Retry once after 10 seconds. If it still fails, report "pull request not opened" with the reason in the morning report; never fail the run for it.
- The PR body lists every fix kept on that branch across the whole night, with the page, the rule and a one-line summary.

3. Tests
- Two-cycle test: cycle 1 keeps fixes, cycle 2 finds nothing; the report still shows the cycle 1 fixes and the D -> A grade change.
- Resume test: a run restarted with the same --run-id keeps the earlier cycles in the report.

Run npm run lint and npm run coverage and make sure both pass. Do not create git commits yourself. Do not add any AI attribution or co-author lines anywhere.
