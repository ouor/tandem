import test from "node:test";
import assert from "node:assert/strict";
import { startHost, startServer } from "./helpers.mjs";

/** Fake extension that hands out tab ids 101, 102, … */
function tabs() {
  let next = 100;
  return (tool) => (tool === "new_tab" ? JSON.stringify({ tabId: ++next }) : "ok");
}

// Tools whose optional tabId does not fall back to a tab: omitting it means something else.
const NO_DEFAULT_TAB = new Set(["browser_invalidate_cache"]);
// Actions of multi-action tools that work on a tab
const TAB_ACTION = { browser_storage: "inspect_page", browser_inspect: "dom", browser_watch_page: "start" };

test("tabIds of another session are rejected", async (t) => {
  const host = await startHost(t, tabs());
  const a = await host.connect("a");
  const b = await host.connect("b");
  await a.call("open_tab", { url: "https://example.com" }); // 101
  const before = host.forwarded.length;

  for (const [tool, args] of [
    ["batch_execute", { tabIds: [500, 101], code: "1" }],
    ["batch_execute", { tabIds: ["101"], code: "1" }],
    ["tab_group", { action: "create", tabIds: [101] }],
    ["tab_group", { action: "move", tabIds: [101], groupId: 1 }],
    ["deduplicate_tabs", { tabIds: [101], dryRun: false, close: true }],
    ["session", { action: "save", tabIds: [101] }],
  ]) {
    await assert.rejects(b.call(tool, args), /owned by another session/, `${tool} ${JSON.stringify(args)}`);
  }
  assert.equal(host.forwarded.length, before, "nothing may reach the extension");

  assert.equal(await a.call("batch_execute", { tabIds: [101], code: "1" }), "ok");
  assert.equal(await b.call("batch_execute", { tabIds: [500], code: "1" }), "ok", "unclaimed tabs stay usable");
});

test("tools that pick tabs themselves are told which ones other sessions own", async (t) => {
  const host = await startHost(t, tabs());
  const a = await host.connect("a");
  const b = await host.connect("b");
  await a.call("open_tab", { url: "https://example.com" }); // 101
  for (const [tool, args] of [["deduplicate_tabs", {}], ["open_tab", { url: "https://example.org" }], ["new_tab", {}]]) {
    await b.call(tool, { ...args, protectedTabIds: [] });
    assert.deepEqual(host.forwarded.at(-1).args.protectedTabIds, [101], tool);
  }
});

test("every tool with an optional tabId falls back to the session's own tab", { timeout: 60_000 }, async (t) => {
  const { rpc } = await startServer(t, () => "ok");
  const { result } = await rpc("tools/list", {});
  const names = result.tools
    .filter(x => x.inputSchema.properties?.tabId && !x.inputSchema.required?.includes("tabId") && !NO_DEFAULT_TAB.has(x.name))
    .map(x => x.name);
  assert.ok(names.length > 20);

  const host = await startHost(t, tabs());
  const a = await host.connect("a");
  const b = await host.connect("b");
  await a.call("open_tab", {}); // 101
  await b.call("open_tab", {}); // 102
  for (const name of names) {
    const tool = name === "browser_execute" ? "execute_script" : name.replace("browser_", "");
    const args = TAB_ACTION[name] ? { action: TAB_ACTION[name] } : {};
    await a.call(tool, args);
    assert.equal(host.forwarded.at(-1).args.tabId, 101, `${name} for session a`);
    await b.call(tool, args);
    assert.equal(host.forwarded.at(-1).args.tabId, 102, `${name} for session b`);
  }
});

test("actions that need no tab do not open one", async (t) => {
  const host = await startHost(t, tabs());
  const a = await host.connect("a");
  for (const [tool, args] of [["storage", {}], ["inspect", { action: "version" }], ["watch_page", {}], ["get_tabs", {}], ["invalidate_cache", {}]]) {
    await a.call(tool, args);
  }
  assert.ok(!host.forwarded.some(f => f.tool === "new_tab"));
});

test("parallel first calls share one new tab", async (t) => {
  const host = await startHost(t, tabs());
  const a = await host.connect("a");
  await Promise.all([a.call("read"), a.call("page_text"), a.call("snapshot")]);
  assert.equal(host.forwarded.filter(f => f.tool === "new_tab").length, 1);
});

test("a default tab closed by the user is replaced on the next call", async (t) => {
  const open = tabs();
  const host = await startHost(t, (tool, args) => {
    if (args.tabId === 101) throw new Error("No tab with id: 101.");
    return open(tool);
  });
  const a = await host.connect("a");
  await assert.rejects(a.call("read"), /No tab with id/);
  assert.equal(await a.call("read"), "ok");
  assert.equal(host.forwarded.at(-1).args.tabId, 102);
});

test("a malformed tabId is refused instead of falling back to some tab", async (t) => {
  const host = await startHost(t, tabs());
  const a = await host.connect("a");
  for (const tabId of [0, -1, 1.5, "abc", {}]) {
    await assert.rejects(a.call("read", { tabId }), /positive integer/);
  }
  await a.call("read", { tabId: "7" });
  assert.equal(host.forwarded.at(-1).args.tabId, 7);
});
