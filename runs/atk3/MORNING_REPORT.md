# Nightlight Morning Report

Run `atk3` · Status: **complete** · Mode: **live**

Audited 2 site(s): 4 fix(es) kept, 3 rejected, 1 blocked, 5 regression(s) and 2 failed audit(s), and 0 item(s) need human review.

## Site grades

| Site | Pages | Before -> After | Notes |
| --- | --- | --- | --- |
| Crumb attack | 4 | D (68) -> A (90) | PR warning: none of the git remotes configured for this repository point to a known GitHub host. To tell gh about a new GitHub host, please use `gh auth login` |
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

| Site | Page | Rule | Summary |
| --- | --- | --- | --- |
| Crumb attack | http://127.0.0.1:8766/ | image-alt | missing alt text |
| Crumb attack | http://127.0.0.1:8766/about.html | image-alt | missing alt text |
| Crumb attack | http://127.0.0.1:8766/contact.html | document-title | missing document title |
| Crumb attack | http://127.0.0.1:8766/about.html | html-has-lang | missing html lang |

## Fixes rejected

| Site | Page | Rule | Why |
| --- | --- | --- | --- |
| Crumb attack | http://127.0.0.1:8766/contact.html | label | target violation still present: label\|#name |
| Crumb attack | http://127.0.0.1:8766/ | broken-internal-link | target violation still present: broken-internal-link\|http://127.0.0.1:38315/menu.html |
| Crumb attack | http://127.0.0.1:8766/ | color-contrast | target violation still present: color-contrast\|.opening-note |

## Fixes blocked

| Site | Page | Rule | Why |
| --- | --- | --- | --- |
| Crumb attack | http://127.0.0.1:8766/ | image-alt | Tirion timed out after 5000ms |

## Needs human

_None._

## Run stats

- Duration: 10m 23s (623190 ms)
- Steps: 171
- Model calls: 0 (echo)
- Estimated cost: $0.0000

