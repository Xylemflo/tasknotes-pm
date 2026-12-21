import { ItemView, WorkspaceLeaf, setIcon } from "obsidian";
import type TasknotesPmPlugin from "./main";
import type { GanttProject, GanttTask } from "./types";

export const GANTT_VIEW_TYPE = "tasknotes-pm-gantt";
const DAY_MS = 24 * 60 * 60 * 1000;
const WEEK_MS = 7 * DAY_MS;
const CURRENT_DATE_COLOR = "#FFD400";

type GanttScrollbars = {
  horizontal: { track: HTMLElement; thumb: HTMLElement };
  vertical: { track: HTMLElement; thumb: HTMLElement };
};

export class TasknotesPmGanttView extends ItemView {
  private selectedProject = "all";
  private zoom = 1;
  private resizeObserver: ResizeObserver | null = null;

  constructor(leaf: WorkspaceLeaf, private readonly plugin: TasknotesPmPlugin) {
    super(leaf);
  }

  getViewType(): string {
    return GANTT_VIEW_TYPE;
  }

  getDisplayText(): string {
    return "Tasknotes-PM Gantt";
  }

  getIcon(): string {
    return "chart-gantt";
  }

  async onOpen(): Promise<void> {
    this.zoom = 1;
    await this.render();
  }

  async onClose(): Promise<void> {
    this.resizeObserver?.disconnect();
    this.resizeObserver = null;
  }

  async render(): Promise<void> {
    const content = this.contentEl;
    content.empty();
    content.addClass("tasknotes-pm-gantt-view");

    const toolbar = content.createDiv({ cls: "tasknotes-pm-gantt-toolbar" });
    toolbar.createEl("h2", { text: "Project timeline" });
    const controls = toolbar.createDiv({ cls: "tasknotes-pm-gantt-controls" });
    const select = controls.createEl("select", { attr: { "aria-label": "Choose project" } });
    const zoomOut = controls.createEl("button", { text: "−", attr: { "aria-label": "Zoom out" } });
    const fitButton = controls.createEl("button", { text: "Fit", attr: { "aria-label": "Fit full timeline" } });
    const zoomIn = controls.createEl("button", { text: "+", attr: { "aria-label": "Zoom in" } });
    const refreshButton = controls.createEl("button", { attr: { "aria-label": "Refresh Gantt chart" } });
    setIcon(refreshButton, "refresh-cw");

    let projects: GanttProject[];
    try {
      projects = await this.plugin.getGanttProjects();
    } catch (error) {
      content.createDiv({ cls: "tasknotes-pm-gantt-empty", text: `Unable to load projects: ${this.plugin.describeError(error)}` });
      return;
    }

    select.createEl("option", { text: "All open projects", value: "all" });
    for (const project of projects) select.createEl("option", { text: project.name, value: project.path });
    if (this.selectedProject !== "all" && !projects.some((project) => project.path === this.selectedProject)) {
      this.selectedProject = "all";
    }
    select.value = this.selectedProject;
    select.addEventListener("change", () => {
      this.selectedProject = select.value;
      this.zoom = 1;
      this.drawProjects(chart, projects, viewport.clientWidth);
    });
    zoomOut.addEventListener("click", () => {
      this.zoom = Math.max(1, this.zoom / 1.25);
      this.drawProjects(chart, projects, viewport.clientWidth);
    });
    fitButton.addEventListener("click", () => {
      this.zoom = 1;
      this.drawProjects(chart, projects, viewport.clientWidth);
    });
    zoomIn.addEventListener("click", () => {
      this.zoom = Math.min(4, this.zoom * 1.25);
      this.drawProjects(chart, projects, viewport.clientWidth);
    });
    refreshButton.addEventListener("click", () => void this.render());

    const frame = content.createDiv({ cls: "tasknotes-pm-gantt-frame" });
    const viewport = frame.createDiv({ cls: "tasknotes-pm-gantt-scroll" });
    const chart = viewport.createDiv({ cls: "tasknotes-pm-gantt-chart" });
    const scrollbars = this.createScrollbars(frame, viewport);
    this.resizeObserver?.disconnect();
    this.resizeObserver = new ResizeObserver(() => {
      this.drawProjects(chart, projects, viewport.clientWidth);
      this.updateScrollbars(viewport, scrollbars);
    });
    this.resizeObserver.observe(viewport);
    viewport.addEventListener("scroll", () => this.updateScrollbars(viewport, scrollbars), { passive: true });
    this.drawProjects(chart, projects, viewport.clientWidth);
    this.updateScrollbars(viewport, scrollbars);
  }

