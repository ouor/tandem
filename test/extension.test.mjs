import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import vm from "node:vm";

const SOURCE = readFileSync(new URL("../extension/background.js", import.meta.url), "utf8");

/** Any chrome.* API not given in `overrides` is a harmless stub. */
function stub(overrides = {}) {
  return new Proxy(function () {}, {
    get: (_, key) => {
      if (key in overrides) return overrides[key];
      if (key === "then" || typeof key === "symbol") return undefined;
      return stub();
    },
    apply: () => Promise.resolve({}),
  });
}

/** Run background.js against fake tabs and cookies. */
function loadExtension({ tabs, cookies = [], customBlocklist = [] }) {
  const removed = [];
  const captured = [];
  const sent = [];
  let nextId = 900;
  const chrome = stub({
    runtime: stub({ lastError: undefined, connectNative: () => stub({ postMessage: m => sent.push(m) }) }),
    storage: stub({
      local: stub({ get: async () => ({ customBlocklist }) }),
      session: stub({ get: async () => ({ savedAgentWindowId: 1, agentWindowIds: [1] }), set: async () => {} }),
    }),
    windows: stub({ get: async (id) => ({ id }) }),
    tabs: stub({
      get: async (id) => {
        const tab = tabs.find(x => x.id === id);
        if (!tab) throw new Error(`No tab with id: ${id}.`);
        return tab;
      },
      query: async (q) => tabs.filter(x => (q.windowId == null || x.windowId === q.windowId) && (!q.active || x.active)),
      remove: async (ids) => {
        removed.push(...[ids].flat());
        for (const id of [ids].flat()) tabs.splice(tabs.findIndex(x => x.id === id), 1);
      },
      create: async (o) => { const tab = { id: ++nextId, ...o }; tabs.push(tab); return tab; },
      update: async (id, o) => Object.assign(tabs.find(x => x.id === id), o),
    }),
    pageCapture: stub({
      saveAsMHTML: ({ tabId }, cb) => { captured.push(tabId); cb(new Blob(["page"])); },
    }),
    debugger: stub({
      attach: (_t, _v, cb) => cb(),
      detach: (_t, cb) => cb?.(),
      sendCommand: (_t, method, _p, cb) => cb(method.endsWith("Cookies") ? { cookies } : {}),
    }),
  });
  const context = vm.createContext({
    chrome, console: { log() {}, warn() {}, error() {} }, setTimeout, clearTimeout, setInterval: () => 0, clearInterval() {},
    URL, Blob, btoa, atob, fetch: async () => ({}), self: {}, navigator: {}, crypto,
  });
  vm.runInContext(SOURCE, context);
  vm.runInContext("nativePort = { postMessage: m => __sent(m) }", Object.assign(context, { __sent: m => sent.push(m) }));
  return {
    removed, captured,
    async call(tool, args) {
      context.__request = { id: 1, tool, args };
      await vm.runInContext("handleToolRequest(__request)", context);
      const reply = sent.pop();
      if (reply.error) throw new Error(reply.error.content);
      return reply.result.content;
    },
  };
}

const ok = { id: 1, windowId: 1, active: true, url: "https://example.com/" };
const bank = { id: 2, windowId: 1, active: false, url: "https://www.mybank.com/account" };

test("save_mhtml and watch_page refuse blocked pages", async () => {
  const ext = loadExtension({ tabs: [ok, bank] });
  await assert.rejects(ext.call("save_mhtml", { tabId: 2 }), /Blocked/);
  assert.deepEqual(ext.captured, []);
  await assert.rejects(ext.call("watch_page", { action: "start", tabId: 2 }), /Blocked/);
  assert.match(await ext.call("save_mhtml", { tabId: 1 }), /multipart\/related/);
});

test("cookies get_all leaves out blocked sites", async () => {
  const cookie = (domain, path = "/") => ({ name: "n", value: "v", domain, path });
  const ext = loadExtension({
    tabs: [ok],
    customBlocklist: ["^http://intranet\\.test/"],
    cookies: [cookie("example.com"), cookie(".paypal.com"), cookie("mail.google.com"), cookie("github.com"), cookie("github.com", "/login"), cookie("intranet.test")],
  });
  const got = JSON.parse(await ext.call("cookies", { action: "get_all", tabId: 1 }));
  assert.deepEqual(got.map(c => c.domain + c.path), ["example.com/", "github.com/"]);
});

test("cookies actions refuse blocked target sites", async () => {
  const ext = loadExtension({ tabs: [ok] });
  for (const args of [
    { action: "get", url: "https://www.paypal.com/" },
    { action: "get", urls: ["https://example.com/", "https://www.paypal.com/"] },
    { action: "get_all", domain: "paypal.com" },
    { action: "set", name: "a", value: "b", domain: ".paypal.com" },
    { action: "set", name: "a", value: "b", url: "https://www.paypal.com/" },
    { action: "delete", name: "a", domain: "paypal.com" },
  ]) {
    await assert.rejects(ext.call("cookies", { tabId: 1, ...args }), /Blocked/, JSON.stringify(args));
  }
  assert.match(await ext.call("cookies", { action: "set", tabId: 1, name: "a", value: "b", domain: "example.com" }), /Set cookie/);
});

test("deduplicate_tabs keeps tabs owned by other sessions open", async () => {
  const dup = (id) => ({ ...ok, id, active: false, pinned: false });
  const ext = loadExtension({ tabs: [dup(1), dup(2), dup(3)] });
  const out = JSON.parse(await ext.call("deduplicate_tabs", { dryRun: false, close: true, protectedTabIds: [2] }));
  assert.deepEqual(ext.removed, [3]);
  assert.deepEqual(out.keptForOtherSessions, [2]);
});

test("new_tab neither reuses nor closes another session's blank tab", async () => {
  const blank = (id) => ({ id, windowId: 1, active: true, url: "about:blank" });
  const alone = loadExtension({ tabs: [blank(5)] });
  assert.notEqual(JSON.parse(await alone.call("new_tab", { protectedTabIds: [5] })).tabId, 5);
  assert.deepEqual(alone.removed, []);

  const mixed = loadExtension({ tabs: [blank(5), blank(6)] });
  await mixed.call("new_tab", { protectedTabIds: [5] });
  assert.deepEqual(mixed.removed, [6]);
});
