Real test result: the SonarQube scan run on GitHub Actions failed at 08:34, but the sonar gate kept polling SonarQube Cloud for a matching analysis until its 20 minute timeout at 08:54. Read src/sonar-gate.js and its tests first. Do not edit anything under .github/.

- Once the sonar.yml Actions run is completed, stop waiting soon: if its conclusion is not success and no analysis for the branch head SHA appears within 2 more polls, return status "failed" with reason "SonarQube scan run failed: <run url>" (the sonar job fails when the quality gate fails, so a failed run means the PR must not be marked ready). If the conclusion is success, keep the current behaviour of reading the gate.
- Cancelled or skipped runs give "unknown" with the run URL.
- Tests: a failed run with no matching analysis ends after 2 polls as failed (not after the timeout); a failed run whose analysis does appear uses the gate status; a cancelled run gives unknown.

Run npm run lint and npm run coverage and make sure both pass. Do not create git commits yourself. Do not add any AI attribution or co-author lines anywhere.
