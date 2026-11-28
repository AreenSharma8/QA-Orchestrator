const PATTERNS: [RegExp, string][] = [
  [/sk_(live|test)_[A-Za-z0-9]{8,}/g, "sk_$1_[REDACTED]"],
  [/AKIA[0-9A-Z]{16}/g, "AKIA[REDACTED]"],
  [/gh[pousr]_[A-Za-z0-9]{20,}/g, "gh_[REDACTED]"],
  [/(authorization:\s*bearer\s+)[^\s"']+/gi, "$1[REDACTED]"],
  [/((?:api[_-]?key|secret|token|password)["']?\s*[:=]\s*["'])[^"']{6,}(["'])/gi, "$1[REDACTED]$2"],
  [/(sk-ant-)[A-Za-z0-9_-]+/g, "$1[REDACTED]"],
];
export function redact(s: string): string {
  let out = s;
  for (const [re, rep] of PATTERNS) out = out.replace(re, rep);
  return out;
}
