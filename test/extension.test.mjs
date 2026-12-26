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
function loadExtension({ tabs, cookies = [], customBlocklist = [], scripting = stub() }) {
  const removed = [];
  const captured = [];
  const sent = [];
  const commands = [];
  let nextId = 900;
  const chrome = stub({
    runtime: stub({ lastError: undefined, connectNative: () => stub({ postMessage: m => sent.push(m) }) }),
    storage: stub({
      local: stub({ get: async () => ({ customBlocklist }) }),
      session: stub({ get: async () => ({ savedAgentWindowId: 1, agentWindowIds: [1] }), set: async () => {} }),
    }),
    scripting,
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
      sendCommand: (_t, method, p, cb) => (commands.push({ method, ...p }), cb)(method.endsWith("Cookies") ? { cookies } : {}),
    }),
  });
  const context = vm.createContext({
    chrome, console: { log() {}, warn() {}, error() {} }, setTimeout, clearTimeout, setInterval: () => 0, clearInterval() {},
    URL, Blob, btoa, atob, fetch: async () => ({}), self: {}, navigator: {}, crypto,
  });
  vm.runInContext(SOURCE, context);
  vm.runInContext("nativePort = { postMessage: m => __sent(m) }", Object.assign(context, { __sent: m => sent.push(m) }));
  return {
    removed, captured, commands,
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

test("keyboard sends real key input to visible tabs", async () => {
  const ext = loadExtension({ tabs: [ok], scripting: { executeScript: async () => [{ result: { success: true, visible: true } }] } });
  const keys = () => ext.commands.splice(0).filter(c => c.method === "Input.dispatchKeyEvent");
  await ext.call("keyboard", { tabId: 1, key: "Enter" });
  const [down, up] = keys();
  assert.equal(down.type, "keyDown");
  assert.equal(down.text, "\r");
  assert.equal(down.windowsVirtualKeyCode, 13);
  assert.equal(up.type, "keyUp");
  await ext.call("keyboard", { tabId: 1, key: "a", modifiers: ["ctrl"] });
  const [all] = keys();
  assert.deepEqual([all.type, all.modifiers, all.text, [...all.commands]], ["rawKeyDown", 2, undefined, ["selectAll"]]);
});

test("keyboard Enter submits the form in a hidden tab, unless the page handles the key", async () => {
  for (const prevented of [false, true]) {
    let clicks = 0;
    const events = [];
    const button = { tagName: "BUTTON", type: "submit", click: () => clicks++ };
    const input = {
      tagName: "INPUT", form: { getAttribute: () => null, elements: [button] }, focus() {},
      dispatchEvent: (e) => { events.push(`${e.type}:${e.keyCode}`); return !(prevented && e.type === "keydown"); },
    };
    const page = vm.createContext({
      document: { visibilityState: "hidden", activeElement: input, querySelector: () => input },
      KeyboardEvent: class { constructor(type, init) { Object.assign(this, init, { type }); } },
    });
    const executeScript = async ({ func, args }) =>
      [{ result: vm.runInContext(`(${func})(...${JSON.stringify(args)})`, page) }];
    const ext = loadExtension({ tabs: [ok], scripting: { executeScript } });
    await ext.call("keyboard", { tabId: 1, key: "Enter", selector: "#q" });
    assert.equal(clicks, prevented ? 0 : 1);
    assert.deepEqual(events, prevented ? ["keydown:13", "keyup:13"] : ["keydown:13", "keypress:13", "keyup:13"]);
    assert.ok(!ext.commands.some(c => c.method === "Input.dispatchKeyEvent"));
  }
});

test("snapshot lists a text field however deep it is", async () => {
  const el = (tagName, children = []) => {
    const e = { tagName, children, id: "", innerText: "", getAttribute: () => null, setAttribute() {}, getBoundingClientRect: () => ({ width: 9, height: 9 }) };
    for (const c of children) c.parentElement = e;
    return e;
  };
  const input = Object.assign(el("INPUT"), { id: "q", type: "text", value: "" });
  let body = el("DIV", [input, el("A")]);
  for (let i = 0; i < 15; i++) body = el("DIV", [body]);
  const page = vm.createContext({
    document: { body, title: "t", querySelectorAll: (s) => s.startsWith("input") ? [input] : [] },
    CSS: { escape: x => x },
  });
  vm.runInContext("window = { location: { href: 'https://example.com/' }, getComputedStyle: () => ({}) }", page);
  const executeScript = async ({ func }) => [{ result: vm.runInContext(`(${func})()`, page) }];
  const ext = loadExtension({ tabs: [ok], scripting: { executeScript } });
  const { nodes } = JSON.parse(await ext.call("snapshot", { tabId: 1 }));
  assert.deepEqual(nodes.map(n => n.selector), ["#q"]);
});