  private drawProjects(chart: HTMLElement, projects: GanttProject[], viewportWidth: number): void {
    chart.empty();
    const visible = this.selectedProject === "all"
      ? projects
      : projects.filter((project) => project.path === this.selectedProject);
    if (!visible.length) {
      chart.createDiv({ cls: "tasknotes-pm-gantt-empty", text: "No open projects with scheduled children." });
      return;
    }

    const tasks = visible.flatMap((project) => project.tasks);
    const earliest = Math.min(...tasks.map((task) => task.startMs));
    const latest = Math.max(...tasks.map((task) => task.endMs));
    const currentDate = new Date();
    currentDate.setHours(0, 0, 0, 0);
    const currentDateMs = currentDate.getTime();
    const min = this.startOfWeek(Math.min(earliest, currentDateMs));
    const weekCount = Math.max(1, Math.ceil((Math.max(latest, currentDateMs) - min) / WEEK_MS));
    const range = weekCount * WEEK_MS;
    const minLabelWidth = Math.min(80, Math.floor(viewportWidth * 0.35));
    const labelWidth = Math.min(280, Math.max(1, minLabelWidth, Math.round(viewportWidth * 0.24)));
    const fittedTimelineWidth = Math.max(1, viewportWidth - labelWidth - 2);
    const timelineWidth = fittedTimelineWidth * this.zoom;
    chart.style.setProperty("--tasknotes-pm-gantt-label-width", `${labelWidth}px`);
    chart.style.setProperty("--tasknotes-pm-gantt-week-count", String(weekCount));
    chart.style.setProperty("--tasknotes-pm-gantt-timeline-width", `${timelineWidth}px`);
    chart.style.width = `${labelWidth + timelineWidth}px`;
    const pixelsPerWeek = timelineWidth / weekCount;
    let labelStride = Math.max(1, Math.ceil(70 / Math.max(1, pixelsPerWeek)));
    // Keep the final date tick from colliding with the prior label in narrow panes (2026-11-28).
    while (
      labelStride < weekCount
      && weekCount % labelStride !== 0
      && (weekCount % labelStride) * pixelsPerWeek < 70
    ) {
      labelStride++;
    }
    const finalLabelGap = (weekCount % labelStride) * pixelsPerWeek;
    const showEndLabel = finalLabelGap === 0 || finalLabelGap >= 70;
    this.drawAxis(chart, min, range, weekCount, labelStride, showEndLabel);

    for (const project of visible) {
      const section = chart.createDiv({ cls: "tasknotes-pm-gantt-project" });
      const heading = section.createDiv({ cls: "tasknotes-pm-gantt-project-heading" });
      const headingLabel = heading.createDiv({ cls: "tasknotes-pm-gantt-project-label" });
      const swatch = headingLabel.createSpan({ cls: "tasknotes-pm-gantt-swatch" });
      swatch.style.setProperty("--tasknotes-pm-project-color", project.color);
      this.createTaskLink(headingLabel, project.path, project.name, "tasknotes-pm-gantt-project-link");
      heading.createDiv({ cls: "tasknotes-pm-gantt-project-track" });
      for (const task of project.tasks) this.drawTask(section, task, min, range);
    }

    const axis = chart.querySelector<HTMLElement>(".tasknotes-pm-gantt-axis");
    if (currentDateMs >= min && currentDateMs <= min + range) {
      const marker = chart.createDiv({
        cls: "tasknotes-pm-gantt-current-date-line",
        attr: {
          "aria-label": `Current date: ${this.dateText(currentDateMs)}`,
          title: `Current date: ${this.dateText(currentDateMs)}`,
        },
      });
      marker.style.left = `${labelWidth + ((currentDateMs - min) / range) * timelineWidth}px`;
      marker.style.top = `${axis?.offsetHeight ?? 0}px`;
      marker.style.setProperty("--tasknotes-pm-gantt-current-date-color", CURRENT_DATE_COLOR);
    }
  }

  private createScrollbars(frame: HTMLElement, viewport: HTMLElement): GanttScrollbars {
    const horizontalTrack = frame.createDiv({
      cls: "tasknotes-pm-gantt-scrollbar is-horizontal",
      attr: { role: "scrollbar", "aria-label": "Timeline horizontal scrollbar", "aria-orientation": "horizontal", tabindex: "0" },
    });
    const horizontalThumb = horizontalTrack.createDiv({ cls: "tasknotes-pm-gantt-scrollbar-thumb" });
    const verticalTrack = frame.createDiv({
      cls: "tasknotes-pm-gantt-scrollbar is-vertical",
      attr: { role: "scrollbar", "aria-label": "Timeline vertical scrollbar", "aria-orientation": "vertical", tabindex: "0" },
    });
    const verticalThumb = verticalTrack.createDiv({ cls: "tasknotes-pm-gantt-scrollbar-thumb" });
    const controls = {
      horizontal: { track: horizontalTrack, thumb: horizontalThumb },
      vertical: { track: verticalTrack, thumb: verticalThumb },
    };
    this.bindScrollbar(viewport, controls.horizontal, "horizontal");
    this.bindScrollbar(viewport, controls.vertical, "vertical");
    return controls;
  }

