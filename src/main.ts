type TaskState = {
  durationHours: number;
  completionMs: number | null;
  hardDeadlineMs: number | null;
  isCompletedOrArchived: boolean;
};
type DeadlineSchedule = {
  forcedCompletions: Map<string, number>;
  parentDeadlines: Map<string, number>;
};
type RunSummary = {
  scanned: number; openTasks: number; dependenciesAdded: number; datesChanged: number;
  defaultsAdded: number; colorsAssigned: number; colorsCleared: number;
  parentDurationsChanged: number; deadlineWarnings: string[]; deadlinesMoved: number;
  calendarSync: "not-run" | "synced" | "skipped" | "unavailable" | "failed" | "busy";
  invalidDurations: string[]; unscheduled: string[]; cycles: string[][]; errors: string[];
};
type CalendarSyncResult = { status: "not-run" | "synced" | "skipped" | "unavailable" | "failed" | "busy"; openTasks: number; detail?: string };
type RegisteredCommand = { id: string; name: string };
type CommandRegistry = { commands: Record<string, RegisteredCommand>; executeCommandById(id: string): boolean | Promise<boolean> };

type EmptyResult extends Error {}
type ApiUnavailableError extends Error {}
