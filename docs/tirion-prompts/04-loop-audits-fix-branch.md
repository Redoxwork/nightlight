Small fix for long --loop runs. Read src/units.js, src/regression-watch.js, src/scout.js and src/gatekeeper.js first. Do not edit anything under .github/.

Problem: fixes for a "fix" mode site with a "subdir" live on the branch nightlight/<site>-<date>, not on the live URL. On the next loop cycle the Scout audits the live URL again, sees the same issues, wrongly reports them as regressions and queues them again, so Tirion is paid to redo the same fixes every cycle.

Change:
- For fix-mode sites with a subdir, once the working branch exists in .nightlight/targets/<site>, every later cycle audits that branch's subdir served on a local node:http server (the same way the Gatekeeper already re-checks fixes) instead of the live URL. Map page paths so the report still shows the live URLs.
- A finding whose fingerprint matches a fix already kept on that branch is only a regression if it reappears in the branch audit.
- Never queue the same fingerprint twice in one run unless it was reported as a regression.
- Log one run.log line per cycle saying which source was audited ("audited live site" or "audited fix branch nightlight/... locally").
- Add tests for: no repeat fixes across two cycles, and a real regression (a kept fix reverted in the branch) being reported once.

Run npm run lint and npm run coverage and make sure both pass. Do not create git commits yourself. Do not add any AI attribution or co-author lines anywhere.

Second change: restarting a --loop run by --run-id (src/cli.js main loop).
Today only the first cycle uses the given run id; later cycles get new ids that share the run directory. If the process dies during cycle 3, or a second machine restarts the night with the same --run-id, the first call sees the first cycle as already complete and the loop exits at once.
- Persist the loop state in the run directory (runs/<run-id>/loop.json, atomic writes): the id of the cycle in progress, cycles completed, and kept-fix fingerprints.
- On start with --loop and an existing --run-id: if a cycle was in progress, resume that cycle from its last saved Omega step and log "resumed cycle N from step M"; if all cycles were complete, log "night shift resumed after restart" and start the next cycle, appending to the same run.log and the same morning report.
- The --hours limit counts from process start, so a restarted process gets a fresh window.
- Add tests for: kill during cycle 3 then restart resumes cycle 3; restart after a completed cycle starts cycle N+1 in the same run directory.
