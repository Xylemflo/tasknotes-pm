export type ReleaseNote = {
  version: string;
  date: string;
  items: string[];
};

/** Keep this in the settings bundle so release history is available offline. */
export const RELEASE_NOTES: ReleaseNote[] = [
  {
    version: "0.2.10",
    date: "2027-01-01",
    items: [
      "Restores risk warnings for nested parents that are also child tasks.",
      "Enforces the one-day finish-to-start gap plus successor duration while preserving compliant due dates.",
      "Adds a Project Summary Report with a larger category chart and matching column headings, excluding closed and archived tasks.",
    ],
  },
  {
    version: "0.2.9",
    date: "2026-12-21",
    items: [
      "Gantt at-risk and overdue warnings now appear only on relevant child tasks, not calculated parent/project rows.",
      "Release notes now record the publication date for every release.",
    ],
  },
  {
    version: "0.2.8",
    date: "2026-12-21",
    items: [
      "Nested projects appear only inside their root project in the Gantt view.",
      "Child tasks inherit every parent and ancestor tag while keeping their own tags.",
      "Adds an in-settings release notes view.",
      "Gantt labels show a yellow triangle when remaining time is shorter than duration, and a red triangle when an incomplete task is overdue.",
    ],
  },
  {
    version: "0.2.7",
    date: "2026-12-01",
    items: ["Completed task names retain their strikethrough in the Gantt view."],
  },
  {
    version: "0.2.6",
    date: "2026-12-01",
    items: [
      "Nested Gantt bars use their root project color.",
      "Completed tasks use white Gantt bars and strikethrough labels.",
      "Adds a yellow vertical marker for today.",
    ],
  },
  {
    version: "0.2.5",
    date: "2026-11-28",
    items: ["Improves Gantt fitting, scrolling, pinned columns, and date-label spacing."],
  },
  {
    version: "0.2.4",
    date: "2026-11-27",
    items: ["Improves Gantt view placement and adds searchable settings support."],
  },
  {
    version: "0.2.3",
    date: "2026-11-26",
    items: ["Refines active-child rollups, preserved parent dates, hard-deadline scheduling, and parent Gantt bars."],
  },
  {
    version: "0.2.2",
    date: "2026-11-26",
    items: ["Migrates project colors to the approved, stable, high-contrast palette."],
  },
  {
    version: "0.2.1",
    date: "2026-11-26",
    items: ["Restores persisted project colors after startup and when automatic updates are disabled."],
  },
  {
    version: "0.2.0",
    date: "2026-11-26",
    items: ["Introduces project rollups, hard deadlines, project colors, and the native Gantt view."],
  },
];
