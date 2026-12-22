# Nightlight Morning Report

Run `night-20261222-0831` | Status: **complete** | Mode: **live** | Cycles: 4
Started: 2026-12-22T08:31:36.868Z | Ended: 2026-12-22T09:21:43.282Z

Audited 2 site(s): 8 fix(es) kept, 0 rejected, 0 blocked, 0 deferred, 0 regression(s) and 0 failed audit(s), and 2 item(s) need human review. SonarQube gates: 0 passed, 0 failed.

## Timeline

- 2026-12-22T08:54:45.202Z | audited Crumb & Co demo (3 pages), Redox portfolio (1 page) | 8 kept, 2 needs human
- cycles 2-4: re-checked, nothing new

## Site grades

| Site | Pages | Before -> After | Notes |
| --- | --- | --- | --- |
| Crumb & Co demo | 3 | D (68) -> A (100) | PR: https://github.com/Redoxwork/nightlight/pull/3 |
| Redox portfolio | 1 | A (90) -> A (90) |  |

## SonarQube gate

- Crumb & Co demo: skipped | reason: no branch pushed
- Redox portfolio: skipped | reason: audit-only mode

## Failed audits

_None._

## Regressions

_None._

## Fixes kept

| Site | Page | Rule | Summary |
| --- | --- | --- | --- |
| Crumb & Co demo | https://redoxwork.github.io/nightlight/demo-site/ | image-alt | missing alt text |
| Crumb & Co demo | https://redoxwork.github.io/nightlight/demo-site/ | image-alt | missing alt text |
| Crumb & Co demo | https://redoxwork.github.io/nightlight/demo-site/about.html | image-alt | missing alt text |
| Crumb & Co demo | https://redoxwork.github.io/nightlight/demo-site/contact.html | label | missing form label |
| Crumb & Co demo | https://redoxwork.github.io/nightlight/demo-site/ | broken-internal-link | broken internal link |
| Crumb & Co demo | https://redoxwork.github.io/nightlight/demo-site/ | color-contrast | low colour contrast set in CSS |
| Crumb & Co demo | https://redoxwork.github.io/nightlight/demo-site/contact.html | document-title | missing document title |
| Crumb & Co demo | https://redoxwork.github.io/nightlight/demo-site/about.html | html-has-lang | missing html lang |

## Fixes rejected

_None._

## Fixes blocked

_None._

## Needs human

| Site | Page | Rule | Why |
| --- | --- | --- | --- |
| Redox portfolio | https://redoxwork.github.io/ | broken-external-link | broken external link needs human verification |
| Redox portfolio | https://redoxwork.github.io/ | heading-order | rule "heading-order" is not on the safe-fix allowlist |

## Run stats

- Cycles: 4
- Duration: 50m 6s (3006414 ms)
- Steps: 363
- Model calls: 12 (openrouter:deepseek/deepseek-v4.1-flash-1214)
- Tirion calls: 8
- Estimated cost: $0.0000

