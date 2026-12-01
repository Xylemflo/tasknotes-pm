import { Notice, Plugin, TFile, normalizePath } from "obsidian";
import { GANTT_VIEW_TYPE, TasknotesPmGanttView } from "./gantt-view";
import { APPROVED_PROJECT_COLORS, buildDistinctProjectPalette, nextDistinctProjectColor, normalizeProjectColor } from "./project-colors";
import { resolveOrdinaryCompletion } from "./scheduling";
import { DEFAULT_SETTINGS, TasknotesPmSettingTab, type TasknotesPmSettings } from "./settings";
import type { GanttProject, GanttTask, MutationContext, ResolvedDependency, TaskInfo, TaskNotesApi, TaskNotesPlugin } from "./types";

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;
const PLUGIN_SOURCE = "tasknotes-pm";
const DISTINCT_COLOR_SCHEME_VERSION = 2;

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
  scanned: number;
  openTasks: number;
  dependenciesAdded: number;
  datesChanged: number;
  defaultsAdded: number;
  colorsAssigned: number;
  colorsCleared: number;
  parentDurationsChanged: number;
  deadlineWarnings: string[];
  deadlinesMoved: number;
  calendarSync: CalendarSyncStatus;
  invalidDurations: string[];
  unscheduled: string[];
  cycles: string[][];
  errors: string[];
};

type CalendarSyncStatus = "not-run" | "synced" | "skipped" | "unavailable" | "failed" | "busy";

type CalendarSyncResult = {
  status: CalendarSyncStatus;
  openTasks: number;
  detail?: string;
};

type RegisteredCommand = {
  id: string;
  name: string;
};

type CommandRegistry = {
  commands: Record<string, RegisteredCommand>;
  executeCommandById(id: string): boolean | Promise<boolean>;
};

export default class TasknotesPmPlugin extends Plugin {
  settings: TasknotesPmSettings = { ...DEFAULT_SETTINGS };
  private completedStatuses = new Set<string>();
  private pluginReady = false;
  private runPromise: Promise<void> | null = null;
  private startupRunId: ReturnType<typeof window.setTimeout> | null = null;
  private completionWriteInFlight = new Set<string>();
  private cardObserver: MutationObserver | null = null;
  private readonly projectColors = new Map<string, string>();

  async onload(): Promise<void> {
    this.addSettingTab(new TasknotesPmSettingTab(this.app, this));
    this.loadSettingsFromData(await this.loadData());
    this.addCommand({
      id: "update-project-dates",
      name: "Update Project Dates",
      callback: () => void this.run("manual"),
    });
    this.addCommand({
      id: "sync-open-tasks-to-google-calendar",
      name: "Sync Open Tasks to Google Calendar",
      callback: () => void this.syncOpenTasksToGoogleCalendar(),
    });
    this.addCommand({
      id: "open-gantt-view",
      name: "Open Gantt View",
      callback: () => void this.openGanttView(),
    });
    this.registerView(GANTT_VIEW_TYPE, (leaf) => new TasknotesPmGanttView(leaf, this));
    this.app.workspace.onLayoutReady(() => {
      void this.waitForTaskNotes().then((ready) => {
        if (!ready || !this.settings.updateOnStartup) return;
        this.scheduleStartupUpdate();
      });
    });
    this.installKanbanObserver();
  }

  onunload(): void {
    this.pluginReady = false;
    if (this.startupRunId !== null) window.clearTimeout(this.startupRunId);
    this.cardObserver?.disconnect();
    this.cardObserver = null;
  }

  async run(trigger: "manual" | "startup"): Promise<void> {
    if (this.runPromise) return this.runPromise;
    this.runPromise = this.runInternal(trigger).finally(() => {
      this.runPromise = null;
    });
    return this.runPromise;
  }

  async loadSettingsFromData(raw: unknown): Promise<void> {
    this.settings = { ...DEFAULT_SETTINGS, ...(raw as Partial<TasknotesPmSettings> | null | undefined) };
  }

  private runInternal(trigger: "manual" | "startup"): Promise<void> {
    return this.withStartupRetries(trigger, () => this.performRun(trigger));
  }

