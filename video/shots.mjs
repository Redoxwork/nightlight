import { chromium } from "playwright";
import AxeBuilder from "@axe-core/playwright";
import fs from "node:fs";
const out = "/home/claude/video/assets";
const browser = await chromium.launch();
const ctx = await browser.newContext({ viewport: { width: 1280, height: 800 }, deviceScaleFactor: 1.5 });
const res = {};
for (const [tag, port] of [["before", 8771], ["after", 8772]]) {
  for (const p of ["index.html", "about.html", "contact.html"]) {
    const page = await ctx.newPage();
    await page.goto(`http://127.0.0.1:${port}/${p}`, { waitUntil: "networkidle" });
    await page.screenshot({ path: `${out}/${tag}-${p.replace(".html","")}.png`, fullPage: false });
    const axe = await new AxeBuilder({ page }).withRules(["image-alt","label","html-has-lang","document-title","color-contrast"]).analyze();
    const boxes = [];
    for (const v of axe.violations) for (const n of v.nodes) {
      const el = await page.$(n.target[0]).catch(() => null);
      const b = el ? await el.boundingBox() : null;
      boxes.push({ rule: v.id, box: b });
    }
    const link = await page.$('a[href="menu.html"]'); const lb = link ? await link.boundingBox() : null;
    if (lb) boxes.push({ rule: "broken-link", box: lb });
    res[`${tag}-${p}`] = boxes; await page.close();
  }
}
fs.writeFileSync(`${out}/boxes.json`, JSON.stringify(res, null, 1));
await browser.close();
