Nightlight already works (56 passing tests). This session makes Omega the real runtime for the crew, adds SonarQube CI, and fills the test gaps. Read the existing code in src/ and test/ first and keep everything that works.

Reference: the installed packages in node_modules/@future-agi/omega-core (read its README.md and the .d.ts files in dist/, especially framework.d.ts, workflow.d.ts and runs.d.ts) and github.com/future-agi/omega examples/cookbook/39-crash-safe-workflow, 41-nightly-scheduled-agent, 45 (triage desk with agent handoffs) and 52 (coding agent CLI as a worker).

1. Omega runtime for the crew
- Define the crew as an Omega workflow with defineWorkflow, one named step per agent: scout, triage, fixer, gatekeeper, report. Use toolStep for deterministic work (crawling, axe checks, git, Tirion calls) and agentStep only where a model adds value (triage notes, the morning report summary). Each step has a clear role description.
- Run it through Omega's durable run machinery: DurableRunController + DurableRunWorker with FileDurableRunStore at .nightlight/omega/runs.json, so a killed process resumes from the last completed step. Each queued fix is its own checkpointed unit, so a kill during "fix 7 of 12" resumes at fix 7.
- Keep the existing CheckpointStore only if Omega cannot hold the per-finding state; do not keep two competing sources of truth.
- Keep the JSONL run log (runs/<run-id>/run.log) and make every Omega step start, finish, retry and resume write one readable line with step number, ISO time, agent tag and a short description. Add a "resumed from step N" line when a run is picked up after a crash.
- Keep --loop, --hours, --dry-run and the MAX_MODEL_CALLS budget guard working.

2. Pull-the-plug test script
- Add scripts/pull-the-plug.sh: starts a --dry-run run against sites.example.json, kills it with SIGKILL after N seconds, restarts it, and prints the run.log lines that prove it resumed from the last saved step. Document it in the README.

3. SonarQube CI
- Add .github/workflows/sonar.yml: on push to main and on pull requests, run npm ci, npm run lint, npm run coverage, then SonarSource/sonarqube-scan-action (latest major) with SONAR_TOKEN from secrets and SONAR_HOST_URL https://sonarcloud.io. Use Node 22.

4. Tests and quality
- Raise coverage on src/scout.js (mock Playwright and fetch instead of launching a browser) and on the new Omega wiring. Target at least 85% line coverage overall and keep all tests passing.
- Keep SonarQube clean: no duplicated blocks, no unused code, no hard-coded secrets, cognitive complexity under 15 per function (split src/runner.js into smaller functions if needed).

5. README
- Add an "Architecture" section with a simple text diagram of the five Omega steps and how state moves between them, an "Omega features used" list, and a "How Tirion was used" section saying Tirion wrote this code through headless sessions whose prompts live in docs/tirion-prompts/ and whose logs live in docs/tirion-sessions/.

Run npm run lint and npm run coverage before you finish and make sure both pass. Do not create git commits yourself. Do not add any AI attribution or co-author lines anywhere.