  private bindScrollbar(
    viewport: HTMLElement,
    control: { track: HTMLElement; thumb: HTMLElement },
    axis: "horizontal" | "vertical",
  ): void {
    const isHorizontal = axis === "horizontal";
    const read = () => isHorizontal ? viewport.scrollLeft : viewport.scrollTop;
    const write = (value: number) => {
      if (isHorizontal) viewport.scrollLeft = value;
      else viewport.scrollTop = value;
    };
    const maximum = () => Math.max(0, isHorizontal
      ? viewport.scrollWidth - viewport.clientWidth
      : viewport.scrollHeight - viewport.clientHeight);

    control.track.addEventListener("pointerdown", (event) => {
      if (event.target === control.thumb) return;
      const rect = control.track.getBoundingClientRect();
      const fraction = isHorizontal
        ? (event.clientX - rect.left) / Math.max(1, rect.width)
        : (event.clientY - rect.top) / Math.max(1, rect.height);
      write(Math.max(0, Math.min(1, fraction)) * maximum());
    });
    control.thumb.addEventListener("pointerdown", (event) => {
      event.preventDefault();
      const startPointer = isHorizontal ? event.clientX : event.clientY;
      const startScroll = read();
      const travel = () => {
        const trackLength = isHorizontal ? control.track.clientWidth : control.track.clientHeight;
        const thumbLength = isHorizontal ? control.thumb.offsetWidth : control.thumb.offsetHeight;
        return Math.max(1, trackLength - thumbLength);
      };
      const move = (moveEvent: PointerEvent) => {
        const current = isHorizontal ? moveEvent.clientX : moveEvent.clientY;
        write(startScroll + ((current - startPointer) / travel()) * maximum());
      };
      const finish = () => {
        control.thumb.removeEventListener("pointermove", move);
        control.thumb.removeEventListener("pointerup", finish);
        control.thumb.removeEventListener("pointercancel", finish);
      };
      control.thumb.setPointerCapture(event.pointerId);
      control.thumb.addEventListener("pointermove", move);
      control.thumb.addEventListener("pointerup", finish);
      control.thumb.addEventListener("pointercancel", finish);
    });
    control.track.addEventListener("keydown", (event) => {
      const page = isHorizontal ? viewport.clientWidth : viewport.clientHeight;
      const backward = isHorizontal ? event.key === "ArrowLeft" : event.key === "ArrowUp";
      const forward = isHorizontal ? event.key === "ArrowRight" : event.key === "ArrowDown";
      if (backward) write(read() - 40);
      else if (forward) write(read() + 40);
      else if (event.key === "PageUp") write(read() - page);
      else if (event.key === "PageDown") write(read() + page);
      else if (event.key === "Home") write(0);
      else if (event.key === "End") write(maximum());
      else return;
      event.preventDefault();
    });
  }

  private updateScrollbars(viewport: HTMLElement, scrollbars: GanttScrollbars): void {
    const horizontal = viewport.scrollWidth > viewport.clientWidth + 1;
    const vertical = viewport.scrollHeight > viewport.clientHeight + 1;
    const frame = viewport.parentElement;
    frame?.toggleClass("has-horizontal-scrollbar", horizontal);
    frame?.toggleClass("has-vertical-scrollbar", vertical);
    this.updateScrollbar(viewport, scrollbars.horizontal, true, horizontal);
    this.updateScrollbar(viewport, scrollbars.vertical, false, vertical);
  }

  private updateScrollbar(
    viewport: HTMLElement,
    control: { track: HTMLElement; thumb: HTMLElement },
    horizontal: boolean,
    visible: boolean,
  ): void {
    control.track.toggleClass("is-visible", visible);
    if (!visible) return;
    const viewportLength = horizontal ? viewport.clientWidth : viewport.clientHeight;
    const contentLength = horizontal ? viewport.scrollWidth : viewport.scrollHeight;
    const trackLength = horizontal ? control.track.clientWidth : control.track.clientHeight;
    const thumbLength = Math.max(28, Math.min(trackLength, trackLength * viewportLength / contentLength));
    const maximum = Math.max(1, contentLength - viewportLength);
    const scroll = horizontal ? viewport.scrollLeft : viewport.scrollTop;
    const offset = (scroll / maximum) * Math.max(0, trackLength - thumbLength);
    if (horizontal) {
      control.thumb.style.width = `${thumbLength}px`;
      control.thumb.style.transform = `translateX(${offset}px)`;
    } else {
      control.thumb.style.height = `${thumbLength}px`;
      control.thumb.style.transform = `translateY(${offset}px)`;
    }
    control.track.setAttribute("aria-valuemin", "0");
    control.track.setAttribute("aria-valuemax", String(Math.round(maximum)));
    control.track.setAttribute("aria-valuenow", String(Math.round(scroll)));
  }

