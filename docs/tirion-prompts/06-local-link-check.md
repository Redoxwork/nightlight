One bug, found by an attack test. Do not edit anything under .github/.

Repro: run the crew in fix mode against demo-site with a Tirion stand-in that fixes image-alt, html-has-lang and document-title but never touches links. Finding "broken-internal-link on / (link to menu.html)" is recorded as "already fixed by an earlier fix" and Tirion is never called for it, although demo-site/index.html on the fix branch still links to menu.html, which does not exist.

Cause to confirm: when a page is re-audited from the fix branch served locally (the pre-check before calling Tirion, the Gatekeeper re-check, and the later-cycle branch audit), the broken link check does not run, or resolves links against the live origin instead of the local server, so broken internal links never show up locally.

Fix:
- The local audit must run the same link and image checks as the live audit, resolving internal links against the local server, and map results back to the live URLs for matching and reporting.
- A finding may only be called "already fixed" when the same check that produced it ran on the local copy and no longer reports it. If that check could not run, call Tirion as normal.
- Add a regression test using test/fixtures/broken-site served locally: a page that links to a missing page keeps its broken-internal-link finding in the local re-audit, and the pre-check does not mark it already fixed.

Run npm run lint and npm run coverage and make sure both pass. Do not create git commits yourself. Do not add any AI attribution or co-author lines anywhere.
