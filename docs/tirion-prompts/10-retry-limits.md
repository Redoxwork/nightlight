Loop found in a multi-cycle test (5 cycles, fake Tirion that cannot fix label, color-contrast or broken links): every cycle sends the same three findings back to Tirion, so the night report shows "12 rejected, 3 blocked" for 3 real problems and Tirion is paid every cycle for fixes that already failed. Failed audits are also counted once per cycle (5 for one dead site). Read src/units.js, src/loop.js and src/night-summary or reporter code first. Do not edit anything under .github/.

- Track attempts per finding fingerprint for the whole run (keep it in the run-level state so it survives restarts and the handoff between machines).
- After 2 rejected or blocked attempts for the same fingerprint, stop sending it to Tirion for the rest of the run, record it once as "gave up after 2 attempts: <last reason>" and list it under Needs human in the morning report. Only retry it if the page content for that finding changes (compare a hash of the affected element's HTML).
- Count each problem once in the report: rejected, blocked and failed-audit totals are unique per fingerprint (or per site and page for failed audits), with the number of attempts shown next to it. The timeline line for a cycle only mentions what was new in that cycle.
- Tests: three cycles with an unfixable finding call Tirion exactly twice for it and report it once under Needs human; a dead page across three cycles is one failed audit.

Run npm run lint and npm run coverage and make sure both pass. Do not create git commits yourself. Do not add any AI attribution or co-author lines anywhere.