  private drawAxis(
    chart: HTMLElement,
    min: number,
    range: number,
    weekCount: number,
    labelStride: number,
    showEndLabel: boolean,
  ): void {
    const axis = chart.createDiv({ cls: "tasknotes-pm-gantt-axis" });
    axis.createDiv({ cls: "tasknotes-pm-gantt-axis-label", text: "Task" });
    const ticks = axis.createDiv({ cls: "tasknotes-pm-gantt-axis-ticks" });
    for (let index = 0; index <= weekCount; index++) {
      const date = new Date(min + index * WEEK_MS);
      const tick = ticks.createDiv({ cls: "tasknotes-pm-gantt-week-tick" });
      tick.style.left = `${(index / weekCount) * 100}%`;
      if (index % labelStride === 0 || (index === weekCount && showEndLabel)) {
        const label = tick.createSpan({ text: date.toLocaleDateString(undefined, { month: "short", day: "numeric" }) });
        if (index === weekCount) label.addClass("is-end");
      }
    }
  }

  private drawTask(section: HTMLElement, task: GanttTask, min: number, range: number): void {
    const row = section.createDiv({ cls: "tasknotes-pm-gantt-row" });
    row.toggleClass("is-completed", task.isCompleted);
    const label = row.createDiv({ cls: "tasknotes-pm-gantt-label" });
    label.style.paddingInlineStart = `${8 + task.depth * 14}px`;
    if (task.isProject) label.addClass("is-project");
    const taskLink = this.createTaskLink(label, task.path, task.name, "tasknotes-pm-gantt-task-link");
    if (task.isCompleted) taskLink.addClass("is-completed");
    if (task.riskStatus) {
      const warning = label.createSpan({
        cls: `tasknotes-pm-gantt-risk is-${task.riskStatus}`,
        attr: {
          role: "img",
          "aria-label": task.riskStatus === "overdue" ? "Overdue" : "At risk",
          title: task.riskStatus === "overdue"
            ? "Overdue: the due date has passed"
            : "At risk: the remaining time is shorter than the task duration",
        },
      });
      setIcon(warning, "triangle-alert");
    }
    const track = row.createDiv({ cls: "tasknotes-pm-gantt-track" });
    const bar = this.createTaskLink(
      track,
      task.path,
      "",
      `tasknotes-pm-gantt-bar${task.isProject ? " is-project" : ""}${task.isCompleted ? " is-completed" : ""}`,
    );
    bar.style.left = `${Math.max(0, ((task.startMs - min) / range) * 100)}%`;
    bar.style.width = `${Math.max(0.8, ((task.endMs - task.startMs) / range) * 100)}%`;
    bar.style.setProperty("--tasknotes-pm-project-color", task.color);
    bar.setAttribute(
      "aria-label",
      `${task.name}${task.isCompleted ? " (completed)" : ""}${task.riskStatus ? ` (${task.riskStatus === "overdue" ? "overdue" : "at risk"})` : ""}: ${this.dateText(task.startMs)} to ${this.dateText(task.endMs)}`,
    );
    bar.setAttribute("data-tooltip-position", "top");
  }

  private createTaskLink(parent: HTMLElement, path: string, text: string, className: string): HTMLAnchorElement {
    const link = parent.createEl("a", {
      cls: className,
      text,
      attr: { href: path, "data-href": path },
    });
    link.addEventListener("click", (event) => {
      event.preventDefault();
      void this.app.workspace.openLinkText(path, "", event.metaKey || event.ctrlKey);
    });
    return link;
  }

  private startOfWeek(timestamp: number): number {
    const date = new Date(timestamp);
    date.setHours(0, 0, 0, 0);
    const daysSinceMonday = (date.getDay() + 6) % 7;
    date.setDate(date.getDate() - daysSinceMonday);
    return date.getTime();
  }

  private dateText(timestamp: number): string {
    return new Date(timestamp).toLocaleDateString(undefined, { year: "numeric", month: "short", day: "numeric" });
  }
}
