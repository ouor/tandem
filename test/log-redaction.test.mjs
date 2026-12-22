import test from "node:test";
import assert from "node:assert/strict";
import { startHost } from "./helpers.mjs";

test("host.log keeps no secrets from arguments, results or broken messages", async (t) => {
  const host = await startHost(t, (tool) => {
    if (tool === "navigate") throw new Error('Blocked: "https://site.test/cb?token=SECRET-err" is on the blocklist');
    return "SECRET-result"; // short results used to be logged in full
  });
  const a = await host.connect("a");
  await a.call("cookies", { tabId: 1, action: "set", name: "sid", value: "SECRET-cookie", url: "https://site.test/" });
  await a.call("cookies", { tabId: 1, action: "set", name: "pin", value: 86428642 });
  await a.call("cookies", { tabId: 1, action: "get", urls: ["https://site.test/?k=SECRET-urls"] });
  await a.call("inject_script", { tabId: 1, script: "x='SECRET-script'" });
  await a.call("execute_script", { tabId: 1, code: "'SECRET-code'" });
  await a.call("type", { tabId: 1, selector: "#login", text: "SECRET-text" });
  await a.call("dialog_handle", { tabId: 1, promptText: "SECRET-prompt" });
  await a.call("some_future_tool", { tabId: 1, brandNewField: "SECRET-new", nested: { deep: ["SECRET-deep"] } });
  await a.call("open_batch", { urls: ["https://u:SECRET-pw@site.test/#SECRET-hash", "data:text/html,SECRET-data"] });
  await assert.rejects(a.call("navigate", { tabId: 1, url: "https://site.test/cb?token=SECRET-query" }));
  a.sendRaw("SECRET-broken\n");
  await a.call("get_tabs"); // the broken line has been handled once this returns

  const log = host.log();
  assert.doesNotMatch(log, /SECRET|86428642/);
  // …and it is still useful for debugging
  assert.match(log, /"tool":"cookies"/);
  assert.match(log, /"action":"set"/);
  assert.match(log, /"selector":"#login"/);
  assert.match(log, /https:\/\/site\.test\/cb/);
  assert.match(log, /Failed to parse MCP message/);
});
