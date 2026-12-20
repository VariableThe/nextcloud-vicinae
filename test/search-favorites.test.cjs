const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const ts = require("typescript");
const { XMLParser, XMLValidator } = require("fast-xml-parser");

// Loads src/ modules as the bundle would, except that imports named in
// `overrides` are replaced. @vicinae/api only works inside the launcher, so it
// is always replaced, and fetch is mocked: nothing leaves the process.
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

// Renders a command: runs the extension's own components (Search, Item, ...)
// and returns the launcher elements they produce, in order.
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

// Opens a command with useQuery replaced by a stand-in that hands the
// fetcher to the test, so each request runs to completion, one at a time.
function openCommand(entry, preferences) {
  const api = fakeApi(preferences);
  let query = "";
  const react = { useState: (initial) => [query || initial, (next) => (query = next)], useCallback: (fn) => fn };
  const overrides = { "@vicinae/api": api, react };
  const load = createLoader(overrides);
  const state = { fetcher: null, data: null };
  overrides["../nextcloud"] = {
    ...load("nextcloud"),
    useQuery: (fetcher) => ((state.fetcher = fetcher), { data: state.data, isLoading: false }),
  };
  const Command = load(entry)[path.basename(entry)];
  return {
    api,
    root: () => Command(),
    async refresh() {
      Command();
      state.data = await state.fetcher(new AbortController().signal);
      return render(Command());
    },
  };
}

function mockFetch(t, body) {
  const requests = [];
  const original = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    requests.push({ url: String(url), method: init.method, body: init.body });
    return new Response(body, { status: 207, headers: { "Content-Type": "application/xml; charset=utf-8" } });
  };
  t.after(() => {
    globalThis.fetch = original;
  });
  return requests;
}

function multistatus(entries) {
  const responses = entries.map(
    ({ href, fileId, contentType }) => `
  <d:response>
    <d:href>${href}</d:href>
    <d:propstat>
      <d:prop><oc:fileid>${fileId}</oc:fileid><d:getcontenttype>${contentType}</d:getcontenttype><oc:size>2048</oc:size></d:prop>
      <d:status>HTTP/1.1 200 OK</d:status>
    </d:propstat>
  </d:response>`,
  );
  return `<?xml version="1.0"?>\n<d:multistatus xmlns:d="DAV:" xmlns:oc="http://owncloud.org/ns">${responses.join("")}\n</d:multistatus>`;
}

// Search shows an item's folder as its subtitle, Favorites as its accessory.
function rows(elements, api) {
  return elements
    .filter((element) => element.type === api.List.Item)
    .map((item) => ({
      title: item.props.title,
      folder: item.props.subtitle ?? item.props.accessories[0].text,
      url: render(item.props.actions).find((element) => element.type === api.Action.OpenInBrowser).props.url,
    }));
}

// Search for "Q&A" in scope "R&D" on a server installed under /nextcloud.
const subPathResults = multistatus([
  { href: "/nextcloud/remote.php/dav/files/alice/R%26D/Q%26A%20%231/Q%26A%20notes.txt", fileId: 11, contentType: "text/plain" },
  { href: "/nextcloud/remote.php/dav/files/alice/R%26D/Q%26A%20%231/", fileId: 12, contentType: "" },
]);

test("search sends well-formed XML for queries and scopes with markup characters", async (t) => {
  const requests = mockFetch(t, multistatus([]));
  const search = openCommand("search/Search", { hostname: "cloud.local", username: "alice", scope: "/R&D" });
  const parser = new XMLParser();

  for (const text of ["Q&A", "a<b", 'say "hi"', "100%"]) {
    search.root().props.onSearchTextChange(text);
    await search.refresh();
    const { body, method } = requests.at(-1);
    assert.equal(method, "SEARCH");
    assert.equal(XMLValidator.validate(body), true, `body for ${JSON.stringify(text)} is not well-formed XML`);
    const { "d:from": from, "d:where": where } = parser.parse(body)["d:searchrequest"]["d:basicsearch"];
    assert.equal(from["d:scope"]["d:href"], "/files/alice/R&D");
    assert.equal(where["d:like"]["d:literal"], `%${text.replace(/%/g, "\\%")}%`);
  }
});

test("search keeps the request for plain input unchanged", async (t) => {
  const requests = mockFetch(t, multistatus([]));
  const search = openCommand("search/Search", { hostname: "cloud.local", username: "alice" });

  search.root().props.onSearchTextChange("report");
  await search.refresh();
  assert.equal(requests[0].url, "https://cloud.local/remote.php/dav/");
  assert.match(requests[0].body, /<d:href>\/files\/alice\/<\/d:href>/);
  assert.match(requests[0].body, /<d:literal>%report%<\/d:literal>/);
});

test("search reads results from a sub-path install and links to their folders", async (t) => {
  const requests = mockFetch(t, subPathResults);
  const search = openCommand("search/Search", { hostname: "https://cloud.local/nextcloud/", username: "alice", scope: "R&D" });

  search.root().props.onSearchTextChange("Q&A");
  const results = rows(await search.refresh(), search.api);
  assert.equal(requests[0].url, "https://cloud.local/nextcloud/remote.php/dav/");
  assert.deepEqual(results, [
    {
      title: "Q&A notes.txt",
      folder: "/R&D/Q&A #1",
      url: "https://cloud.local/nextcloud/apps/files/?dir=%2FR%26D%2FQ%26A%20%231&openfile=11",
    },
    {
      title: "Q&A #1",
      folder: "/R&D",
      url: "https://cloud.local/nextcloud/apps/files/?dir=%2FR%26D%2FQ%26A%20%231%2F&view=files",
    },
  ]);
});

test("favorites requests the user's folder without encoding the username twice", async (t) => {
  const requests = mockFetch(t, multistatus([]));
  for (const [username, folder] of [
    ["alice", "alice"],
    ["alice@example.com", "alice%40example.com"],
    ["alice smith", "alice%20smith"],
  ]) {
    const favorites = openCommand("favorites/Favorites", { hostname: "cloud.local", username });
    await favorites.refresh();
    assert.equal(requests.at(-1).method, "REPORT");
    assert.equal(requests.at(-1).url, `https://cloud.local/remote.php/dav/files/${folder}`);
  }
});

test("favorites reads results from a sub-path install and links to their folders", async (t) => {
  const requests = mockFetch(t, subPathResults);
  const favorites = openCommand("favorites/Favorites", { hostname: "https://cloud.local/nextcloud", username: "alice" });

  const results = rows(await favorites.refresh(), favorites.api);
  assert.equal(requests[0].url, "https://cloud.local/nextcloud/remote.php/dav/files/alice");
  assert.deepEqual(results, [
    {
      title: "Q&A notes.txt",
      folder: "/R&D/Q&A #1",
      url: "https://cloud.local/nextcloud/apps/files/?dir=%2FR%26D%2FQ%26A%20%231&view=files",
    },
    {
      title: "Q&A #1",
      folder: "/R&D",
      url: "https://cloud.local/nextcloud/apps/files/?dir=%2FR%26D%2FQ%26A%20%231%2F&view=files",
    },
  ]);
});
