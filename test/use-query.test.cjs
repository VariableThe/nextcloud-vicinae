const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const ts = require("typescript");

const source = fs.readFileSync(path.join(__dirname, "..", "src", "nextcloud.ts"), "utf8");
const compiled = ts.transpileModule(source, {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true },
}).outputText;

// Hosts one component in place of React. It keeps the parts of React's contract
// that useQuery relies on: hook state survives re-renders, state updaters apply
// in order, and when an effect's dependencies change, the old effect's cleanup
// and then the new effect run together, after the render.
function createHost() {
  const slots = [];
  let cursor = 0;
  let effects = [];
  const react = {
    useState(initial) {
      const slot = (slots[cursor++] ??= { value: initial });
      return [slot.value, (next) => (slot.value = typeof next === "function" ? next(slot.value) : next)];
    },
    useRef(initial) {
      return (slots[cursor++] ??= { current: initial });
    },
    useCallback(callback) {
      cursor++;
      return callback;
    },
    useEffect(effect, deps) {
      const index = cursor++;
      const previous = slots[index];
      if (previous && deps.every((dep, i) => Object.is(dep, previous.deps[i]))) return;
      effects.push(() => {
        previous?.cleanup?.();
        slots[index] = { deps, cleanup: effect() };
      });
    },
  };
  return {
    react,
    render(hook) {
      cursor = 0;
      const result = hook();
      const pending = effects;
      effects = [];
      for (const run of pending) run();
      return result;
    },
  };
}

function loadUseQuery() {
  const host = createHost();
  const toasts = [];
  const modules = {
    react: host.react,
    "@vicinae/api": { showToast: (options) => toasts.push(options), Toast: { Style: { Failure: "failure" } } },
    "fast-xml-parser": require("fast-xml-parser"),
    "./config": {},
  };
  const module = { exports: {} };
  new Function("exports", "module", "require", compiled)(module.exports, module, (id) => modules[id]);
  const { useQuery } = module.exports;
  return { toasts, render: (fetcher, deps) => host.render(() => useQuery(fetcher, deps)) };
}

// Requests settle when the test says so and, like fetch, reject with an
// AbortError as soon as their signal is aborted.
function createRequests() {
  const pending = new Map();
  return {
    fetcher: (name) => (signal) =>
      new Promise((resolve, reject) => {
        pending.set(name, { resolve, reject });
        signal.addEventListener("abort", () => reject(signal.reason));
      }),
    resolve: (name, value) => pending.get(name).resolve(value),
    reject: (name, error) => pending.get(name).reject(error),
  };
}

const settle = () => new Promise((resolve) => setImmediate(resolve));

test("a search stays loading when the request it replaced is aborted", async () => {
  const { render, toasts } = loadUseQuery();
  const requests = createRequests();
  const search = (query) => render(requests.fetcher(query), [query]);

  search("a");
  await settle();
  assert.deepEqual(search("a"), { isLoading: true, data: null });

  // The query changes while "a" is in flight: "a" is aborted and "ab" starts.
  search("ab");
  await settle();
  assert.deepEqual(search("ab"), { isLoading: true, data: null });

  requests.resolve("ab", ["ab.txt"]);
  await settle();
  assert.deepEqual(search("ab"), { isLoading: false, data: ["ab.txt"] });
  assert.equal(toasts.length, 0);
});

test("a failed request clears the loading state and shows one failure toast", async (t) => {
  t.mock.method(console, "error", () => {});
  const { render, toasts } = loadUseQuery();
  const requests = createRequests();
  const search = (query) => render(requests.fetcher(query), [query]);

  search("a");
  requests.reject("a", new Error("HTTP 500"));
  await settle();
  assert.deepEqual(search("a"), { isLoading: false, data: null });
  assert.deepEqual(toasts, [{ style: "failure", title: "API request failed", message: "Error: HTTP 500" }]);
});
