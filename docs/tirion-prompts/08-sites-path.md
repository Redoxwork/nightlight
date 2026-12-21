Last two SonarQube issues (jssecurity:S8707, path traversal) are in src/safe-path.js:77 (resolveRegularFile) and :85 (readRegularFile): the --sites file may be read from any path. Close them by removing that exception. Do not edit anything under .github/.

- The sites file must resolve inside the project root (the current working directory), using the same resolveWithin check as every other path; a path outside it fails with a clear message ("--sites must point to a file inside <root>") and exit code 1.
- Remove resolveRegularFile/readRegularFile or make them take a base directory and go through resolveWithin, so no function reads a path that was not checked against a base directory.
- Update tests that pass sites files from os.tmpdir() to create them inside a temporary folder under the project (for example .nightlight/test-tmp/) and clean up afterwards.
- Mention the rule in README.md.

Run npm run lint and npm run coverage and make sure both pass. Do not create git commits yourself. Do not add any AI attribution or co-author lines anywhere.
