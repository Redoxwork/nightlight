Real test result: the crew's SonarQube gate got "Organization is not allowed to access data from non main branches" (HTTP 403). The free SonarQube Cloud plan only gives quality gates for main branches. The workflow is already changed (do not edit anything under .github/): when sonar.yml is started on a fix branch, it now analyses that branch into a separate SonarQube Cloud project, Redoxwork_nightlight_gate, as that project's main branch, with sonar.projectVersion set to the commit SHA. The Night Shift sets SONAR_GATE_PROJECT_KEY=Redoxwork_nightlight_gate.

Change src/sonar-gate.js (read it and its tests first):
- When SONAR_GATE_PROJECT_KEY is set, read the quality gate from that project with no branch parameter: https://sonarcloud.io/api/qualitygates/project_status?projectKey=<gate key>. To be sure the result belongs to this scan, first read https://sonarcloud.io/api/project_analyses/search?project=<gate key>&ps=1 and only accept the gate when the newest analysis has projectVersion equal to the pushed branch head SHA; if it does not match yet, poll again (same poll interval and timeout as the Actions run).
- The dashboard link becomes https://sonarcloud.io/summary/overall?id=<gate key> in that case.
- Without SONAR_GATE_PROJECT_KEY keep the current branch behaviour.
- URL-encode every query parameter value with encodeURIComponent.
- Treat a projectStatus of NONE (no gate computed) as "unknown" with reason "no quality gate computed", not as failed.
- Tests: gate project mode with matching SHA passes; mismatched SHA keeps polling then times out to unknown; NONE gives unknown; parameters are encoded.

Update the README SonarQube section in one or two sentences: fix branches are scanned into the Redoxwork_nightlight_gate project because the free plan only allows quality gates on main.

Run npm run lint and npm run coverage and make sure both pass. Do not create git commits yourself. Do not add any AI attribution or co-author lines anywhere.
