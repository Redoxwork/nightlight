The SonarQube Cloud quality gate on main is failing (reliability D, security C). Fix every open issue below without changing behaviour, keep all tests passing, and add tests where a fix adds validation. Do not edit anything under .github/.

Bugs (javascript:S2871, CRITICAL) - provide a compare function to sort:
- src/loop.js:26, src/loop.js:69, src/gatekeeper.js:15. Use (a, b) => a.localeCompare(b) for strings, numeric comparison for numbers.

Vulnerabilities (jssecurity:S8707, MAJOR) - path traversal from CLI arguments:
- src/run-lock.js:28, src/loop.js:47, src/run-log.js:13, src/run-log.js:41, src/sites.js:63, src/store.js:5, 7, 8, 14.
- Add one helper (for example src/safe-path.js) that: validates run ids against ^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$ and rejects anything else with a clear error; and resolves any file path built from CLI input or config, then verifies it stays inside the allowed base directory (path.resolve plus a prefix check on path.relative) before any read or write. Route every flagged call site through it. The --sites file is the one exception that may live anywhere, but resolve it once, check it is a regular file, and read it only through the helper.

Vulnerabilities (javascript:S4036, MINOR) - PATH used to find executables:
- src/git.js:14, 146, 169, 179. Resolve the git and gh executables once to absolute paths by checking fixed directories (/usr/bin, /usr/local/bin, /opt/homebrew/bin and the directory of process.execPath) with an optional GIT_BIN / GH_BIN override, and spawn them with those absolute paths.

Code smells (javascript:S8786, MAJOR) - regular expressions with super-linear backtracking:
- src/units.js:138, src/fixer.js:46, src/gatekeeper.js:66, src/git.js:142, src/local-site.js:62, src/sites.js:28, src/util.js:6.
- Rewrite each without nested or overlapping quantifiers (use string methods such as split, startsWith, trim or indexOf where a regex is not needed). Keep behaviour identical and cover each rewritten function with a test.

Run npm run lint and npm run coverage and make sure both pass. Do not create git commits yourself. Do not add any AI attribution or co-author lines anywhere.
