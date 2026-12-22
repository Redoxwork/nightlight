We are about to run Nightlight on a real page we did not build: the three.js examples page. The live page is https://threejs.org/examples/ and a partial copy of it is in real-sites/threejs-examples. The site entry is in sites.threejs.json. The page has 626 findings, and about 620 of them are the same missing alt text coming from one HTML template inside a script. Read src/sites.js, src/scout.js, src/units.js, src/gatekeeper.js, src/crew.js, src/crew-state.js, src/fixer.js and src/reporter.js and their tests first. Do not edit anything under .github/, real-sites/, demo-site/, runs/ or sites.json.

1. Per-site page limit
- Add an optional integer `maxPages` (1 to 20) to a site entry. The crawler visits at most that many pages of the site, on the live scan and on the fix-branch scan. Without it the current limit stays. Reject any other value with a clear error.

2. Partial copies
- Add an optional boolean `partialCopy` (default false). It means the repo copy does not contain every file the live site has.
- When a partialCopy site is audited from the local copy (gatekeeper before and after, already-fixed re-check, fix-branch scan), do not report a broken internal link or broken image that points at the local server and has no file in the copy. Live audits still report real broken links and images.

3. Settle many findings with one re-check
- Today every queued finding on an already fixed page starts its own browser re-check. With 620 findings that is far too slow.
- When Gatekeeper keeps a fix, use the after-fix audit it already has to settle, in the same durable gatekeeper record, every other queued finding on the same page whose fingerprint is no longer present. Mark them fixed with the reason "already fixed by an earlier fix" and store the id of the fix that solved them. Do not start a fixer or gatekeeper unit for them, and do not call Tirion.
- A finding whose fingerprint is still present stays queued and is handled as today.
- After a crash and restart the settled findings must be rebuilt from the durable record, without a second audit.
- Add one run.log line such as "1 fix solved 619 findings on https://threejs.org/examples/".

4. Honest re-check
- Before a subdir fix can be kept, its fingerprint must be present in the audit of the unfixed local copy. If it is not there, reject the fix with the reason "issue not reproduced in the local copy".

5. Honest numbers
- Count code fixes (commits) and solved findings separately in the morning report (md and html), pull request title and pull request body, for example "3 code fixes, 621 findings solved". Never call 621 solved findings 621 fixes. For a site where both numbers are equal the pull request title stays as it is now.
- In the report and the pull request body, group findings solved by the same fix into one line with a count. Group needs-human findings with the same rule on the same page into one line with a count too.
- Keep the pull request body under 60000 characters.

6. Tests and docs
- Add tests for every point above, including a page with 600 findings from one template where one fix solves all of them with one Tirion call and one gatekeeper check, a restart after that fix, and a partialCopy site with missing files.
- Document `maxPages`, `partialCopy` and `sites.threejs.json` in the README section about sites.json. Say that three.js is a third-party project, that Nightlight is not connected to it, and that fixes are made on a copy. Do not write any result for three.js, because the run has not happened yet.

Run npm run lint and npm run coverage and make sure both pass. Do not create git commits yourself. Do not add any AI attribution or co-author lines anywhere.
