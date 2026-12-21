Hardening pass. We attacked Nightlight with a fake Tirion, a local target repo, SIGKILLs and bad input. These are the failures we found, in priority order. Read the relevant code first, fix each one, and add a regression test for each. Do not edit anything under .github/.

1. Hung Tirion never times out (src/tirion.js). On timeout only the direct child gets SIGKILL and the promise waits for "close", so any grandchild that keeps stdout open (Tirion spawns subagents and shell commands) hangs the crew forever. Spawn Tirion detached in its own process group, on timeout send SIGTERM to the whole group, then SIGKILL to the group after 10 seconds, and settle the promise on "exit" (or the kill deadline) instead of waiting for "close". Test with a fake binary that starts `sleep 600` and holds stdout open: the run must record "blocked: Tirion timed out" within timeout + 15 seconds and leave no process behind.

2. SIGTERM/SIGINT are ignored by the CLI (src/cli.js). `timeout 200 node src/cli.js` kept running after SIGTERM. Handle both signals: log "stopping on SIGTERM at step N", kill any running Tirion process group, let the current checkpoint stay as is, and exit within 10 seconds with code 143 (or 130 for SIGINT). A later start with the same --run-id must resume normally.

3. Two processes on one run cause a retry storm. Starting a second process with the same --run-id made "fix 2 of 8" start 22 times and crashed the first process ("Omega step fixer ended running"). Add a run lock (runs/<run-id>/lock.json with pid, hostname and a heartbeat time refreshed every 30 seconds). A second process exits with a clear message and code 75 while the lock is fresh; a lock older than 2 minutes is stale and may be taken over (log "took over stale lock from pid X"). Also cap attempts per step at 3: after that the finding is recorded "blocked: too many attempts" and the run moves on.

4. A damaged Omega store kills every run. If .nightlight/omega/runs.json cannot be read or decrypted, move it aside to runs.json.damaged-<timestamp>, log "Omega store damaged; moved aside and continuing from run state", and continue from runs/<run-id>/loop.json and the kept-fix fingerprints (re-audit, never redo kept fixes).

5. Tirion is paid to fix issues that are already gone. When an earlier fix already resolved a later finding (for example two image-alt findings on one page), re-check the page before calling Tirion and record "already fixed by an earlier fix" without calling Tirion.

6. Spending cap for Tirion. MAX_MODEL_CALLS only counts the crew's own model calls, but Tirion is where the money goes. Add MAX_TIRION_CALLS (default 20 per process run, 0 means Tirion is never called). When reached, remaining queued findings are recorded "deferred: Tirion budget reached" and shown in the morning report; the next cycle may continue once a new process starts.

7. Error text in reports is noisy. Strip ANSI escape codes from every error, keep only the first line, cap at 200 characters (applies to run.log and both morning reports).

8. A 404 page reached through a broken internal link is reported as a "failed audit". The Scout should not crawl into pages that return 404; the broken link finding already covers it. Failed audits are only for pages that should exist (the site root, and pages that return 5xx or network errors).

9. A missing --sites file is silently ignored when .nightlight/active-run.json exists: the CLI resumes an unrelated old run. Only auto-resume the active run when it was started with the same sites file path, otherwise start fresh; and a missing or unreadable sites file must always fail with a clear message and a non-zero exit code.

10. Fatal errors exit with code 1, budget pauses with code 0, and "already running" with code 75. Document the exit codes and the new env vars (MAX_TIRION_CALLS) in README.md and .env.example.

11. A fresh clone ignores the already-pushed fix branch (src/git.js checkoutBranch). When the local branch does not exist but origin/<branch> does, check it out tracking origin/<branch> instead of creating it from origin/main, so a second machine continues the same branch and its push fast-forwards. Test with a local bare repo.

12. The fix branch name changes at midnight. Use the run's start date (saved in the run state) for nightlight/<site>-<date>, not the current date, so a night run that crosses midnight keeps one branch and one pull request.

Run npm run lint and npm run coverage and make sure both pass. Do not create git commits yourself. Do not add any AI attribution or co-author lines anywhere.
