const CLOSURE_TERMS = [
  "verdict",
  "hypothesis",
  "conclude",
  "conclusion",
  "lean",
  "credence",
  "justify",
  "uncertain",
  "disambiguate",
  "mini-verdict",
];

const BOILERPLATE_MARKERS = [
  "template v",
  "cycle ",
  "deepening;",
  "separate phenomenal vs access",
];

export function deriveGist(thought: string, maxLen = 120): string {
  const trimmed = thought.replace(/\s+/g, " ").trim();
  if (trimmed.length <= maxLen) {
    return trimmed;
  }
  return `${trimmed.slice(0, maxLen - 1)}…`;
}

export function closureScore(thought: string): number {
  const lower = thought.toLowerCase();
  return CLOSURE_TERMS.filter((t) => lower.includes(t)).length;
}

export function suggestsBranchClosure(thought: string, thoughtNumber: number, totalThoughts: number): boolean {
  if (thoughtNumber < totalThoughts) {
    return false;
  }
  return closureScore(thought) > 0;
}

export function repetitionHints(thought: string, priorThoughts: string[]): string[] {
  const hints: string[] = [];
  const words = tokenSet(thought);
  if (words.size < 8) {
    return hints;
  }
  for (const prior of priorThoughts.slice(-5)) {
    const priorWords = tokenSet(prior);
    const overlap = intersectionSize(words, priorWords) / Math.max(1, words.size);
    if (overlap >= 0.72) {
      hints.push("high_overlap_with_recent_branch_thought");
      break;
    }
  }
  const lower = thought.toLowerCase();
  const boiler = BOILERPLATE_MARKERS.filter((m) => lower.includes(m)).length;
  if (boiler >= 2) {
    hints.push("template_boilerplate_detected");
  }
  return hints;
}

function tokenSet(text: string): Set<string> {
  return new Set(
    text
      .toLowerCase()
      .match(/[a-z']{3,}/g) ?? [],
  );
}

function intersectionSize(a: Set<string>, b: Set<string>): number {
  let n = 0;
  for (const w of a) {
    if (b.has(w)) {
      n += 1;
    }
  }
  return n;
}
