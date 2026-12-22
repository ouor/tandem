import test from "node:test";
import assert from "node:assert/strict";
import { startHost, startServer } from "./helpers.mjs";

const TEXT = "한글 응답 🙂 끝";

test("server.js decodes characters split across socket chunks", { timeout: 30_000 }, async (t) => {
  const { rpc } = await startServer(t, () => TEXT);
  const { result } = await rpc("tools/call", { name: "browser_page_text", arguments: { tabId: 1 } });
  assert.equal(result.content[0].text, TEXT);
});

test("host.js decodes characters split across socket chunks", { timeout: 30_000 }, async (t) => {
  const host = await startHost(t, () => "ok");
  const a = await host.connect("a");
  await a.call("type", { tabId: 1, text: TEXT }, { split: true });
  assert.equal(host.forwarded.at(-1).args.text, TEXT);
});
