# Nightlight

**You sleep. It ships.**

Nightlight is a small crew of Omega agents that works the night shift on your websites. It audits live pages for accessibility problems and broken links, hands each safe fix to Tirion, re-checks every change before keeping it, and leaves you one pull request and a morning report you can trust.

It never fakes a fix: a change only stays if the re-check proves the problem is gone and nothing new broke. Anything risky, or anything it fails at twice, goes on a "needs human" list instead.

## At a glance

| | |
|---|---|
| **The chore** | Finding and fixing accessibility issues and dead links on live sites, every night |
| **The crew** | Scout, Triage, Fixer, Gatekeeper (who also owns the SonarQube gate), Reporter, run as an Omega durable workflow |
| **Who writes the fixes** | Tirion, called headless by the Fixer. It is the only part allowed to edit site code |
| **Who built Nightlight** | Tirion, across 14 headless build sessions ([prompts](docs/tirion-prompts/), [session logs](docs/tirion-sessions/)) |
| **Quality gate** | SonarQube Cloud, passing on `main` (0 bugs, 0 vulnerabilities, 0 code smells); fix PRs stay drafts until their gate passes |
| **Unattended run** | 6.5 hours on GitHub Actions across two machines, with the second resuming the first one's saved state ([run logs](runs/)) |
| **Result on a real site** | Copy of the [three.js examples page](https://threejs.org/examples/): F (0) to D (65), all 620 fixable findings cleared by 3 code fixes, 6 left for a human ([PR #7](https://github.com/Redoxwork/nightlight/pull/7), [report](runs/night-20261222-1956/MORNING_REPORT.md)) |
| **Result on the demo site** | Grade D (68) to A (100), 8 verified fixes in one pull request |
| **Tests** | 156 passing, about 95% line coverage |

## Real-site test: three.js

We pointed Nightlight at a page we did not build. The live three.js examples page had 619 images with no `alt` attribute and a search box with no label.

- **It got the fix wrong three times.** Those tries made some images repeat the link title next to them. Gatekeeper found the new problem on the re-check and rejected all three.
- **The fourth try worked.** One changed line in the page template cleared every example picture. Two more small fixes handled the last icon and the search box.
- **0 to 65 in under two minutes**, from the first scan to the last kept fix. The report says 617 findings solved because it counts the three rejected tries separately. The later fix cleared those too.
- **Six findings were left for a human**, because they are not on the safe-fix list.

The fixes are on a credited copy in [`real-sites/threejs-examples`](real-sites/threejs-examples/ABOUT.md). The live site was not changed, and Nightlight is not connected to the three.js project.

## How Tirion and Omega work together

```
           Omega durable workflow (every step checkpointed, resumable)
 ┌────────┐   ┌────────┐   ┌───────────────┐   ┌────────────┐   ┌──────────────┐   ┌──────────┐
 │ Scout  │ → │ Triage │ → │ Fixer         │ → │ Gatekeeper │ → │ Sonar gate   │ → │ Reporter │
 │ audits │   │ safe?  │   │ tirion --mode │   │ re-audit,  │   │ quality gate │   │ morning  │
 │ pages  │   │        │   │ build (headless)  │ keep/revert│   │ draft->ready │   │ report   │
 └────────┘   └────────┘   └───────────────┘   └────────────┘   └──────────────┘   └──────────┘
```

- **Omega** owns the crew: one workflow step per agent, a durable run store so a killed process resumes from its last saved step, a run lock so two processes never fight over one run, and an append-only `run.log`.
- **Tirion** does two jobs: it built this whole project through headless sessions in GitHub Actions, and at night it is the Fixer's worker, making one small fix at a time on a branch.
- **SonarQube Cloud** gates both Nightlight itself and every fix branch the crew pushes. The scan of a fix branch covers Nightlight's code and the website files being fixed (`demo-site`, `real-sites`). Every Tirion build triggers a scan, the quality gate on `main` is green, and `main` has a rule that blocks merging until the `sonar` check passes. Nightlight opens fix pull requests as drafts and only Gatekeeper's Sonar gate marks them ready after the quality gate passes.

## Watch it work

- Demo video (2:43): https://youtu.be/Pdci-93-hG0
- Start a night: **Actions → Night Shift → Run workflow** (two 3¼-hour shifts, about 6.5 hours)
- Pull-the-plug test locally: `./scripts/pull-the-plug.sh` (kills the crew mid-fix, restarts it, prints the lines that prove it resumed)
- Read the night: `runs/<run-id>/run.log` and `runs/<run-id>/MORNING_REPORT.md`

## The crew and how work is handed off

Nightlight defines five agents as one Omega workflow (`src/crew.js`, `defineWorkflow`). Each agent is a named workflow step, Gatekeeper owns both the re-audit step and the SonarQube gate step, and each unit of work is persisted by Omega durable runs, so a killed process resumes from the last completed step or queued fix.

1. **Scout** (`src/scout.js`, `toolStep`)
   - Reads `sites.json` (each site has `name`, `url`, optional `mode` `fix`/`audit-only`, optional `repo` for fix mode, and optional `subdir`).
   - Crawls the live site on the same origin, up to 20 pages.
   - Opens every page from an explicit `browser.newContext()` and closes the context and page when done.
   - Runs axe-core checks through Playwright (`@axe-core/playwright`, Chromium) and checks links and images for broken responses.
   - Writes findings with a score per page (`100` minus severity penalties) and hands them to Triage. Failed pages are recorded as failed audits (never a clean perfect page).

2. **Triage** (`src/triage.js`, `agentStep` for the short note)
   - Ranks findings: queued safe fixes first, then `needs-human`; within each group by severity, rule, page and id.
   - Marks only these safe fixes as `queued`:
     - missing alt text (`image-alt`)
     - missing form labels (`label`)
     - missing `html lang` (`html-has-lang`)
     - missing document title (`document-title`)
     - low colour contrast set in CSS (`color-contrast`)
     - broken internal links (`broken-internal-link` with `isInternal: true`)
   - Everything else (unknown axe rules, broken external links, broken images) is marked `needs-human` and is never touched.
   - Sites with `"mode": "audit-only"` are never fixed: their findings are reported as needs-human.
   - Adds a short model note when a model is available; otherwise uses a deterministic fallback.

3. **Fixer** (`src/fixer.js`, `src/tirion.js`, `src/git.js`, `toolStep`)
   - Takes **one** queued finding at a time, numbered like `fix 7 of 12`. Every queued fix is its own Omega durable run unit.
   - Clones the target repo under `.nightlight/targets/<site>` and works on branch `nightlight/<site>-<YYYY-MM-DD>`.
   - Runs Tirion headless as the only component allowed to edit target code:
     ```sh
     tirion --cd <target> --mode build --access workspace \
       --prompt-permission-mode allow-and-record --prompt <fix brief>
     ```
   - If Tirion is missing, exits non-zero, times out, or exits 0 without changing files, the finding is recorded as `blocked` with the reason; it is never faked.
   - When a site has a `subdir`, the fix brief tells Tirion to stay inside it and changes outside that directory are reverted as blocked.
   - In `--dry-run` mode, Tirion, commits and pushes are skipped and queued findings are recorded as `skipped`.
   - After a site's fixes are settled, the Fixer pushes the kept branch (unless `--dry-run`); push failures are recorded in the report as a warning.
   - When `GH_TOKEN` is set and the `gh` CLI exists, fix mode then opens one draft pull request per site (`gh pr create --draft`) titled `Nightlight: <n> accessibility fixes for <site>` with the kept fixes listed in the body. The body says the PR stays a draft until the SonarQube quality gate passes, and an existing PR keeps its draft state. Without `GH_TOKEN` it only pushes the branch.

4. **Gatekeeper** (`src/gatekeeper.js`, `toolStep`)
   - Re-checks the affected page with the same axe/link audit after each fixed finding.
   - For sites with a `subdir`, it serves that subdir from the target checkout on a local `node:http` server and audits the same page path there, comparing against the same local audit of the unfixed files at `HEAD`.
   - Keeps the fix only when the target violation is gone and no new violations appeared. On a keep it commits the change in the target repo.
   - Otherwise it reverts the target worktree (`git reset --hard HEAD && git clean -fd`) and records the fix as `rejected` with the reason.

5. **SonarQube gate** (owned by Gatekeeper, `src/sonar-gate.js`, `toolStep`)
   - For each site that pushed a branch and has a pull request, starts a SonarQube Cloud scan of the fix branch (`gh workflow run sonar.yml --ref <branch>`), waits for the workflow run and reads the quality gate from SonarQube Cloud. Fix branches are scanned into the `redoxwork_redoxwork-nightlight-gate` project (selected by `SONAR_GATE_PROJECT_KEY`) because the free SonarQube Cloud plan only allows quality gates on main branches.
   - Passed: marks the PR ready (`gh pr ready`) and comments the dashboard link. Failed: keeps the draft, comments the failing conditions, and lists the site under Needs human as `SonarQube quality gate failed: <conditions>`. Unknown (timeout, missing `gh`, missing `GH_TOKEN`, API error): keeps the draft, comments the reason, and notes it in the report.
   - The step skips with a logged reason in dry-run mode, for audit-only sites, when no branch was pushed, when there is no PR, or when `GH_TOKEN` is not set. If a passed result is already recorded for the same branch head commit, it does not scan again, and a restart after a kill resumes the recorded scan instead of starting a second one.
   - The morning report has a SonarQube gate line per site with the dashboard and Actions run links, and the whole-night summary counts gates passed and failed.

6. **Reporter** (`src/reporter.js`, `agentStep` for the executive summary)
   - Writes `runs/<run-id>/MORNING_REPORT.md` and a styled `MORNING_REPORT.html`.
   - Includes a grade per site before -> after (A >= 90, B >= 80, C >= 70, D >= 60, F below 60), failed audits, regressions (a fix kept earlier that breaks again), every kept fix, every rejected or blocked fix with its reason, the needs-human list, dry-run skips, and run stats: duration, steps, model calls and estimated cost.
   - Stores a short run summary in Omega memory (`.nightlight/memory.json`) when possible.

## Architecture

```text
sites.json
    |
    v
+----------------+    findings / scores    +----------------+    ranked findings    +----------------+
| scout          | ----------------------> | triage         | ---------------------> | fixer          |
| toolStep       |                         | agentStep      |                        | toolStep       |
| crawl + axe    |                         | rules + note   |                        | one queued fix |
+----------------+                         +----------------+                        +----------------+
                                                                                          |  ^
                                                                     awaiting-gate        |  | next queued
                                                                                          v  | finding
                                                                                +----------------+
                                                                                | gatekeeper     |
                                                                                | toolStep       |
                                                                                | keep or revert |
                                                                                +----------------+
                                                                                          |
                                                                                          v  all fixes settled
                                                                                +----------------+
                                                                                | sonar          |
                                                                                | toolStep       |
                                                                                | quality gate   |
                                                                                +----------------+
                                                                                          |
                                                                                          v
+----------------+    report data           +----------------+    summaries / grades   |
| report         | <---------------------- | state replay   | <------------------------+
| agentStep      |                         | (Omega records)|
| MD + HTML      |                         +----------------+
+----------------+
```

Every arrow carries state stored in Omega durable run records at `.nightlight/omega/runs.json`. A recorded `scout`, `triage`, `fixer`, `gatekeeper`, `sonar` or `report` unit is never run twice; the state for the next unit is rebuilt by replaying the succeeded records in order. Each queued fix has its own `fixer` and `gatekeeper` record, so a kill during `fix 7 of 12` resumes at fix 7.

## Omega features used

- `defineWorkflow`, `toolStep`, `agentStep` and `tool` from `@future-agi/omega-core` define the six-step Nightlight crew (five agents, with Gatekeeper owning the `sonar` step). Crawling, git, Tirion calls, gate checks, the SonarQube gate and reporting are deterministic `toolStep`s; only triage notes and the morning report summary use `agentStep` where a model adds value.
- `DurableRunController` and `DurableRunWorker` execute every workflow step and every queued fix as a durable run unit, recording start, finish, retry and resume events.
- `FileDurableRunStore` at `.nightlight/omega/runs.json` is the single durable source of truth for step and per-finding state. The old separate `CheckpointStore` was removed.
- A trace sink on the controller writes readable `start`, `finish`, `retry`, `failed` and `resume` lines to `runs/<run-id>/run.log`.
- `@future-agi/omega-sdk` `runAgent` with an Omega model provider (`@future-agi/omega-core`) is used for model calls, with the `MAX_MODEL_CALLS` budget guard.
- `FileMemoryStore` from `@future-agi/omega-memory` stores a short summary of each run.

## Durability, resume and logging

- Each workflow step and each queued fix is a durable run record in:
  ```
  .nightlight/omega/runs.json
  ```
  Omega's `FileDurableRunStore` writes records atomically and keeps every checkpoint. A crashed process leaves the in-flight record `running`; the next process recovers it as stale and re-runs only that unit.
- `.nightlight/active-run.json` points at the active run. Starting Nightlight with no `--run-id` automatically resumes an unfinished run (including a run paused by the model budget); a completed run clears the pointer and the next start begins a new run.
- `runs/<run-id>/run.log` is an append-only JSONL log. Every line contains:
  ```json
  {"step":7,"timestamp":"2026-12-21T01:23:45.678Z","agent":"fixer","description":"fix 7 of 12 applied by Tirion: image-alt on https://example.com/"}
  ```
  Omega step start, finish, retry and resume events each write one line. Agent tags are `scout`, `triage`, `fixer`, `gatekeeper`, `report` (the `sonar` step logs under `gatekeeper`), plus `system` for resume and heartbeat entries. A heartbeat entry is appended every 5 minutes (configurable with `HEARTBEAT_INTERVAL_MS`).
- When a run is picked up again, `run.log` gains a line such as:
  ```json
  {"step":12,"timestamp":"2026-12-21T01:40:00.000Z","agent":"system","description":"resumed from step 11 (run 2026-12-21T01-00-00-000Z)"}
  ```
- Findings that are mid-flight when the process is killed resume safely: the interrupted fix is re-run from a clean worktree, and completed fixes already have succeeded durable run records.

## Setup

Requirements: Node.js 22.18 or newer, npm, git, and the Tirion CLI on `PATH` for live fixes.

```sh
npm install
npx playwright install chromium
cp .env.example .env
cp sites.example.json sites.json
# edit .env and sites.json
```

`sites.json` shape:

```json
{
  "sites": [
    {
      "name": "Example Site",
      "url": "https://example.com",
      "repo": "https://github.com/your-org/your-site.git",
      "subdir": "site",
      "mode": "fix",
      "maxPages": 5,
      "partialCopy": false
    },
    {
      "name": "Portfolio",
      "url": "https://example.org/",
      "mode": "audit-only"
    }
  ]
}
```

The committed `sites.json` contains two sites: `Crumb & Co demo` (fix mode, `subdir: "demo-site"`) and `Redox portfolio` (audit-only, no repo).

Site entry options:

- `name` (required) and `url` (required) identify the site.
- `mode` is `fix` (default) or `audit-only`.
- `repo` is required in `fix` mode and is the git repository Nightlight clones and works on.
- `subdir` restricts changes and local re-checks to one directory inside the repo.
- `maxPages` is an optional integer from `1` to `20`. It limits how many pages of that site the crawler visits on both the live scan and the fix-branch scan. Without it the normal limit applies. Any other value is rejected with a clear configuration error.
- `partialCopy` is an optional boolean (default `false`). Set it to `true` when the repository copy does not contain every file the live site has. When Nightlight audits that local copy (gatekeeper before and after, already-fixed re-check, and fix-branch scan), it does not report broken internal links or broken images that point at the local server and have no file in the copy. Live audits still report real broken links and images.

`sites.threejs.json` is an example site file for the three.js examples page (`https://threejs.org/examples/`). It sets `maxPages: 1` and `partialCopy: true` and uses the partial repo copy under `real-sites/threejs-examples`. three.js is a third-party project. Nightlight is not connected to or affiliated with it, and any fixes Nightlight makes are made on a copy in a separate branch, never on the live site.

The repository also includes `demo-site/`, a hand-written static bakery site with planted fixable issues documented in `demo-site/KNOWN_ISSUES.md`.

### Environment variables

Every variable is documented in `.env.example`:

- `OMEGA_MODEL` - model string such as `gemini:gemini-3.5-flash` or `openrouter:google/gemini-3.5-flash` (defaults to Gemini when `GEMINI_API_KEY` is set, otherwise `echo` with no model calls).
- `GEMINI_API_KEY`, `OPENROUTER_API_KEY` - provider keys.
- `MAX_MODEL_CALLS` - per-run model-call budget. `0` disables model calls; when the limit is reached Nightlight pauses cleanly, records the paused durable unit and logs it. Raise the value and rerun to continue.
- `MAX_TIRION_CALLS` - per-run Tirion fix-call budget (default `20`). `0` means Tirion is never called; when the limit is reached remaining queued findings are recorded `deferred: Tirion budget reached`, shown in the morning report, and can continue in a later run.
- `HEARTBEAT_INTERVAL_MS` - heartbeat interval (default `300000`).
- `TIRION_BIN`, `TIRION_TIMEOUT_MS` - Tirion executable and per-fix timeout.
- `NIGHTLIGHT_CYCLE_MINUTES` - minutes to sleep between cycles in `--loop` mode (default `20`).
- `LOOP_DELAY_MS` - legacy wait between cycles in milliseconds when `NIGHTLIGHT_CYCLE_MINUTES` is unset.
- `GH_TOKEN` - optional token; with the `gh` CLI, fix mode opens a draft pull request per site and the Sonar gate comments on and marks it ready.
- `SONAR_TOKEN` - optional SonarQube Cloud token for reading the quality gate.
- `SONAR_PROJECT_KEY` - optional project key override; otherwise read from `sonar.projectKey` in `sonar-project.properties`.
- `SONAR_GATE_TIMEOUT_MINUTES` - minutes to wait for a fix-branch scan and quality gate (default `20`).
- `SONAR_GATE_POLL_MS` - workflow-run poll interval in milliseconds (default `20000`; tests use `0`).
- `NIGHTLIGHT_SITES`, `NIGHTLIGHT_RUN_ID` - optional defaults overridden by CLI flags.

Agents never ask questions during a run; model prompts are explicitly one-shot and unattended.

## Running

```sh
# One full cycle
npm start

# Local test: scan/triage/report only, skip Tirion, commits and pushes
npm start -- --dry-run

# Repeat full cycles until the hours limit (default 8 hours with --loop)
# Each cycle re-audits for regressions, heartbeats every 5 minutes while sleeping,
# and appends to the same runs/<run-id>/run.log.
npm start -- --loop --hours 8

# Resume or target a specific run
npm start -- --run-id 2026-12-21T01-00-00-000Z

# Use another sites file
npm start -- --sites sites.example.json
```

The `--sites` file (and `NIGHTLIGHT_SITES`) must resolve to a regular file inside the project root (the current working directory). Paths outside that root are rejected with `--sites must point to a file inside <root>` and exit code `1`.

A completed run exits 0 and prints the report path. A budget pause exits cleanly (0) and prints the durable state location and the step where it paused. Raise `MAX_MODEL_CALLS` (or rerun without that limit) to resume from the paused durable unit.

### Exit codes

- `0` - run complete, already complete, or paused cleanly on the model budget.
- `1` - fatal error (including a missing or unreadable sites file).
- `75` - another Nightlight process already holds a fresh lock for the same `--run-id`.
- `130` - stopped by `SIGINT`.
- `143` - stopped by `SIGTERM`.

Each run holds `runs/<run-id>/lock.json` with the process pid, hostname and a heartbeat refreshed every 30 seconds. A lock older than 2 minutes (or owned by a dead local process) is taken over, and each step is retried at most 3 times before its finding is recorded `blocked: too many attempts`.

## Pull-the-plug test

`scripts/pull-the-plug.sh` automates the crash test: it starts a `--dry-run` run against `sites.example.json`, kills it with `SIGKILL` after N seconds, restarts the same run, and prints the `run.log` lines that prove it resumed from the last saved Omega step.

```sh
chmod +x scripts/pull-the-plug.sh
./scripts/pull-the-plug.sh 2
# or: NIGHTLIGHT_PLUG_SECONDS=3 ./scripts/pull-the-plug.sh
```

The script prints the `run.log` lines matching `resumed from step` and `resume ... after crash`, followed by the log entries from the resume onward. You can also do the same steps by hand:

1. Start a live run (with Tirion available) or a dry run long enough to have several steps:
   ```sh
   npm start
   ```
2. In another terminal, watch the log and note the last saved step:
   ```sh
   tail -f runs/*/run.log
   # e.g. {"step":9,...,"agent":"fixer","description":"finish fix 3 of 12 applied by Tirion: ..."}
   ```
3. Kill the process hard mid-run:
   ```sh
   pkill -9 -f "node src/cli.js"
   ```
4. Confirm the active pointer and durable store still exist:
   ```sh
   cat .nightlight/active-run.json
   cat .nightlight/omega/runs.json | head -30
   ```
5. Restart with the same command:
   ```sh
   npm start
   ```
6. Confirm:
   - `run.log` gains a `system` entry `resumed from step <n>` and a `resume ... after crash` line for the stale unit.
   - Already completed scout/triage/kept fixes are not repeated; the in-flight fix resumes from its own durable record, and an `awaiting-gate` finding goes straight to Gatekeeper.
   - The run finishes and writes `runs/<run-id>/MORNING_REPORT.html` and `.md`.

## Tests, coverage and lint

```sh
npm test          # node:test unit tests
npm run coverage  # c8 -> coverage/lcov.info plus text summary
npm run lint      # ESLint
```

Unit tests cover triage rules, atomic file helpers, the JSONL log writer and heartbeats, report grading and rendering, model budget/usage handling, gatekeeper decisions, local subdir re-checks, draft pull request creation, the SonarQube gate (passed, failed, timeout, missing token, missing `gh`, recorded passes and reporting), regression watch, the Omega workflow definition and trace logging, crash/resume recovery of an in-flight fix, runner pause/resume plus fix/reject flows using fake auditors and local git repositories, and scout crawling with mocked Playwright/fetch dependencies.

`test/scout.integration.test.js` serves `test/fixtures/broken-site/` on a local port and runs the real Scout with real Chromium to prove it finds `image-alt`, `label`, `html-has-lang`, `document-title` and a broken internal link. When Chromium is not installed that test is skipped cleanly with a reason.

`sonar-project.properties` points SonarQube at `src`, `test` and `coverage/lcov.info`.

## AI tools used besides Tirion

Tirion wrote the application code, tests, demo site and most of this README. Other AI tools were used around it:

- **Claude** (Anthropic): planning the project, writing the Tirion prompts in `docs/tirion-prompts/`, writing the GitHub Actions workflows, running attack tests and reviewing each build, and producing the demo video (renderer, edit and sound).
- **ChatGPT** (OpenAI): polishing the demo video voiceover script.
- **DeepSeek** (`deepseek/deepseek-v4.1-flash`, via OpenRouter): the model behind Tirion's sessions and the crew's Omega model calls. Google Gemini was tried first and hit its free daily limit.
- **Kokoro** (open-source text-to-speech): the demo video voiceover.

## How Tirion was used

Tirion wrote this code through headless sessions whose prompts live in `docs/tirion-prompts/` and whose logs live in `docs/tirion-sessions/`.

The builds ran on GitHub Actions through `.github/workflows/tirion-build.yml`: it installs Tirion, stores the model key with `tirion auth set`, runs `tirion --mode build --prompt @<prompt file>` headless, saves the session log, and commits the result. Each prompt after the first came from testing the previous build: real dry runs, attack tests (SIGKILL mid-fix, a hung Tirion, two processes on one run, a damaged checkpoint file) and SonarQube findings. The GitHub Actions workflows and this overview section were written by hand; the application code, tests, demo site and the rest of this README were written by Tirion.
