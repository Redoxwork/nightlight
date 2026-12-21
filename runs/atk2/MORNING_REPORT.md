# Nightlight Morning Report

Run `atk2` · Status: **complete** · Mode: **live**

Audited 2 site(s): 0 fix(es) kept, 0 rejected, 8 blocked, 5 regression(s) and 2 failed audit(s), and 0 item(s) need human review.

## Site grades

| Site | Pages | Before -> After | Notes |
| --- | --- | --- | --- |
| Crumb attack | 4 | D (68) -> D (68) |  |
| Dead site | 1 | N/A -> N/A | Scan error: page.goto: net::ERR_UNSAFE_PORT at http://127.0.0.1:9/ Call log: [2m - navigating to "http://127.0.0.1:9/", waiting until "networkidle"[22m |

## Failed audits

| Site | Page | Error |
| --- | --- | --- |
| Crumb attack | http://127.0.0.1:8766/menu.html | page returned HTTP 404 |
| Dead site | http://127.0.0.1:9/ | page.goto: net::ERR_UNSAFE_PORT at http://127.0.0.1:9/ Call log: [2m - navigating to "http://127.0.0.1:9/", waiting until "networkidle"[22m |

## Regressions

| Site | Page | Rule | Detail |
| --- | --- | --- | --- |
| Crumb attack | http://127.0.0.1:8766/ | image-alt | previously fixed on 2026-12-21T13:00:45.411Z and broken again |
| Crumb attack | http://127.0.0.1:8766/ | image-alt | previously fixed on 2026-12-21T13:00:47.581Z and broken again |
| Crumb attack | http://127.0.0.1:8766/about.html | image-alt | previously fixed on 2026-12-21T13:00:49.753Z and broken again |
| Crumb attack | http://127.0.0.1:8766/contact.html | document-title | previously fixed on 2026-12-21T13:00:58.190Z and broken again |
| Crumb attack | http://127.0.0.1:8766/about.html | html-has-lang | previously fixed on 2026-12-21T13:01:00.343Z and broken again |

## Fixes kept

_None._

## Fixes rejected

_None._

## Fixes blocked

| Site | Page | Rule | Why |
| --- | --- | --- | --- |
| Crumb attack | http://127.0.0.1:8766/ | image-alt | Tirion exited with code 3 |
| Crumb attack | http://127.0.0.1:8766/ | image-alt | Tirion exited with code 3 |
| Crumb attack | http://127.0.0.1:8766/about.html | image-alt | Tirion exited with code 3 |
| Crumb attack | http://127.0.0.1:8766/contact.html | label | Tirion exited with code 3 |
| Crumb attack | http://127.0.0.1:8766/ | broken-internal-link | Tirion exited with code 3 |
| Crumb attack | http://127.0.0.1:8766/ | color-contrast | Tirion exited with code 3 |
| Crumb attack | http://127.0.0.1:8766/contact.html | document-title | Tirion exited with code 3 |
| Crumb attack | http://127.0.0.1:8766/about.html | html-has-lang | Tirion exited with code 3 |

## Needs human

_None._

## Run stats

- Duration: 5s (4682 ms)
- Steps: 31
- Model calls: 0 (echo)
- Estimated cost: $0.0000

