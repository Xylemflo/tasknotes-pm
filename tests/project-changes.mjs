import assert from "node:assert/strict";
import { test } from "node:test";
import { readFileSync, readdirSync } from "node:fs";
import { join, basename, resolve } from "node:path";
import { execFileSync } from "node:child_process";
import { build } from "esbuild";
import { classifyProjectTask, minimumBlockedDue } from "../src/project-summary.ts";

const bundle = await build({ entryPoints: ["src/main.ts"], bundle: true, platform: "node",
  format: "cjs", external: ["obsidian"], write: false });
class TFile { constructor(path) { this.path = path; } }
class Plugin { constructor(app) { this.app = app; } }
class ItemView {}
class PluginSettingTab {}
const obsidian = { TFile, Plugin, ItemView, PluginSettingTab, normalizePath: p => p };
const mod = { exports: {} };
new Function("require", "module", "exports", bundle.outputFiles[0].text)(
  name => { if (name === "obsidian") return obsidian; throw Error(name); }, mod, mod.exports);
const PluginClass = mod.exports.default;
const H = 3600000, D = 24 * H;
const state = (due, duration = 24) => ({
  durationHours: duration, completionMs: due, dueMs: due, hardDeadlineMs: null,
  isCompleted: false, isCompletedOrArchived: false
});
const summary = () => ({ cycles: [], unscheduled: [], errors: [], deadlineWarnings: [] });
const dep = path => ({ path, task: { path }, dependency: { uid: path, reltype: "FINISHTOSTART" } });

test("blocked dates extend only when required and use the latest blocker", () => {
  const plugin = new PluginClass({});
  const states = new Map([["a", state(10 * D)], ["b", state(12 * D)], ["c", state(11 * D, 12)]]);
  const deps = new Map([["c", [dep("a"), dep("b")]]]);
  const schedule = { forcedCompletions: new Map(), parentDeadlines: new Map() };
  assert.equal(plugin.calculateDates(states, new Map(), deps, schedule, summary()).get("c"), 13 * D + 12 * H);
  states.get("c").completionMs = 15 * D;
  assert.equal(plugin.calculateDates(states, new Map(), deps, schedule, summary()).get("c"), 15 * D);
  schedule.forcedCompletions.set("c", 11 * D);
  assert.equal(plugin.calculateDates(states, new Map(), deps, schedule, summary()).get("c"), 15 * D);
  schedule.forcedCompletions.set("c", 20 * D);
  assert.equal(plugin.calculateDates(states, new Map(), deps, schedule, summary()).get("c"), 15 * D);
  assert.equal(minimumBlockedDue(10 * D, 12), 11 * D + 12 * H);
});

test("classification is exclusive, with overdue before completed subtasks", () => {
  const classify = overrides => classifyProjectTask({
    completed: false, dueMs: 105 * H, durationHours: 10, children: [], ...overrides
  }, 100 * H, 96 * H);
  assert.equal(classify({ dueMs: 95 * H, children: [{ completed: true }] }), "Overdue");
  assert.equal(classify({ children: [{ completed: true }] }), "Subtasks complete");
  assert.equal(classify({ children: [{ completed: false }] }), "At risk");
  assert.equal(classify({ dueMs: 110 * H }), "On time");
});

test("nested parents receive warnings while root rollups do not", () => {
  const plugin = new PluginClass({});
  const past = Date.now() - 3 * D;
  plugin.taskName = path => path;
  plugin.projectColorFor = () => "#123456";
  const states = new Map(["root", "nested", "leaf"].map(p => [p, state(past)]));
  const children = new Map([["root", new Set(["nested"])], ["nested", new Set(["leaf"])]]);
  const rows = [];
  plugin.collectGanttTasks("root", "root", 0, states, children, rows, new Set());
  assert.deepEqual(rows.map(r => r.riskStatus), [null, "overdue", "overdue"]);
});

test("read-only report against a supplied test vault using a TaskNotes API adapter", { skip: !process.env.TEST_VAULT }, async () => {
  const vault = resolve(process.env.TEST_VAULT);
  const ruby = `require 'yaml'; require 'json'; require 'date'
  files = Dir.glob(File.join(ARGV[0], 'TaskNotes', '**', '*.md'))
  out = files.filter_map do |file|
    text = File.read(file)
    match = text.match(/\\A---\\s*\\n(.*?)\\n---(?:\\n|\\z)/m)
    next unless match
    begin
      fm = YAML.safe_load(match[1], permitted_classes: [Date, Time], aliases: true) || {}
      next unless fm.is_a?(Hash) && Array(fm['tags']).include?('task')
      [file.delete_prefix(ARGV[0] + '/'), fm]
    rescue Psych::Exception
      nil
    end
  end
  puts JSON.generate(out.to_h)`;
  // Ruby on macOS may predate filter_map and delete_prefix.
  const compatibleRuby = ruby.replace("files.filter_map do", "files.map do").replace("puts JSON.generate(out.to_h)", "puts JSON.generate(out.compact.to_h)");
  const front = JSON.parse(execFileSync("/usr/bin/ruby", ["-e", compatibleRuby, vault], { maxBuffer: 32 * 1024 * 1024 }));
  const paths = Object.keys(front);
  const byName = new Map();
  for (const path of paths) {
    const name = basename(path, ".md");
    if (!byName.has(name)) byName.set(name, []);
    byName.get(name).push(path);
  }
  const tasks = paths.map(path => ({ path, due: typeof front[path].due === "string" ? front[path].due : null,
    status: String(front[path].status ?? ""), completed: front[path].status === "completed",
    archived: front[path].archived === true }));
  const taskMap = new Map(tasks.map(t => [t.path, t]));
  const children = new Map();
  for (const path of paths) for (const project of Array.isArray(front[path].projects) ? front[path].projects : []) {
    if (typeof project !== "string") continue;
    const name = project.replace(/^\[\[/, "").replace(/\]\]$/, "").split("|")[0].split("#")[0];
    const target = taskMap.has(name + ".md") ? name + ".md" : byName.get(basename(name, ".md"))?.[0];
    if (!target || target === path) continue;
    children.set(target, [...(children.get(target) ?? []), taskMap.get(path)]);
  }
  const api = { apiVersion: 1, hasCapability: () => true, lifecycle: { ready: async () => {} },
    tasks: { list: async () => tasks }, catalog: { statuses: () => [{ value: "completed", completed: true }] },
    relationships: { subtasks: async path => children.get(path) ?? [] } };
  const app = { plugins: { getPlugin: () => ({ api }) },
    vault: { getAbstractFileByPath: path => new TFile(path) },
    metadataCache: { getFileCache: file => ({ frontmatter: front[file.path] }) } };
  const plugin = new PluginClass(app);
  const rows = await plugin.getProjectSummary();
  assert.ok(rows.length > 0);
  assert.equal(new Set(rows.map(r => r.path)).size, rows.length);
  const expected = new Set([...children.keys(), ...[...children.values()].flat().map(t => t.path)]);
  for (const row of rows) {
    assert.ok(expected.has(row.path));
    assert.equal(taskMap.get(row.path).completed, false);
    assert.equal(taskMap.get(row.path).archived, false);
  }
  assert.ok(rows.length < expected.size, "closed project tasks are excluded");
  const counts = Object.fromEntries(["Overdue", "At risk", "Subtasks complete", "On time"].map(c => [c, rows.filter(r => r.category === c).length]));
  assert.equal(Object.values(counts).reduce((a, b) => a + b, 0), rows.length);
  console.log(JSON.stringify({ tasksRead: tasks.length, projectTasks: rows.length, counts }));
});
