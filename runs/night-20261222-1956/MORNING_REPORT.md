# Nightlight Morning Report

Run `night-20261222-1956` | Status: **complete** | Mode: **live** | Cycles: 6
Started: 2026-12-22T19:56:05.834Z | Ended: 2026-12-22T20:22:20.825Z
Counts: 3 code fixes, 617 findings solved

Audited 1 site(s): 3 fix(es) kept (3 code fixes, 617 findings solved), 3 rejected, 0 blocked, 0 deferred, 0 regression(s) and 0 failed audit(s), and 6 item(s) need human review. SonarQube gates: 0 passed, 0 failed.

## Timeline

- 2026-12-22T20:00:13.331Z | audited three.js examples (1 page) | 3 kept, 3 rejected, 6 needs human, 1 SonarQube gate(s) passed
- cycles 2-6: re-checked, nothing new

## Site grades

| Site | Pages | Before -> After | Notes |
| --- | --- | --- | --- |
| three.js examples | 1 | F (0) -> D (65) | PR: https://github.com/Redoxwork/nightlight/pull/7 |

## SonarQube gate

- three.js examples: skipped | reason: no branch pushed

## Failed audits

_None._

## Regressions

_None._

## Fixes kept

| Site | Page | Rule | Findings | Summary |
| --- | --- | --- | --- | --- |
| three.js examples | https://threejs.org/examples/ | image-alt | 615 findings | missing alt text |
| three.js examples | https://threejs.org/examples/ | image-alt | 1 finding | missing alt text |
| three.js examples | https://threejs.org/examples/ | label | 1 finding | missing form label |

## Fixes rejected

| Site | Page | Rule | Why | Attempts |
| --- | --- | --- | --- | --- |
| three.js examples | https://threejs.org/examples/ | image-alt | new violations on page: image-redundant-alt\|.card:nth-child(13) > a[target="viewer"] > .cover > img[loading="lazy"][width="400"], image-redundant-alt\|.card:nth-child(138) > a[target="viewer"] > .cover | 1 attempt |
| three.js examples | https://threejs.org/examples/ | image-alt | new violations on page: image-redundant-alt\|.card:nth-child(13) > a[target="viewer"] > .cover > img[loading="lazy"][width="400"], image-redundant-alt\|.card:nth-child(138) > a[target="viewer"] > .cover | 1 attempt |
| three.js examples | https://threejs.org/examples/ | image-alt | new violations on page: image-redundant-alt\|.card:nth-child(13) > a[target="viewer"] > .cover > img[loading="lazy"][width="400"], image-redundant-alt\|.card:nth-child(138) > a[target="viewer"] > .cover | 1 attempt |

## Fixes blocked

_None._

## Needs human

| Site | Page | Rule | Count | Why |
| --- | --- | --- | --- | --- |
| three.js examples | https://threejs.org/examples/ | frame-title | 1 finding | rule "frame-title" is not on the safe-fix allowlist |
| three.js examples | https://threejs.org/examples/ | meta-viewport | 1 finding | rule "meta-viewport" is not on the safe-fix allowlist |
| three.js examples | https://threejs.org/examples/ | region | 4 findings | rule "region" is not on the safe-fix allowlist |

## Run stats

- Code fixes (commits): 3
- Findings solved: 617
- Cycles: 6
- Duration: 26m 15s (1574991 ms)
- Steps: 399
- Model calls: 12 (openrouter:deepseek/deepseek-v4.1-flash-1214)
- Tirion calls: 6
- Estimated cost: $0.0000