  private async performRun(trigger: "manual" | "startup"): Promise<void> {
    let summary: RunSummary = this.emptySummary();
    let thrown: unknown = null;
    try {
      const api = await this.getTaskNotesApi();
      if (!api) throw new ApiUnavailableError("TaskNotes runtime API v1 is unavailable");
      await api.lifecycle.ready();
      const tasks = await api.tasks.list();
      const completedStatuses = this.completedStatuses(api);
      summary.scanned = tasks.length;
      summary.openTasks = this.openTasks(tasks, completedStatuses).length;
      const states = await this.createTaskStates(tasks, summary, completedStatuses);
      const childrenByParent = await this.loadChildren(api, tasks, summary);
      const projectPaths = new Set(childrenByParent.keys());
      if (this.settings.projectColorSchemeVersion < DISTINCT_COLOR_SCHEME_VERSION) {
        await this.rebalanceProjectColors(projectPaths, summary);
      } else {
        this.hydrateProjectColors(tasks, childrenByParent);
      }
      const dependencies = await this.loadDependencies(api, tasks, summary);
      const recordedCompletions = this.recordedCompletions(states);
      const exactParentDurations = this.updateParentDurationsInMemory(states, childrenByParent, recordedCompletions);
      const deadlineSchedule = await this.scheduleHardDeadlines(states, childrenByParent, summary);
      const calculated = this.calculateDates(states, childrenByParent, dependencies, deadlineSchedule, summary);
      const finalParentDurations = this.updateParentDurationsInMemory(states, childrenByParent, calculated);
      await this.writeParentDurations(finalParentDurations, summary);
      await this.writeCalculatedDates(api, states, calculated, projectPaths, deadlineSchedule, summary);
      this.refreshProjectCardStyles();
      const calendarSync = await this.runGoogleCalendarSync(tasks, completedStatuses, trigger, false);
      summary.calendarSync = calendarSync.status;
      if (calendarSync.status === "failed" || calendarSync.status === "unavailable") {
        summary.errors.push(calendarSync.detail ?? "Google Calendar sync was unavailable.");
      }
    } catch (error) {
      thrown = error;
      console.error("Tasknotes-PM update failed", error);
      summary.errors.push(this.errorMessage(error));
    } finally {
      this.finishRun(trigger, summary, thrown);
    }
  }

