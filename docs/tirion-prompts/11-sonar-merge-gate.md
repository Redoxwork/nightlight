Goal: nothing the crew writes can merge until SonarQube passes it, and the crew itself reads the SonarQube result and acts on it. Read src/crew.js, src/units.js (runFixerFinalize, openSitePullRequest), src/git.js (openPullRequest), src/reporter.js and the tests for them first. Do not edit anything under .github/ (the workflows are already set up: sonar.yml can be started with `gh workflow run sonar.yml --ref <branch>`, it analyses that branch, and its `sonar` job fails when the quality gate fails).

1. Open crew pull requests as drafts. In src/git.js, `gh pr create` gets `--draft`. If a PR for the branch already exists, leave its draft state alone.

2. Add a SonarQube gate owned by Gatekeeper, as a new Omega step. In src/crew.js add a tool step `sonar` between `fixer`/`gatekeeper` and `report` (CREW_STEP_ORDER becomes scout, triage, fixer, gatekeeper, sonar, report). Its role text: "Gatekeeper's second check: start a SonarQube Cloud scan of the fix branch, wait for the quality gate, and only mark the pull request ready to merge when it passes." Run-log lines from this step use agent "gatekeeper". The step must be durable like the others, so a restart after a kill resumes it instead of starting a second scan when one is already recorded.

3. New module src/sonar-gate.js, used by that step for each site that pushed a branch and has a PR:
   - Start the scan: `gh workflow run sonar.yml --ref <branch>` (use the same fixed-directory gh lookup and env handling as src/git.js). Record the time it was started.
   - Find the run: `gh run list --workflow sonar.yml --branch <branch> --event workflow_dispatch --limit 5 --json databaseId,status,conclusion,createdAt,url`, newest run created after the recorded start time (allow 60 seconds of clock skew). Poll every 20 seconds (configurable, tests use 0) until it is completed, with a 20 minute timeout (configurable via SONAR_GATE_TIMEOUT_MINUTES).
   - Read the quality gate from SonarQube Cloud: GET https://sonarcloud.io/api/qualitygates/project_status?projectKey=<key>&branch=<branch> with Authorization: Bearer $SONAR_TOKEN when that env var is set. Read the project key from sonar-project.properties (sonar.projectKey) in the repo root, overridable by SONAR_PROJECT_KEY. Use global fetch, injectable for tests. Keep projectStatus.status and the failing conditions (metricKey, actualValue, errorThreshold).
   - Result per site: { status: "passed" | "failed" | "unknown", runUrl, dashboardUrl, conditions, reason }. dashboardUrl is https://sonarcloud.io/summary/new_code?id=<key>&branch=<branch>. "unknown" covers timeout, missing gh, missing GH_TOKEN or an API error, with the reason.
   - Act on it:
     - passed: `gh pr ready <number or branch>` and a PR comment "SonarQube quality gate passed on this branch: <dashboardUrl>. Ready to review and merge."
     - failed: keep the PR as a draft, add a comment listing the failing conditions with the dashboard link, and add the site to Needs human in the morning report as "SonarQube quality gate failed: <conditions>".
     - unknown: keep the draft, add a comment with the reason, and note it in the report.
   - Skip the whole step (log why, once) in dry-run mode, in audit-only mode, when no branch was pushed, when there is no PR, or when GH_TOKEN is not set. Never throw out of the step: errors become "unknown".
   - If a passed result is already recorded for the same branch head commit (git rev-parse of the pushed branch), do not scan again.

4. Report it. The morning report (Markdown and HTML) gets a "SonarQube gate" line per site: passed / failed / unknown / skipped, with the dashboard and Actions run links. The PR body mentions that the PR stays a draft until the SonarQube quality gate passes. The whole-night summary counts gates passed and failed.

5. Tests (fake gh and fake fetch, no network): passed marks the PR ready and comments; failed keeps the draft and lists conditions under Needs human; timeout gives unknown; a missing GH_TOKEN skips; a resumed run with a recorded pass for the same commit does not dispatch again; `gh pr create` is called with --draft; CREW_STEP_ORDER has six steps in the new order; the step logs under "gatekeeper".

Update the README section on how the crew works and how SonarQube is used: Fixer hands every code change to Tirion, Gatekeeper re-audits it, then sends the branch to SonarQube Cloud, and the PR stays a draft until the quality gate passes. main also has a rule that blocks merging until the `sonar` check passes. Keep the README's existing structure.

Run npm run lint and npm run coverage and make sure both pass, with coverage on the new module above 80%. Keep the SonarQube rules happy: no regular expressions that can backtrack badly, no unused variables, functions small enough. Do not create git commits yourself. Do not add any AI attribution or co-author lines anywhere.
