# Nightlight Morning Report

Run `atk1` · Status: **complete** · Mode: **live**

Audited 2 site(s): 5 fix(es) kept, 3 rejected, 0 blocked, 0 regression(s) and 2 failed audit(s), and 0 item(s) need human review.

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

_None._

## Fixes kept

| Site | Page | Rule | Summary |
| --- | --- | --- | --- |
| Crumb attack | http://127.0.0.1:8766/ | image-alt | missing alt text |
| Crumb attack | http://127.0.0.1:8766/ | image-alt | missing alt text |
| Crumb attack | http://127.0.0.1:8766/about.html | image-alt | missing alt text |
| Crumb attack | http://127.0.0.1:8766/contact.html | document-title | missing document title |
| Crumb attack | http://127.0.0.1:8766/about.html | html-has-lang | missing html lang |

## Fixes rejected

| Site | Page | Rule | Why |
| --- | --- | --- | --- |
| Crumb attack | http://127.0.0.1:8766/contact.html | label | target violation still present: label\|#name |
| Crumb attack | http://127.0.0.1:8766/ | broken-internal-link | target violation still present: broken-internal-link\|http://127.0.0.1:43401/menu.html |
| Crumb attack | http://127.0.0.1:8766/ | color-contrast | target violation still present: color-contrast\|.opening-note |

## Fixes blocked

_None._

## Needs human

_None._

## Run stats

- Duration: 21s (21447 ms)
- Steps: 51
- Model calls: 0 (echo)
- Estimated cost: $0.0000

