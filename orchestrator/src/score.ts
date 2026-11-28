import type { Category, ExecutedCheck, Finding } from "./types.ts";

export const WEIGHTS: Record<Category, number> = { functionality: 0.35, reliability: 0.30, security: 0.25, uiux: 0.10 };
export const LABELS: Record<Category, string> = { functionality: "Functionality", reliability: "Bugs/Reliability", security: "Security", uiux: "UI/UX" };
const SEV_PENALTY = { critical: 40, high: 20, medium: 10, low: 4, info: 0 } as const;
const CLASS_MULT = { Confirmed: 1, Potential: 0.5, "Needs Review": 0.25 } as const;

export interface CategoryScore { category: Category; label: string; weight: number; assessed: boolean; score: number | null; checks: number; failed: number; penalty: number; }
export interface Score {
  overall: number | null; provisional: boolean; range: [number, number] | null;
  categories: CategoryScore[]; coverage: { assessed: number; total: number; pct: number; checksExecuted: number; checksSkipped: number };
  confidence: { level: "low" | "medium" | "high"; reasons: string[] };
  criticalSecurity: Finding[]; disclaimer: string;
}
export const PENALTY_TABLE = { severity: SEV_PENALTY, classification: CLASS_MULT };

/** Only product_defect findings reduce the score. test/environment failures reduce confidence instead. Missing tests are NOT passes. */
export function computeScore(executed: ExecutedCheck[], findings: Finding[], envFailures: number): Score {
  const ran = executed.filter((c) => c.status === "passed" || c.status === "failed");
  const cats = (Object.keys(WEIGHTS) as Category[]).map<CategoryScore>((category) => {
    const checks = ran.filter((c) => c.category === category);
    const fs = findings.filter((f) => f.category === category && f.kind === "product_defect");
    const penalty = fs.reduce((s, f) => s + SEV_PENALTY[f.severity] * CLASS_MULT[f.classification], 0);
    const assessed = checks.length > 0;
    return { category, label: LABELS[category], weight: WEIGHTS[category], assessed, score: assessed ? Math.max(0, Math.round(100 - penalty)) : null, checks: checks.length, failed: checks.filter((c) => c.status === "failed").length, penalty: Math.round(penalty) };
  });
  const assessed = cats.filter((c) => c.assessed);
  const wSum = assessed.reduce((s, c) => s + c.weight, 0);
  const overall = assessed.length ? Math.round(assessed.reduce((s, c) => s + c.weight * c.score!, 0) / wSum) : null;
  const missingW = 1 - wSum;
  const range: [number, number] | null = assessed.length ? [Math.round(assessed.reduce((s, c) => s + c.weight * c.score!, 0)), Math.round(assessed.reduce((s, c) => s + c.weight * c.score!, 0) + missingW * 100)] : null;
  const reasons: string[] = [];
  let level: "low" | "medium" | "high" = "high";
  if (assessed.length < 4) { level = "medium"; reasons.push(`${4 - assessed.length} categor${4 - assessed.length === 1 ? "y" : "ies"} not assessed`); }
  if (assessed.length <= 2) level = "low";
  if (envFailures) { level = level === "high" ? "medium" : "low"; reasons.push(`${envFailures} runner/environment failure(s)`); }
  const potential = findings.filter((f) => f.classification !== "Confirmed").length;
  if (potential) reasons.push(`${potential} finding(s) not Confirmed`);
  if (!reasons.length) reasons.push("all four categories assessed with no runner failures");
  return {
    overall, provisional: assessed.length < 4, range: assessed.length < 4 ? range : null, categories: cats,
    coverage: { assessed: assessed.length, total: 4, pct: Math.round((assessed.length / 4) * 100), checksExecuted: ran.length, checksSkipped: executed.length - ran.length },
    confidence: { level, reasons },
    criticalSecurity: findings.filter((f) => f.category === "security" && (f.severity === "critical" || f.severity === "high")),
    disclaimer: "A quality signal from the checks listed in Coverage. It is not a security certification and says nothing about untested areas.",
  };
}
