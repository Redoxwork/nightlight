# Crumb & Co demo site — known planted issues

This hand-written demo site for the fictional bakery "Crumb & Co" intentionally
contains a small set of fixable accessibility and link problems. The list below
is the reference for checking the Nightlight morning report against the site.

| # | Page | Rule | Planted issue |
| --- | --- | --- | --- |
| 1 | `index.html` (served as `/`) | `image-alt` | The header logo `<img class="brand-mark" src="logo.svg">` has no `alt` attribute. |
| 2 | `index.html` | `image-alt` | The hero illustration `<img class="hero-photo" src="baker.svg">` has no `alt` attribute. |
| 3 | `index.html` | `broken-internal-link` | "browse today's menu" links to `menu.html`, which does not exist. |
| 4 | `index.html` | `color-contrast` | `.opening-note` uses the low-contrast colour `#c9c0b7` on the `#fffaf5` page background, set in `styles.css`. |
| 5 | `about.html` | `html-has-lang` | The `<html>` element is missing its `lang` attribute. |
| 6 | `about.html` | `image-alt` | The baker portrait `<img class="portrait" src="baker.svg">` has no `alt` attribute. |
| 7 | `contact.html` | `document-title` | The document has no `<title>` element. |
| 8 | `contact.html` | `label` | The text input `#name` has no associated `<label>`. |

All other pages, links, images and form controls are intentionally valid so
the crew can fix the issues above without touching unrelated content.
