// Local, deterministic task classifier for Auto routing. No model is called.

export type TaskCategory = "bug_fix" | "feature" | "refactor" | "tests" | "docs" | "explore" | "other";

export const CATEGORY_LABELS: Record<TaskCategory, string> = {
  bug_fix: "bug fix",
  feature: "new feature",
  refactor: "refactor",
  tests: "tests",
  docs: "documentation",
  explore: "explore / explain",
  other: "general",
};

const KEYWORDS: Record<Exclude<TaskCategory, "other">, string[]> = {
  bug_fix: ["fix", "bug", "broken", "error", "crash", "failing", "fails", "regression", "duplicate", "incorrect", "wrong", "issue"],
  feature: ["add", "implement", "create", "build", "support", "new", "feature", "endpoint", "introduce"],
  refactor: ["refactor", "rename", "clean", "cleanup", "simplify", "restructure", "extract", "reorganize", "tidy"],
  tests: ["test", "tests", "coverage", "unit", "spec", "e2e"],
  docs: ["document", "documentation", "readme", "docs", "docstring", "comment", "comments", "changelog"],
  explore: ["explain", "summarize", "summarise", "describe", "understand", "look", "notes", "overview", "review"],
};

// When scores tie, earlier categories win (a "fix the failing test" is a bug fix).
const PRIORITY: TaskCategory[] = ["bug_fix", "refactor", "tests", "feature", "docs", "explore"];

export interface Classification {
  category: TaskCategory;
  label: string;
  matched: string[];
}

export function classifyTask(task: string): Classification {
  const words = task.toLowerCase().match(/[a-z]+/g) ?? [];
  let best: TaskCategory = "other";
  let bestMatches: string[] = [];
  for (const cat of PRIORITY) {
    const kw = KEYWORDS[cat as Exclude<TaskCategory, "other">];
    const matches = [...new Set(words.filter((w) => kw.includes(w)))];
    if (matches.length > bestMatches.length) {
      best = cat;
      bestMatches = matches;
    }
  }
  return { category: best, label: CATEGORY_LABELS[best], matched: bestMatches };
}
