# Nightlight Morning Report

Run `night-20261221-1553` | Status: **complete** | Mode: **live** | Cycles: 20
Started: 2026-12-21T15:53:20.242Z | Ended: 2026-12-21T22:10:57.134Z

Audited 2 site(s): 8 fix(es) kept, 0 rejected, 0 blocked, 0 deferred, 0 regression(s) and 0 failed audit(s), and 2 item(s) need human review.

## Timeline

- 2026-12-21T15:54:49.654Z | audited Crumb & Co demo (3 pages), Redox portfolio (1 page) | 8 kept, 2 needs human
- cycles 2-20: re-checked, nothing new

## Site grades

| Site | Pages | Before -> After | Notes |
| --- | --- | --- | --- |
| Crumb & Co demo | 3 | D (68) -> A (100) | PR: https://github.com/Redoxwork/nightlight/pull/1 |
| Redox portfolio | 1 | A (90) -> A (90) |  |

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

- Cycles: 20
- Duration: 6h 17m (22656892 ms)
- Steps: 4550
- Model calls: 60 (openrouter:deepseek/deepseek-v4.1-flash-1214)
- Tirion calls: 8
- Estimated cost: $0.0000

