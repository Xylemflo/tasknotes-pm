import { ItemView, WorkspaceLeaf, setIcon } from "obsidian";
import type TasknotesPmPlugin from "./main";
import { SUMMARY_CATEGORIES } from "./project-summary";

export const SUMMARY_VIEW_TYPE = "tasknotes-pm-project-summary";
const COLORS = ["#e05252", "#e6b83e", "#658de0", "#39a679"];

export class ProjectSummaryView extends ItemView {
  constructor(leaf: WorkspaceLeaf, private readonly plugin: TasknotesPmPlugin) { super(leaf); }
  getViewType(): string { return SUMMARY_VIEW_TYPE; }
  getDisplayText(): string { return "Project Summary Report"; }
  getIcon(): string { return "chart-pie"; }
  async onOpen(): Promise<void> { await this.render(); }

  async render(): Promise<void> {
    const el = this.contentEl;
    el.empty();
    el.addClass("tasknotes-pm-summary");
    const header = el.createDiv({ cls: "tasknotes-pm-summary-header" });
    header.createEl("h2", { text: "Project Summary Report" });
    const refresh = header.createEl("button", { attr: { "aria-label": "Refresh report" } });
    setIcon(refresh, "refresh-cw");
    refresh.onclick = () => void this.render();
    try {
      const rows = await this.plugin.getProjectSummary();
      const counts = SUMMARY_CATEGORIES.map(category => rows.filter(row => row.category === category).length);
      const chart = el.createDiv({ cls: "tasknotes-pm-summary-chart" });
      let cursor = 0;
      const segments = counts.map((count, i) => {
        const start = cursor;
        cursor += rows.length ? count / rows.length * 100 : 0;
        return `${COLORS[i]} ${start}% ${cursor}%`;
      });
      const pie = chart.createDiv({ cls: "tasknotes-pm-summary-pie" });
      pie.style.background = rows.length ? `conic-gradient(${segments.join(",")})` : "var(--background-modifier-border)";
      pie.setAttribute("role", "img");
      pie.setAttribute("aria-label", "Project task category distribution");
      const legend = chart.createDiv();
      SUMMARY_CATEGORIES.forEach((category, i) => {
        const percent = rows.length ? counts[i] / rows.length * 100 : 0;
        const item = legend.createDiv();
        const swatch = item.createSpan({ cls: "tasknotes-pm-summary-swatch" });
        swatch.style.backgroundColor = COLORS[i];
        item.createSpan({ text: `${category}: ${percent.toFixed(1)}% (${counts[i]})` });
      });
      const columns = el.createDiv({ cls: "tasknotes-pm-summary-columns" });
      SUMMARY_CATEGORIES.forEach((category, i) => {
        const column = columns.createDiv();
        const heading = column.createEl("h3", { text: category });
        heading.style.color = COLORS[i];
        const matching = rows.filter(row => row.category === category);
        if (!matching.length) column.createDiv({ text: "None" });
        for (const row of matching) {
          const entry = column.createDiv({ cls: "tasknotes-pm-summary-task" });
          const link = entry.createEl("a", { text: row.name, cls: "internal-link" });
          link.onclick = () => this.plugin.openSummaryTask(row.path);
          entry.createEl("small", { text: row.detail });
        }
      });
    } catch (error) {
      el.createDiv({ text: `Unable to load report: ${this.plugin.describeError(error)}` });
    }
  }
}
