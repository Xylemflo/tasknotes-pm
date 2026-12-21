# Tasknotes-PM 0.2.8

Release date: Unreleased

## Changed

- The Gantt chart now displays only root projects as sections. Nested projects remain nested in their root project's task hierarchy instead of being shown a second time as separate sections.
- Children inherit tags from every direct and indirect parent while retaining any tags already applied to the child.
- Adds an offline Release notes section to the plugin settings, with the latest entry expanded by default.

## Added

- Incomplete Gantt tasks now show an alert triangle after their name when action is needed:
  - Yellow when the remaining time until the visible due date is shorter than the task duration.
  - Red when the visible due date is before today.
- Date-only due values are evaluated at 23:59 local time for the yellow at-risk calculation.
