Create a new Node.js (22.18+) project called "nightlight" in this repository: an Omega agent team that audits live websites overnight, fixes safe accessibility and broken-link issues, and writes a morning report.

Install @future-agi/omega-core, @future-agi/omega-sdk and @future-agi/omega-memory from npm (never install anything from the @omega scope). Use github.com/future-agi/omega as the reference, especially examples/cookbook/39-crash-safe-workflow, examples/cookbook/41-nightly-scheduled-agent and examples/cookbook/52 (running a coding agent CLI as a worker).

The crew (each agent has one clear role):
1. Scout: reads sites.json (each site has a name, a live URL, and a target git repo URL). Crawls each site's pages (same origin, max 20 pages), runs axe-core accessibility checks via Playwright (@axe-core/playwright, chromium) and a broken link/image check. Saves findings with a score per page.
2. Triage: ranks findings. Marks safe fixes (missing alt text, missing form labels, missing html lang, missing document title, low colour contrast set in CSS, broken internal links) as "queued". Anything risky or unclear is marked "needs-human" and is never touched.
3. Fixer: takes ONE queued finding at a time, clones the target repo under .nightlight/targets/<site>, works on branch nightlight/<site>-<date>, and runs Tirion headless to make the change (tirion --cd <target> --mode build --access workspace --prompt-permission-mode allow-and-record --prompt <fix brief>). Tirion is the only component allowed to edit target code. If Tirion fails or times out, the finding is recorded "blocked", never faked.
4. Gatekeeper: keeps a fix only if a re-check of that page shows the rule fixed and no new violations. Otherwise it reverts the change and logs why.
5. Reporter: writes runs/<run-id>/MORNING_REPORT.md and a styled, readable MORNING_REPORT.html: a grade per site (before -> after), every fix kept, every fix rejected and why, the needs-human list, and run stats (duration, steps, model calls, estimated cost).

Durability: checkpoint after every single step to disk (Omega FileDurableRunStore or an equivalent JSON store with atomic writes) so a killed process resumes from its last saved step, for example "fix 7 of 12". Write an append-only, timestamped JSONL log of every step to runs/<run-id>/run.log with step number, ISO time, agent tag (scout, triage, fixer, gatekeeper, report) and a one-line description. Add a heartbeat entry every 5 minutes.

Unattended mode: agents must never ask questions during a run. Add a --loop flag that repeats the full cycle until an --hours limit, and a budget guard (MAX_MODEL_CALLS env var) that stops cleanly and logs where it paused. Add a --dry-run flag that skips Tirion and pushes, for local testing.

Models: read OMEGA_MODEL from env (vendor:model strings, for example gemini:gemini-3.5-flash). Support GEMINI_API_KEY and OPENROUTER_API_KEY.

Also add:
- README.md: what each agent does, how they hand work to each other, setup, how to run, and how to run the pull-the-plug test (kill mid-run, restart, confirm it resumes from the last saved step).
- .env.example listing every env var with a comment.
- sites.example.json with one example site.
- Unit tests for the core logic (triage rules, checkpoint store, log writer, report grading) using node:test, with lcov coverage output to coverage/lcov.info (use c8).
- npm scripts: start, test, coverage, lint.
- sonar-project.properties with sonar.projectKey=Redoxwork_nightlight, sonar.organization=redoxwork, sonar.sources=src, sonar.tests=test, sonar.javascript.lcov.reportPaths=coverage/lcov.info.
- .gitignore entries for .env, .nightlight/, node_modules/, coverage/.

Plan first, then build. Keep code small, readable and well named. Keep the SonarQube checks passing: no duplicated blocks, no unused code, no hard-coded secrets. Run the tests before you finish and make sure they pass. Do not create git commits yourself; the workflow commits your work. Do not add any AI attribution or co-author lines anywhere.
