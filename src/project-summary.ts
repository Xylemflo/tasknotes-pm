export const SUMMARY_CATEGORIES = ["Overdue", "At risk", "Subtasks complete", "On time"] as const;
export type SummaryCategory = typeof SUMMARY_CATEGORIES[number];
export type SummaryInput = {
  dueMs: number | null;
  durationHours: number;
  children: Array<{ completed: boolean }>;
};

/** Categorize open project tasks only. Closed tasks are filtered before counting. */
export function classifyProjectTask(task: SummaryInput, nowMs: number, todayStartMs: number): SummaryCategory {
  if (task.dueMs !== null && task.dueMs < todayStartMs) return "Overdue";
  if (task.children.length > 0 && task.children.every(child => child.completed)) return "Subtasks complete";
  if (task.dueMs !== null && task.dueMs - nowMs < task.durationHours * 3600000) return "At risk";
  return "On time";
}

/** A finish-to-start dependency requires a full day before work begins. */
export function minimumBlockedDue(blockerDueMs: number, durationHours: number): number {
  return blockerDueMs + 86400000 + durationHours * 3600000;
}