  private async withStartupRetries(trigger: "manual" | "startup", work: () => Promise<void>): Promise<void> {
    const maxAttempts = 5;
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      try {
        await work();
        return;
      } catch (error) {
        if (trigger !== "startup" || attempt === maxAttempts || !this.isRetryableStartupError(error)) throw error;
        await new Promise<void>((resolve) => window.setTimeout(resolve, Math.min(1000 * attempt, 5000)));
      }
    }
  }

  private isRetryableStartupError(error: unknown): boolean {
    if (error instanceof ApiUnavailableError) return true;
    const message = this.errorMessage(error);
    return /not ready|initializ|temporar|database is locked/i.test(message);
  }

  private scheduleStartupUpdate(): void {
    if (this.startupRunId !== null) return;
    this.startupRunId = window.setTimeout(() => {
      this.startupRunId = null;
      void this.run("startup").catch((error: unknown) => {
        console.error("Tasknotes-PM startup update failed", error);
      });
    }, 0);
  }

  private finishRun(trigger: "manual" | "startup", summary: RunSummary, thrown: unknown): void {
    const parts = [
      `${summary.scanned} scanned`,
      `${summary.openTasks} open`,
      `${summary.dependenciesAdded} prerequisite${summary.dependenciesAdded === 1 ? "" : "s"} added`,
      `${summary.datesChanged} date${summary.datesChanged === 1 ? "" : "s"} updated`,
      summary.parentDurationsChanged ? `${summary.parentDurationsChanged} parent duration${summary.parentDurationsChanged === 1 ? "" : "s"} updated` : "",
      summary.deadlinesMoved ? `${summary.deadlinesMoved} deadline${summary.deadlinesMoved === 1 ? "" : "s"} moved` : "",
      summary.deadlineWarnings.length ? `${summary.deadlineWarnings.length} deadline warning${summary.deadlineWarnings.length === 1 ? "" : "s"}` : "",
      summary.colorsAssigned ? `${summary.colorsAssigned} color${summary.colorsAssigned === 1 ? "" : "s"} assigned` : "",
      summary.colorsCleared ? `${summary.colorsCleared} stale color${summary.colorsCleared === 1 ? "" : "s"} cleared` : "",
      summary.calendarSync === "synced" ? "Google Calendar synced" : "",
      summary.calendarSync === "skipped" ? "Google Calendar sync skipped" : "",
      summary.calendarSync === "unavailable" ? "Google Calendar sync unavailable" : "",
      summary.unscheduled.length ? `${summary.unscheduled.length} unscheduled` : "",
      summary.cycles.length ? `${summary.cycles.length} cycle${summary.cycles.length === 1 ? "" : "s"}` : "",
      summary.errors.length ? `${summary.errors.length} error${summary.errors.length === 1 ? "" : "s"}` : "",
    ].filter(Boolean).join(" · ");
    new Notice(`Tasknotes-PM${trigger === "startup" ? " startup" : ""}: ${parts}`, 7000);
    if (summary.deadlineWarnings.length) {
      console.warn("Tasknotes-PM hard deadline warnings", summary.deadlineWarnings);
      new Notice(`Tasknotes-PM: ${summary.deadlineWarnings.join(" · ")}`, 12000);
    }
    if (thrown) console.error("Tasknotes-PM run finished with an error", thrown);
  }

  private emptySummary(): RunSummary {
    return {
      scanned: 0,
      openTasks: 0,
      dependenciesAdded: 0,
      datesChanged: 0,
      defaultsAdded: 0,
      colorsAssigned: 0,
      colorsCleared: 0,
      parentDurationsChanged: 0,
      deadlineWarnings: [],
      deadlinesMoved: 0,
      calendarSync: "not-run",
      invalidDurations: [],
      unscheduled: [],
      cycles: [],
      errors: [],
    };
  }

  private async waitForTaskNotes(): Promise<boolean> {
    const maxAttempts = 30;
    for (let attempt = 0; attempt < maxAttempts; attempt++) {
      const api = await this.getTaskNotesApi();
      if (api) {
        try {
          await api.lifecycle.ready();
          this.pluginReady = true;
          return true;
        } catch {
          // TaskNotes has exposed its API but has not completed its startup yet.
        }
      }
      await new Promise<void>((resolve) => window.setTimeout(resolve, 500));
    }
    console.warn("Tasknotes-PM: TaskNotes runtime API was unavailable after startup retries.");
    return false;
  }

  async syncOpenTasksToGoogleCalendar(): Promise<void> {
    const api = await this.getTaskNotesApi();
    if (!api) {
      new Notice("Tasknotes-PM requires TaskNotes before it can sync Google Calendar.");
      return;
    }
    try {
      await api.lifecycle.ready();
      const tasks = await api.tasks.list();
      const result = await this.runGoogleCalendarSync(tasks, this.completedStatuses(api), "manual", true);
      new Notice(this.calendarSyncNotice(result), 7000);
    } catch (error) {
      console.error("Tasknotes-PM Google Calendar sync failed", error);
      new Notice(`Tasknotes-PM: Google Calendar sync failed (${this.errorMessage(error)}).`, 7000);
    }
  }

  async openGanttView(): Promise<void> {
    let leaf = this.app.workspace.getLeavesOfType(GANTT_VIEW_TYPE)[0];
    if (!leaf) {
      leaf = this.app.workspace.getLeaf("tab");
      await leaf.setViewState({ type: GANTT_VIEW_TYPE, active: true });
    }
    await this.app.workspace.revealLeaf(leaf);
  }

  async getGanttProjects(): Promise<GanttProject[]> {
    const api = await this.getTaskNotesApi();
    if (!api) throw new Error("TaskNotes runtime API v1 is unavailable");
    await api.lifecycle.ready();
    const tasks = await api.tasks.list();
    const quietSummary: RunSummary = {
      scanned: tasks.length, openTasks: 0, dependenciesAdded: 0, datesChanged: 0, defaultsAdded: 0, colorsAssigned: 0, colorsCleared: 0,
      parentDurationsChanged: 0, deadlineWarnings: [], deadlinesMoved: 0, calendarSync: "not-run",
      invalidDurations: [], unscheduled: [], cycles: [], errors: [],
    };
    const states = await this.createTaskStates(tasks, quietSummary, this.completedStatuses(api));
    const childrenByParent = await this.loadChildren(api, tasks, quietSummary);
    this.updateParentDurationsInMemory(states, childrenByParent, this.recordedCompletions(states));
    const projects: GanttProject[] = [];

    for (const [projectPath] of childrenByParent) {
      const projectState = states.get(projectPath);
      if (!projectState || projectState.isCompletedOrArchived) continue;
      const rows: GanttTask[] = [];
      this.collectGanttTasks(projectPath, projectPath, 0, states, childrenByParent, rows, new Set<string>());
      if (rows.length < 2) continue;
      const color = this.projectColorFor(projectPath);
      projects.push({ path: projectPath, name: this.taskName(projectPath), color, tasks: rows });
    }
    return projects.sort((left, right) => left.name.localeCompare(right.name));
  }

  describeError(error: unknown): string {
    return this.errorMessage(error);
  }

  private collectGanttTasks(
    path: string,
    rootProjectPath: string,
    depth: number,
    states: Map<string, TaskState>,
    childrenByParent: Map<string, Set<string>>,
    rows: GanttTask[],
    seen: Set<string>,
  ): void {
    if (seen.has(path)) return;
    seen.add(path);
    const state = states.get(path);
    if (!state || state.completionMs === null) return;
    const childPaths = childrenByParent.get(path) ?? new Set<string>();
    const childSpans = [...childPaths].map((childPath) => {
      const child = states.get(childPath);
      return child?.completionMs === null || !child ? null : {
        start: child.completionMs - child.durationHours * HOUR_MS,
        end: child.completionMs,
      };
    }).filter((span): span is { start: number; end: number } => span !== null);
    const isProject = childPaths.size > 0;
    const startMs = isProject && childSpans.length
      ? Math.min(...childSpans.map((span) => span.start))
      : state.completionMs - state.durationHours * HOUR_MS;
    const endMs = isProject && childSpans.length
      ? Math.max(state.completionMs, ...childSpans.map((span) => span.end))
      : state.completionMs;
    rows.push({
      path,
      name: this.taskName(path),
      startMs,
      endMs,
      color: this.projectColorFor(path, rootProjectPath),
      isProject,
      completed: state.isCompletedOrArchived,
      depth,
    });
    const orderedChildren = [...childPaths].sort((left, right) => {
      const leftCompletion = states.get(left)?.completionMs ?? Number.POSITIVE_INFINITY;
      const rightCompletion = states.get(right)?.completionMs ?? Number.POSITIVE_INFINITY;
      return leftCompletion - rightCompletion || left.localeCompare(right);
    });
    for (const childPath of orderedChildren) {
      this.collectGanttTasks(childPath, rootProjectPath, depth + 1, states, childrenByParent, rows, seen);
    }
  }

  private projectColorFor(path: string, fallbackPath = path): string {
    const ownColor = this.projectColors.get(path)
      ?? normalizeProjectColor(this.frontmatterFor(path)[this.settings.projectColorProperty]);
    const fallbackColor = this.projectColors.get(fallbackPath)
      ?? normalizeProjectColor(this.frontmatterFor(fallbackPath)[this.settings.projectColorProperty])
      ?? APPROVED_PROJECT_COLORS[this.projectHash(fallbackPath) % APPROVED_PROJECT_COLORS.length];
    // Descendants use the displayed root project's color, while their own
    // persisted colors remain available when they are shown as project roots.
    return fallbackPath !== path ? fallbackColor : ownColor ?? fallbackColor;
  }

  private taskName(path: string): string {
    return path.split("/").pop()?.replace(/\.md$/i, "") ?? path;
  }

  private async getTaskNotesApi(): Promise<TaskNotesApi | null> {
    const pluginManager = (this.app as typeof this.app & {
      plugins: { getPlugin(id: string): unknown };
    }).plugins;
    const plugin = pluginManager.getPlugin("tasknotes") as TaskNotesPlugin | null;
    const api = plugin?.api;
    if (!api || api.apiVersion !== 1) return null;
    const required = ["tasks.read", "tasks.write", "relationships.read"];
    return required.every((capability) => api.hasCapability(capability)) ? api : null;
  }

  private async createTaskStates(tasks: TaskInfo[], summary: RunSummary, completedStatuses: Set<string>): Promise<Map<string, TaskState>> {
    const states = new Map<string, TaskState>();
    for (const task of tasks) {
      const frontmatter = this.frontmatterFor(task.path);
      const rawDuration = frontmatter[this.settings.durationProperty];
      const duration = this.readDuration(rawDuration);
      if (duration.invalid) summary.invalidDurations.push(task.path);
      const rawHardDeadline = frontmatter[this.settings.hardDeadlineProperty];
      const hardDeadline = this.parseCompletion(rawHardDeadline);
      if (rawHardDeadline !== undefined && rawHardDeadline !== null && rawHardDeadline !== "" && hardDeadline === null) {
        summary.errors.push(`${task.path}: invalid ${this.settings.hardDeadlineProperty} date`);
      }

      const recordedCompletion = this.parseCompletion(frontmatter[this.settings.completionProperty]);
      const dueCompletion = this.parseCompletion(task.due);
      // A changed due date means the user has deliberately replaced a previously
      // calculated value, so the current TaskNotes value becomes authoritative.
      const recordedDateStillMatchesDue = recordedCompletion !== null
        && this.calendarDate(task.due) === this.formatDueDate(recordedCompletion);
      states.set(task.path, {
        durationHours: duration.value,
        completionMs: recordedDateStillMatchesDue ? recordedCompletion : dueCompletion,
        hardDeadlineMs: hardDeadline,
        isCompletedOrArchived: Boolean(task.archived || task.completed || completedStatuses.has(task.status ?? "")),
      });
    }
    return states;
  }

  private async loadChildren(api: TaskNotesApi, tasks: TaskInfo[], summary: RunSummary): Promise<Map<string, Set<string>>> {
    const result = new Map<string, Set<string>>();
    for (const task of tasks) {
      try {
        const children = await api.relationships.subtasks(task.path);
        if (children.length) result.set(task.path, new Set(children.map((child) => child.path)));
      } catch (error) {
        summary.errors.push(`${task.path}: unable to read subtasks (${this.errorMessage(error)})`);
      }
    }
    return result;
  }
