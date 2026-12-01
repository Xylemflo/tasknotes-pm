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
      this.updateParentDurationsInMemory(states, childrenByParent, recordedCompletions);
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
    rows.push({ path, name: this.taskName(path), startMs, endMs, color: this.projectColorFor(path, rootProjectPath), isProject, completed: state.isCompletedOrArchived, depth });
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

  private async loadDependencies(api: TaskNotesApi, tasks: TaskInfo[], summary: RunSummary): Promise<Map<string, ResolvedDependency[]>> {
    const result = new Map<string, ResolvedDependency[]>();
    for (const task of tasks) {
      try {
        result.set(task.path, await api.relationships.dependencies(task.path));
      } catch (error) {
        summary.errors.push(`${task.path}: unable to read dependencies (${this.errorMessage(error)})`);
      }
    }

    for (const predecessor of tasks) {
      try {
        const targets = await api.relationships.blocking(predecessor.path);
        for (const target of targets) {
          const existing = result.get(target.path) ?? [];
          if (!existing.some((dependency) => dependency.path === predecessor.path)) {
            existing.push({
              dependency: { uid: `[[${predecessor.path.replace(/\.md$/i, "")}]]`, reltype: "FINISHTOSTART" },
              task: predecessor,
              path: predecessor.path,
            });
          }
          result.set(target.path, existing);
        }
      } catch (error) {
        summary.errors.push(`${predecessor.path}: unable to read blocking tasks (${this.errorMessage(error)})`);
      }
    }
    return result;
  }

  private async writeDurationDefaults(states: Map<string, TaskState>, summary: RunSummary): Promise<void> {
    for (const [path] of states) {
      const frontmatter = this.frontmatterFor(path);
      const durationMissing = frontmatter[this.settings.durationProperty] === undefined || frontmatter[this.settings.durationProperty] === null || frontmatter[this.settings.durationProperty] === "";
      if (!durationMissing) continue;

      try {
        await this.app.fileManager.processFrontMatter(this.fileFor(path), (frontmatter) => {
          const metadata = frontmatter as Record<string, unknown>;
          if (durationMissing) metadata[this.settings.durationProperty] = this.settings.defaultDurationHours;
        });
        if (durationMissing) summary.defaultsAdded++;
      } catch (error) {
        summary.errors.push(`${path}: unable to update project metadata (${this.errorMessage(error)})`);
      }
    }
  }

  /**
   * A color belongs to a project group, rather than to a particular rendered
   * card. Saving the exact color in frontmatter makes it part of the vault, so a
   * synced device renders the same project without relying on local settings.
   *
   * A project card uses its own color and each direct child uses that same color.
   * A nested project therefore starts a new, clearly identifiable group for
   * its own children while still remaining a child of its outer project.
   */
  private async syncProjectColors(
    tasks: TaskInfo[],
    childrenByParent: Map<string, Set<string>>,
    summary: RunSummary,
  ): Promise<void> {
    const projectPaths = [...childrenByParent.keys()];
    const projectColors = this.settings.projectColorSchemeVersion < DISTINCT_COLOR_SCHEME_VERSION
      ? this.rebalancedProjectColors(projectPaths)
      : this.persistedProjectColors(projectPaths);
    const colors = this.projectGroupColors(tasks, childrenByParent, projectColors);
    this.projectColors = colors;

    for (const [path, color] of colors) {
      const currentColor = normalizeProjectColor(this.frontmatterFor(path)[this.settings.projectColorProperty]);
      if (currentColor === color) continue;
      try {
        await this.app.fileManager.processFrontMatter(this.fileFor(path), (frontmatter) => {
          const metadata = frontmatter as Record<string, unknown>;
          metadata[this.settings.projectColorProperty] = color;
        });
        summary.colorsAssigned++;
      } catch (error) {
        summary.errors.push(`${path}: unable to save project color (${this.errorMessage(error)})`);
      }
    }

    // The marker is plugin-owned. Remove it as soon as a task is no longer a
    // project or direct child; dependencies alone never confer project color.
    for (const task of tasks) {
      if (colors.has(task.path)) continue;
      const currentValue = this.frontmatterFor(task.path)[this.settings.projectColorProperty];
      if (currentValue === undefined || currentValue === null || currentValue === "") continue;
      try {
        await this.app.fileManager.processFrontMatter(this.fileFor(task.path), (frontmatter) => {
          const metadata = frontmatter as Record<string, unknown>;
          delete metadata[this.settings.projectColorProperty];
        });
        summary.colorsCleared++;
      } catch (error) {
        summary.errors.push(`${task.path}: unable to clear stale project color (${this.errorMessage(error)})`);
      }
    }

    if (this.settings.projectColorSchemeVersion < DISTINCT_COLOR_SCHEME_VERSION) {
      this.settings.projectColorSchemeVersion = DISTINCT_COLOR_SCHEME_VERSION;
      await this.saveSettings();
    }
  }

  private projectGroupColors(
    tasks: TaskInfo[],
    childrenByParent: Map<string, Set<string>>,
    projectColors: Map<string, string>,
  ): Map<string, string> {
    const parentsByChild = new Map<string, string[]>();
    for (const [parentPath, childPaths] of childrenByParent) {
      for (const childPath of childPaths) {
        const parents = parentsByChild.get(childPath) ?? [];
        parents.push(parentPath);
        parentsByChild.set(childPath, parents);
      }
    }

    const colors = new Map<string, string>();
    for (const task of tasks) {
      if (childrenByParent.has(task.path)) {
        const color = projectColors.get(task.path);
        if (color !== undefined) colors.set(task.path, color);
        continue;
      }

      // A single card cannot display two group colors. Multiple parents are
      // unusual; selecting a stable parent keeps every synced device aligned.
      const primaryParent = parentsByChild.get(task.path)?.sort((a, b) => a.localeCompare(b))[0];
      const color = primaryParent ? projectColors.get(primaryParent) : undefined;
      if (color !== undefined) colors.set(task.path, color);
    }
    return colors;
  }

  private async ensureParentDependencies(api: TaskNotesApi, childrenByParent: Map<string, Set<string>>, summary: RunSummary): Promise<void> {
    const context = this.context("Synchronize subtask prerequisites");
    for (const [parentPath, childPaths] of childrenByParent) {
      let existing: ResolvedDependency[];
      try {
        existing = await api.relationships.dependencies(parentPath);
      } catch (error) {
        summary.errors.push(`${parentPath}: unable to inspect prerequisites (${this.errorMessage(error)})`);
        continue;
      }

      const existingPaths = new Set(existing.map((dependency) => dependency.path).filter((path): path is string => Boolean(path)));
      for (const childPath of childPaths) {
        if (existingPaths.has(childPath)) continue;
        try {
          await api.tasks.addDependency(parentPath, {
            uid: `[[${childPath.replace(/\.md$/i, "")}]]`,
            reltype: "FINISHTOSTART",
          }, context);
          summary.dependenciesAdded++;
        } catch (error) {
          summary.errors.push(`${parentPath}: unable to add ${childPath} as prerequisite (${this.errorMessage(error)})`);
        }
      }
    }
  }

  private recordedCompletions(states: Map<string, TaskState>): Map<string, number> {
    const completions = new Map<string, number>();
    for (const [path, state] of states) {
      if (state.completionMs !== null) completions.set(path, state.completionMs);
    }
    return completions;
  }

  private updateParentDurationsInMemory(
    states: Map<string, TaskState>,
    childrenByParent: Map<string, Set<string>>,
    completions: Map<string, number>,
  ): Map<string, number> {
    const durations = new Map<string, number>();
    const visiting = new Set<string>();
    const visit = (parentPath: string): number | null => {
      if (durations.has(parentPath)) return durations.get(parentPath) ?? null;
      if (visiting.has(parentPath)) return null;
      visiting.add(parentPath);
      const childPaths = [...(childrenByParent.get(parentPath) ?? [])];
      const spans: Array<{ start: number; end: number }> = [];
      for (const childPath of childPaths) {
        if (childrenByParent.has(childPath)) visit(childPath);
        const child = states.get(childPath);
        const completion = completions.get(childPath);
        if (!child || completion === undefined || !Number.isFinite(completion)) continue;
        spans.push({ start: completion - child.durationHours * HOUR_MS, end: completion });
      }
      visiting.delete(parentPath);
      if (!childPaths.length || spans.length !== childPaths.length) return null;
      const hours = (Math.max(...spans.map((span) => span.end)) - Math.min(...spans.map((span) => span.start))) / HOUR_MS;
      if (!Number.isFinite(hours) || hours <= 0) return null;
      durations.set(parentPath, hours);
      const parent = states.get(parentPath);
      if (parent) parent.durationHours = hours;
      return hours;
    };
    for (const parentPath of childrenByParent.keys()) visit(parentPath);
    return durations;
  }

  private async writeParentDurations(durations: Map<string, number>, summary: RunSummary): Promise<void> {
    for (const [path, duration] of durations) {
      const current = this.readDuration(this.frontmatterFor(path)[this.settings.durationProperty]);
      if (!current.invalid && Math.abs(current.value - duration) < 0.001) continue;
      try {
        await this.app.fileManager.processFrontMatter(this.fileFor(path), (frontmatter) => {
          const metadata = frontmatter as Record<string, unknown>;
          metadata[this.settings.durationProperty] = Number(duration.toFixed(2));
        });
        summary.parentDurationsChanged++;
      } catch (error) {
        summary.errors.push(`${path}: unable to update parent duration (${this.errorMessage(error)})`);
      }
    }
  }

  private async scheduleHardDeadlines(
    states: Map<string, TaskState>,
    childrenByParent: Map<string, Set<string>>,
    summary: RunSummary,
  ): Promise<DeadlineSchedule> {
    const forcedCompletions = new Map<string, number>();
    const parentDeadlines = new Map<string, number>();
    const movedDeadlineUpdates = new Map<string, number>();
    const scheduling = new Set<string>();
    const today = new Date();
    today.setHours(0, 0, 0, 0);

    const scheduleProject = (parentPath: string, requestedDeadline: number, warnForPastStart: boolean, forceAll = false): void => {
      const previousDeadline = parentDeadlines.get(parentPath);
      if (previousDeadline !== undefined && previousDeadline <= requestedDeadline) return;
      if (scheduling.has(parentPath)) return;
      const childPaths = [...(childrenByParent.get(parentPath) ?? [])]
        .filter((childPath) => states.get(childPath)?.isCompletedOrArchived !== true);
      if (!childPaths.length) {
        // A hard deadline remains authoritative even after all children close,
        // but closed children must not consume backward-scheduling capacity.
        parentDeadlines.set(parentPath, requestedDeadline);
        return;
      }
      scheduling.add(parentPath);
      const ordered = childPaths.sort((left, right) => {
        const leftCompletion = forcedCompletions.get(left) ?? states.get(left)?.completionMs ?? Number.POSITIVE_INFINITY;
        const rightCompletion = forcedCompletions.get(right) ?? states.get(right)?.completionMs ?? Number.POSITIVE_INFINITY;
        return leftCompletion - rightCompletion || left.localeCompare(right);
      });
      let deadline = requestedDeadline;
      let cursor = deadline - DAY_MS;
      const theoretical = new Map<string, number>();
      for (let index = ordered.length - 1; index >= 0; index--) {
        const childPath = ordered[index];
        theoretical.set(childPath, cursor);
        cursor -= (states.get(childPath)?.durationHours ?? this.settings.defaultDurationHours) * HOUR_MS;
      }

      const startsBeforeToday = warnForPastStart && cursor < today.getTime();
      let movedToToday = false;
      if (startsBeforeToday) {
        if (this.settings.hardDeadlineConflictPolicy === "move-deadline") {
          const shiftDays = Math.ceil((today.getTime() - cursor) / DAY_MS);
          const shift = shiftDays * DAY_MS;
          deadline += shift;
          for (const [path, completion] of theoretical) theoretical.set(path, completion + shift);
          const parent = states.get(parentPath);
          if (parent) parent.hardDeadlineMs = deadline;
          movedDeadlineUpdates.set(parentPath, deadline);
          movedToToday = true;
          summary.deadlinesMoved++;
          summary.deadlineWarnings.push(`${this.taskName(parentPath)} moved ${shiftDays} day${shiftDays === 1 ? "" : "s"} so work can begin today.`);
        } else {
          summary.deadlineWarnings.push(`${this.taskName(parentPath)} begins before today; the deadline was honored and overdue tasks were allowed.`);
        }
      }

      parentDeadlines.set(parentPath, deadline);
      for (const childPath of ordered) {
        const target = theoretical.get(childPath) as number;
        const childState = states.get(childPath);
        const existing = forcedCompletions.get(childPath) ?? childState?.completionMs;
        const mustMove = forceAll || movedToToday;
        if (childState?.isCompletedOrArchived) {
          if (existing === null || existing === undefined) {
            summary.deadlineWarnings.push(`${this.taskName(childPath)} is completed without a due date and was not changed by ${this.taskName(parentPath)}'s hard deadline.`);
          } else if (existing > target) {
            summary.deadlineWarnings.push(`${this.taskName(childPath)} is already completed after ${this.taskName(parentPath)}'s allowable child date and was not changed.`);
          }
          continue;
        }
        if (mustMove || existing === null || existing === undefined || existing > target) {
          const currentForced = forcedCompletions.get(childPath);
          forcedCompletions.set(childPath, currentForced === undefined ? target : Math.min(currentForced, target));
        }
        const childCompletion = forcedCompletions.get(childPath) ?? existing;
        if (childCompletion !== null && childCompletion !== undefined && childrenByParent.has(childPath)) scheduleProject(childPath, childCompletion, false, mustMove);
      }
      scheduling.delete(parentPath);
    };

    const explicit = [...childrenByParent.keys()]
      .filter((path) => states.get(path)?.hardDeadlineMs != null)
      .sort((left, right) => left.localeCompare(right));
    for (const parentPath of explicit) scheduleProject(parentPath, states.get(parentPath)?.hardDeadlineMs as number, true);
    for (const [parentPath, deadline] of movedDeadlineUpdates) {
      try {
        await this.app.fileManager.processFrontMatter(this.fileFor(parentPath), (frontmatter) => {
          const metadata = frontmatter as Record<string, unknown>;
          metadata[this.settings.hardDeadlineProperty] = this.formatDueDate(deadline);
        });
      } catch (error) {
        summary.errors.push(`${parentPath}: unable to move hard deadline (${this.errorMessage(error)})`);
      }
    }
    return { forcedCompletions, parentDeadlines };
  }

  private calculateDates(
    states: Map<string, TaskState>,
    childrenByParent: Map<string, Set<string>>,
    dependencies: Map<string, ResolvedDependency[]>,
    deadlineSchedule: DeadlineSchedule,
    summary: RunSummary,
  ): Map<string, number> {
    const result = new Map<string, number>();
    const visiting = new Set<string>();
    const cyclePaths = new Set<string>();
    const stack: string[] = [];

    const visit = (path: string): number | null => {
      const state = states.get(path);
      if (!state) return null;
      if (result.has(path)) {
        const cached = result.get(path);
        return cached !== undefined && Number.isFinite(cached) ? cached : null;
      }
      if (visiting.has(path)) {
        const cycleStart = stack.indexOf(path);
        const cycle = [...stack.slice(cycleStart), path];
        cycle.forEach((cyclePath) => cyclePaths.add(cyclePath));
        summary.cycles.push(cycle);
        return null;
      }

      visiting.add(path);
      stack.push(path);
      const candidates: number[] = [];
      const allChildPaths = childrenByParent.get(path) ?? new Set<string>();
      const activeChildPaths = new Set<string>();
      let unresolvedActiveChild = false;
      for (const childPath of allChildPaths) {
        const childState = states.get(childPath);
        if (!childState) {
          unresolvedActiveChild = true;
          continue;
        }
        if (childState.isCompletedOrArchived) continue;
        activeChildPaths.add(childPath);
        const childCompletion = visit(childPath);
        if (childCompletion !== null) candidates.push(childCompletion + DAY_MS);
        else unresolvedActiveChild = true;
      }

      for (const dependency of dependencies.get(path) ?? []) {
        if (!dependency.path || allChildPaths.has(dependency.path)) continue;
        if (dependency.dependency.reltype && dependency.dependency.reltype !== "FINISHTOSTART") continue;
        const predecessorCompletion = visit(dependency.path);
        if (predecessorCompletion !== null) candidates.push(predecessorCompletion + (this.settings.dependencyGapHours + state.durationHours) * HOUR_MS);
      }

      stack.pop();
      visiting.delete(path);
      if (cyclePaths.has(path)) return null;

      const desired = candidates.length ? Math.max(...candidates) : null;
      const scheduledDeadline = deadlineSchedule.parentDeadlines.get(path);
      const forcedCompletion = deadlineSchedule.forcedCompletions.get(path);
      let completion: number | null;
      if (scheduledDeadline !== undefined) completion = scheduledDeadline;
      else if (forcedCompletion !== undefined) completion = forcedCompletion;
      else completion = resolveOrdinaryCompletion({ currentCompletionMs: state.completionMs, desiredCompletionMs: desired, activeChildCount: activeChildPaths.size, hasUnresolvedActiveChild: unresolvedActiveChild });
      result.set(path, completion ?? NaN);
      if ((completion === null && (activeChildPaths.size || (dependencies.get(path)?.length ?? 0) > 0)) || unresolvedActiveChild) {
        if (!summary.unscheduled.includes(path)) summary.unscheduled.push(path);
      }
      return completion;
    };

    for (const path of states.keys()) visit(path);
    for (const path of cyclePaths) result.delete(path);
    return result;
  }

  private async writeCalculatedDates(
    api: TaskNotesApi,
    states: Map<string, TaskState>,
    calculated: Map<string, number>,
    projectPaths: Set<string>,
    deadlineSchedule: DeadlineSchedule,
    summary: RunSummary,
  ): Promise<void> {
    const context = this.context("Update project dates");
    for (const [path, completionMs] of calculated) {
      const state = states.get(path);
      if (!state || state.isCompletedOrArchived || !Number.isFinite(completionMs)) continue;
      const exact = projectPaths.has(path) || deadlineSchedule.forcedCompletions.has(path) || deadlineSchedule.parentDeadlines.has(path);
      if (state.completionMs !== null) {
        if (exact && Math.abs(completionMs - state.completionMs) < 1000) continue;
        if (!exact && completionMs <= state.completionMs) continue;
      }

      try {
        await api.tasks.setDue(path, this.formatDueDate(completionMs), context);
        await this.app.fileManager.processFrontMatter(this.fileFor(path), (frontmatter) => {
          const metadata = frontmatter as Record<string, unknown>;
          metadata[this.settings.completionProperty] = new Date(completionMs).toISOString();
        });
        summary.datesChanged++;
        state.completionMs = completionMs;
      } catch (error) {
        summary.errors.push(`${path}: unable to set due date (${this.errorMessage(error)})`);
      }
    }
  }

  private frontmatterFor(path: string): Record<string, unknown> {
    return this.app.metadataCache.getFileCache(this.fileFor(path))?.frontmatter ?? {};
  }

  private fileFor(path: string): TFile {
    const file = this.app.vault.getAbstractFileByPath(normalizePath(path));
    if (!(file instanceof TFile)) throw new Error("Task file is no longer available");
    return file;
  }

  private readDuration(value: unknown): { value: number; invalid: boolean } {
    if (value === undefined || value === null || value === "") return { value: this.settings.defaultDurationHours, invalid: false };
    const parsed = typeof value === "number" ? value : Number(value);
    return Number.isFinite(parsed) && parsed > 0 ? { value: parsed, invalid: false } : { value: this.settings.defaultDurationHours, invalid: true };
  }

  private projectHash(projectPath: string): number {
    let hash = 5381;
    for (let index = 0; index < projectPath.length; index++) hash = ((hash << 5) + hash + projectPath.charCodeAt(index)) >>> 0;
    return hash;
  }

  private rebalancedProjectColors(projectPaths: string[]): Map<string, string> {
    const paths = [...projectPaths].sort((left, right) => this.projectHash(left) - this.projectHash(right) || left.localeCompare(right));
    const palette = buildDistinctProjectPalette(paths.length);
    return new Map(paths.map((path, index) => [path, palette[index]]));
  }

  private persistedProjectColors(projectPaths: string[]): Map<string, string> {
    const colors = new Map<string, string>();
    const used = new Set<string>();
    const paths = [...projectPaths].sort((left, right) => this.projectHash(left) - this.projectHash(right) || left.localeCompare(right));
    for (const path of paths) {
      const existing = normalizeProjectColor(this.frontmatterFor(path)[this.settings.projectColorProperty]);
      if (existing === null || used.has(existing)) continue;
      colors.set(path, existing);
      used.add(existing);
    }
    for (const path of paths.filter((candidate) => !colors.has(candidate))) {
      const color = nextDistinctProjectColor(used);
      colors.set(path, color);
      used.add(color);
    }
    return colors;
  }

  private parseCompletion(value: unknown): number | null {
    if (typeof value !== "string" || !value.trim()) return null;
    const dateOnly = /^\d{4}-\d{2}-\d{2}$/.test(value);
    const parsed = dateOnly ? new Date(`${value}T23:59:59.999`) : new Date(value);
    const timestamp = parsed.getTime();
    return Number.isFinite(timestamp) ? timestamp : null;
  }

  private formatDueDate(timestamp: number): string {
    const date = new Date(timestamp);
    return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`;
  }

  private calendarDate(value: string | null | undefined): string | null {
    return value?.match(/^\d{4}-\d{2}-\d{2}/)?.[0] ?? null;
  }

  private context(reason: string): MutationContext {
    return { source: PLUGIN_SOURCE, correlationId: crypto.randomUUID(), reason };
  }

  private completedStatuses(api: TaskNotesApi): Set<string> {
    const statuses = api.catalog?.statuses() ?? [];
    return new Set(statuses
      .filter((status) => status.isCompleted === true || status.completed === true)
      .map((status) => status.value ?? status.id ?? status.name)
      .filter((value): value is string => Boolean(value)));
  }

  private installKanbanObserver(): void {
    this.cardObserver = new MutationObserver((mutations) => {
      if (!this.settings.highlightProjectCards) return;
      for (const mutation of mutations) {
        mutation.addedNodes.forEach((node) => {
          if (!node.instanceOf(HTMLElement)) return;
          if (node.matches(".task-card")) this.styleProjectCard(node);
          node.querySelectorAll?.<HTMLElement>(".task-card").forEach((card) => this.styleProjectCard(card));
        });
      }
    });
    this.cardObserver.observe(document.body, { childList: true, subtree: true });
  }

  private styleProjectCard(card: HTMLElement): void {
    if (!this.settings.highlightProjectCards || !this.isInsideKanban(card)) {
      card.removeClass("tasknotes-pm-project-card");
      card.style.removeProperty("--tasknotes-pm-project-color");
      return;
    }
    const path = this.pathForCard(card);
    const color = path ? this.projectColors.get(path) : undefined;
    card.toggleClass("tasknotes-pm-project-card", color !== undefined);
    if (color === undefined) card.style.removeProperty("--tasknotes-pm-project-color");
    else card.style.setProperty("--tasknotes-pm-project-color", color);
  }

  private isInsideKanban(card: HTMLElement): boolean {
    for (let element: HTMLElement | null = card; element; element = element.parentElement) {
      if (typeof element.className === "string" && /kanban/i.test(element.className)) return true;
      if (element.getAttribute("data-view-type") === "tasknotesKanban") return true;
    }
    return false;
  }

  private pathForCard(card: HTMLElement): string | null {
    const direct = card.getAttribute("data-task-path") ?? card.getAttribute("data-path") ?? card.getAttribute("data-file-path");
    if (direct) return direct;
    const fileName = card.textContent?.match(/file\s*name:\s*(.+?\.md)(?:\s|$)/i)?.[1];
    if (fileName) return this.app.metadataCache.getFirstLinkpathDest(fileName, "")?.path ?? null;
    const link = card.querySelector<HTMLElement>("[data-href], a.internal-link");
    const href = link?.getAttribute("data-href") ?? link?.getAttribute("href");
    if (!href) return null;
    return this.app.metadataCache.getFirstLinkpathDest(href, "")?.path ?? null;
  }

  private errorMessage(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
  }
}

class EmptyResult extends Error {}
class ApiUnavailableError extends Error {}
