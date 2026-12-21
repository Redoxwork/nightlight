const GRADE_THRESHOLDS = [
  [90, "A"],
  [80, "B"],
  [70, "C"],
  [60, "D"]
];

export function scoreToGrade(score) {
  if (!Number.isFinite(score)) return "N/A";
  for (const [minimum, grade] of GRADE_THRESHOLDS) {
    if (score >= minimum) return grade;
  }
  return "F";
}

export function averageScore(scores) {
  const valid = scores.filter(Number.isFinite);
  if (valid.length === 0) return null;
  const total = valid.reduce((sum, score) => sum + score, 0);
  return Math.round(total / valid.length);
}

export function gradeSite(pages = {}) {
  const list = Object.values(pages);
  const before = averageScore(list.map((page) => page.initialScore ?? page.score));
  const after = averageScore(list.map((page) => page.score));
  return {
    before,
    after,
    beforeGrade: scoreToGrade(before),
    afterGrade: scoreToGrade(after)
  };
}
