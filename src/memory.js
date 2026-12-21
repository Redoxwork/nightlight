import { join } from "node:path";
import { FileMemoryStore } from "@future-agi/omega-memory";

export async function rememberRun({ rootDir, data }) {
  try {
    const store = new FileMemoryStore(join(rootDir, ".nightlight", "memory.json"));
    const summary =
      data.summary || `${data.sites.length} site(s) audited with ${data.kept.length} fix(es) kept.`;
    await store.put({
      kind: "episodic",
      scope: "workspace",
      workspaceId: "nightlight",
      content: `Nightlight run ${data.runId}: ${summary}`,
      tags: ["nightlight", "morning-report", ...data.sites.map((site) => site.slug)],
      importance: 0.5,
      metadata: {
        runId: data.runId,
        stats: data.stats,
        grades: data.sites.map((site) => ({
          site: site.slug,
          before: site.grades.beforeGrade,
          after: site.grades.afterGrade
        }))
      }
    });
    return { ok: true, error: null };
  } catch (err) {
    return { ok: false, error: err.message };
  }
}
