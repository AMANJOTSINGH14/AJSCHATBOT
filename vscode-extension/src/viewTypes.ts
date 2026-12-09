// Milestone 17: the result of the last Apply, as shown in the panel (same shape as apply.ts's ApplyResult).
export interface ApplyResultView {
  at: string;
  applied: string[];
  created: string[];
  deleted: string[];
  already: string[];
  conflicts: Array<{ path: string; reason: string }>;
  notApplied: Array<{ path: string; reason: string }>;
  failed: Array<{ path: string; reason: string }>;
}
