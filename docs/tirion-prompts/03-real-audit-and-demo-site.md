Nightlight's unit tests pass, but a real dry run fails in the Scout: @axe-core/playwright throws "Please use browser.newContext()" because pages are opened without an explicit browser context. Every real audit currently records "scan failed" and finds nothing. Fix that and prove the crew works against a real page. Read the existing code first and keep everything that works. Do not edit anything under .github/.

1. Fix the Scout
- Open every audited page from an explicit context (browser.newContext() then context.newPage()) and close contexts when done.
- A scan failure must show up in the morning report as a failed audit for that page, never as a clean page with a perfect score.

2. Real integration test
- Add test/scout.integration.test.js that serves test/fixtures/broken-site/ from a local node:http server on a random port and runs the real Scout with real Chromium. It must find at least: image-alt, label, html-has-lang, document-title and one broken internal link.
- Skip the test cleanly (t.skip with a reason) when Chromium is not installed, so unit-only environments still pass.

3. Demo site the crew can fix
- Add demo-site/ (index.html, about.html, contact.html, styles.css): a small, believable static site for a fictional local bakery called "Crumb & Co". Plant fixable problems across the pages: images without alt, a form input without a label, a page missing html lang, a page missing a title, one low-contrast text colour set in styles.css, and one broken internal link. Keep it hand-written and plain, not a template.
- Add demo-site/KNOWN_ISSUES.md listing every planted issue so the report can be checked against it.

4. Sites config
- Add sites.json (committed) with two sites:
  - "Crumb & Co demo": url https://redoxwork.github.io/nightlight/demo-site/, repo https://github.com/Redoxwork/nightlight.git, subdir "demo-site", mode "fix".
  - "Redox portfolio": url https://redoxwork.github.io/, mode "audit-only" (no repo; findings go to the report and are never fixed).
- Support the optional "subdir" (fixes stay inside it) and "mode" fields in the config loader, with tests.
- Fixes live on a branch, not on the live site, so for sites with a "subdir" the Gatekeeper re-checks the fixed page by serving that subdir from the target checkout on a local node:http server and auditing the same page path there. Compare against the same local audit of the unfixed files.
- In fix mode the Fixer pushes its branch to origin and, when GH_TOKEN is set and the gh CLI exists, opens one pull request per site titled "Nightlight: <n> accessibility fixes for <site>" with the kept fixes listed in the body. Without GH_TOKEN it only pushes the branch.

5. Long unattended runs
- With --loop and --hours, sleep a configurable NIGHTLIGHT_CYCLE_MINUTES (default 20) between cycles, writing a heartbeat line every 5 minutes, and re-audit each cycle so regressions are noticed ("regression watch": a fix kept earlier that breaks again is reported).
- Every cycle appends to the same run.log so one log shows the whole night.

Run npm run lint and npm run coverage (with Chromium installed: npx playwright install --with-deps chromium) and make sure everything passes. Do not create git commits yourself. Do not add any AI attribution or co-author lines anywhere.
