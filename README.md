# nightlight

Overnight Omega agent crew that audits live websites, fixes safe accessibility and broken-link issues, and writes a morning report.

## The crew and how work is handed off

Nightlight runs five agents in sequence for every configured site. Every handoff is saved in the run checkpoint, so a killed process resumes from the last completed step.

1. **Scout** (`src/scout.js`)
   - Reads `sites.json` (each site has `name`, `url` and `repo`).
   - Crawls the live site on the same origin, up to 20 pages.
   - Runs axe-core checks through Playwright (`@axe-core/playwright`, Chromium) and checks links and images for broken responses.
   - Writes findings with a score per page (`100` minus severity penalties) into the run checkpoint and hands them to Triage.

2. **Triage** (`src/triage.js`)
   - Ranks findings: queued safe fixes first, then `needs-human`; within each group by severity, rule, page and id.
   - Marks only these safe fixes as `queued`:
     - missing alt text (`image-alt`)
     - missing form labels (`label`)
     - missing `html lang` (`html-has-lang`)
     - missing document title (`document-title`)
     - low colour contrast set in CSS (`color-contrast`)
     - broken internal links (`broken-internal-link` with `isInternal: true`)
   - Everything else (unknown axe rules, broken external links, broken images) is marked `needs-human` and is never touched.
   - Adds a short model note when a model is available; otherwise uses a deterministic fallback.

3. **Fixer** (`src/fixer.js`, `src/tirion.js`, `src/git.js`)
   - Takes **one** queued finding at a time, numbered like `fix 7 of 12`.
   - Clones the target repo under `.nightlight/targets/<site>` and works on branch `nightlight/<site>-<YYYY-MM-DD>`.
   - Runs Tirion headless as the only component allowed to edit target code:
     ```sh
     tirion --cd <target> --mode build --access workspace \
       --prompt-permission-mode allow-and-record --prompt <fix brief>
     ```
   - If Tirion is missing, exits non-zero, times out, or exits 0 without changing files, the finding is recorded as `blocked` with the reason; it is never faked.
   - In `--dry-run` mode, Tirion, commits and pushes are skipped and queued findings are recorded as `skipped`.

4. **Gatekeeper** (`src/gatekeeper.js`)
   - Re-checks the affected page with the same axe/link audit.
   - Keeps the fix only when the target violation is gone and no new violations appeared. On a keep it commits the change in the target repo.
   - Otherwise it reverts the target worktree (`git reset --hard HEAD && git clean -fd`) and records the fix as `rejected` with the reason.
   - After a site's fixes are settled, the Fixer pushes the kept branch (unless `--dry-run`); push failures are recorded in the report as a warning.

5. **Reporter** (`src/reporter.js`)
   - Writes `runs/<run-id>/MORNING_REPORT.md` and a styled `MORNING_REPORT.html`.
   - Includes a grade per site before -> after (A >= 90, B >= 80, C >= 70, D >= 60, F below 60), every kept fix, every rejected or blocked fix with its reason, the needs-human list, dry-run skips, and run stats: duration, steps, model calls and estimated cost.
   - Stores a short run summary in Omega memory (`.nightlight/memory.json`) when possible.

## Durability, resume and logging

- After every logged step the full run state is checkpointed atomically (write temp file, `fsync`, rename) to:
  ```
  runs/<run-id>/checkpoint.json
  ```
- `.nightlight/active-run.json` points at the active run. Starting Nightlight with no `--run-id` automatically resumes an unfinished checkpoint (including a run paused by the model budget); a completed run clears the pointer and the next start begins a new run.
- `runs/<run-id>/run.log` is an append-only JSONL log. Every line contains:
  ```json
  {"step":7,"timestamp":"2026-12-21T01:23:45.678Z","agent":"fixer","description":"fix 7 of 12 applied by Tirion: image-alt on https://example.com/"}
  ```
  Agent tags are `scout`, `triage`, `fixer`, `gatekeeper`, `report`, plus `system` for resume and heartbeat entries. A heartbeat entry is appended every 5 minutes (configurable with `HEARTBEAT_INTERVAL_MS`).
- Findings that are mid-flight when the process is killed resume safely: a `queued` finding restarts Tirion from a clean worktree; an `awaiting-gate` finding goes straight to Gatekeeper.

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
      "repo": "https://github.com/your-org/your-site.git"
    }
  ]
}
```

### Environment variables

Every variable is documented in `.env.example`:

- `OMEGA_MODEL` - model string such as `gemini:gemini-3.5-flash` or `openrouter:google/gemini-3.5-flash` (defaults to Gemini when `GEMINI_API_KEY` is set, otherwise `echo` with no model calls).
- `GEMINI_API_KEY`, `OPENROUTER_API_KEY` - provider keys.
- `MAX_MODEL_CALLS` - per-run model-call budget. `0` disables model calls; when the limit is reached Nightlight pauses cleanly, checkpoints the pause location and logs it. Raise the value and rerun to continue.
- `HEARTBEAT_INTERVAL_MS` - heartbeat interval (default `300000`).
- `TIRION_BIN`, `TIRION_TIMEOUT_MS` - Tirion executable and per-fix timeout.
- `LOOP_DELAY_MS` - wait between cycles in `--loop` mode.
- `NIGHTLIGHT_SITES`, `NIGHTLIGHT_RUN_ID` - optional defaults overridden by CLI flags.

Agents never ask questions during a run; model prompts are explicitly one-shot and unattended.

## Running

```sh
# One full cycle
npm start

# Local test: scan/triage/report only, skip Tirion, commits and pushes
npm start -- --dry-run

# Repeat full cycles until the hours limit (default 8 hours with --loop)
npm start -- --loop --hours 8

# Resume or target a specific run
npm start -- --run-id 2026-12-21T01-00-00-000Z

# Use another sites file
npm start -- --sites sites.example.json
```

A completed run exits 0 and prints the report path. A budget pause exits cleanly (0) and prints the checkpoint path and the step where it paused.

## Pull-the-plug test

1. Start a live run (with Tirion available) or a dry run long enough to have several steps:
   ```sh
   npm start
   ```
2. In another terminal, watch the log and note the last saved step:
   ```sh
   tail -f runs/*/run.log
   # e.g. {"step":9,...,"agent":"fixer","description":"fix 3 of 12 applied by Tirion: ..."}
   ```
3. Kill the process hard mid-run:
   ```sh
   pkill -9 -f "node src/cli.js"
   ```
4. Confirm the checkpoint and active pointer still exist:
   ```sh
   cat .nightlight/active-run.json
   cat runs/*/checkpoint.json | head -30
   ```
5. Restart with the same command:
   ```sh
   npm start
   ```
6. Confirm:
   - `run.log` gains a `system` entry `resumed run <id> from saved step <n>`.
   - Already completed scout/triage/kept fixes are not repeated; work continues from the saved step (for example a finding left `awaiting-gate` goes straight to Gatekeeper).
   - The run finishes and writes `runs/<run-id>/MORNING_REPORT.html` and `.md`.

## Tests, coverage and lint

```sh
npm test          # node:test unit tests
npm run coverage  # c8 -> coverage/lcov.info plus text summary
npm run lint      # ESLint
```

Unit tests cover triage rules, the atomic checkpoint store, the JSONL log writer and heartbeats, report grading and rendering, model budget/usage handling, gatekeeper decisions, and runner pause/resume plus fix/reject flows using fake auditors and local git repositories.

`sonar-project.properties` points SonarQube at `src`, `test` and `coverage/lcov.info`.
