const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const ts = require("typescript");

// Loads src/ modules as the bundle would, except that imports named in
// `overrides` are replaced. @vicinae/api only works inside the launcher, so it
// is always replaced.
function createLoader(overrides) {
  const cache = new Map();
  const compilerOptions = {
    module: ts.ModuleKind.CommonJS,
    target: ts.ScriptTarget.ES2022,
    jsx: ts.JsxEmit.ReactJSX,
    esModuleInterop: true,
  };
  const resolve = (base) => [".ts", ".tsx"].map((ext) => base + ext).find((file) => fs.existsSync(file));
  const load = (file) => {
    if (!cache.has(file)) {
      const module = { exports: {} };
      cache.set(file, module);
      const { outputText } = ts.transpileModule(fs.readFileSync(file, "utf8"), { fileName: file, compilerOptions });
      const localRequire = (id) => {
        if (id in overrides) return overrides[id];
        return id.startsWith(".") ? load(resolve(path.resolve(path.dirname(file), id))) : require(id);
      };
      new Function("exports", "module", "require", outputText)(module.exports, module, localRequire);
    }
    return cache.get(file).exports;
  };
  return (entry) => load(resolve(path.join(__dirname, "..", "src", entry)));
}

function fakeApi(preferences) {
  const component = (name) => Object.assign(() => null, { launcher: name });
  return {
    List: Object.assign(component("List"), { Section: component("List.Section"), Item: component("List.Item") }),
    ActionPanel: Object.assign(component("ActionPanel"), { Section: component("ActionPanel.Section") }),
    Action: Object.assign(component("Action"), { OpenInBrowser: component("Action.OpenInBrowser") }),
    Icon: new Proxy({}, { get: (_, name) => String(name) }),
    Color: new Proxy({}, { get: (_, name) => String(name) }),
    getPreferenceValues: () => preferences,
    environment: {},
  };
}

// Runs the extension's own components (Stacks, Card) and returns the launcher
// elements they produce, in order.
function render(node, out = []) {
  if (Array.isArray(node)) {
    for (const child of node) render(child, out);
  } else if (node && typeof node === "object" && "type" in node && "props" in node) {
    if (typeof node.type === "function" && !node.type.launcher) return render(node.type(node.props), out);
    out.push(node);
    for (const value of Object.values(node.props)) render(value, out);
  }
  return out;
}

// `overdue` is what the Deck API sends: 0 due later, 1 due tomorrow, 2 due today, 3 past due.
function card(id, title, duedate, overdue) {
  return { id, title, description: "", labels: [], duedate, overdue };
}

function renderStacks(stacks) {
  const api = fakeApi({ hostname: "cloud.local" });
  const load = createLoader({ "@vicinae/api": api, "../hooks": { useStacks: () => ({ stacks, isLoading: false }) } });
  const elements = render(load("deck/components/Stacks").Stacks({ boardId: 7, boardName: "Board" }));
  return { api, elements };
}

test("only cards whose due date has passed are labelled overdue", (t) => {
  // A fixed clock keeps the relative texts independent of when the test runs.
  const now = Date.parse("2026-01-14T12:00:00Z");
  t.mock.timers.enable({ apis: ["Date"], now });
  const hoursFromNow = (hours) => new Date(now + hours * 60 * 60 * 1000).toISOString();
  const { api, elements } = renderStacks([
    {
      id: 1,
      title: "To do",
      cards: [
        card(11, "Due later today", hoursFromNow(3), 2),
        card(12, "Due tomorrow", hoursFromNow(30), 1),
        card(13, "Due in ten days", hoursFromNow(240), 0),
        card(14, "No due date", null, 0),
        card(15, "Due earlier today", hoursFromNow(-2), 2),
        card(16, "Five days late", hoursFromNow(-120), 3),
      ],
    },
  ]);

  const items = elements.filter((element) => element.type === api.List.Item);
  assert.deepEqual(
    items.map((item) => [item.props.title, item.props.accessories[0].text, item.props.icon.tintColor]),
    [
      ["Due later today", "Due in about 3 hours", undefined],
      ["Due tomorrow", "Due in 1 day", undefined],
      ["Due in ten days", "Due in 10 days", undefined],
      ["No due date", "", undefined],
      ["Due earlier today", "Overdue by about 2 hours", "Red"],
      ["Five days late", "Overdue by 5 days", "Red"],
    ],
  );
});

test("each stack header counts the cards in that stack", () => {
  const { api, elements } = renderStacks([
    { id: 1, title: "To do", cards: [card(11, "A", null, 0), card(12, "B", null, 0), card(13, "C", null, 0)] },
    { id: 2, title: "Doing", cards: [card(21, "D", null, 0)] },
    // The Deck API leaves out `cards` for an empty stack.
    { id: 3, title: "Done" },
    { id: 4, title: "Archive", cards: [card(41, "E", null, 0), card(42, "F", null, 0)] },
  ]);

  const sections = elements.filter((element) => element.type === api.List.Section);
  assert.deepEqual(
    sections.map((section) => [section.props.title, section.props.subtitle]),
    [
      ["To do", "3"],
      ["Doing", "1"],
      ["Done", "0"],
      ["Archive", "2"],
    ],
  );
});
