import { spawn } from "node:child_process";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createConnection, createServer } from "node:net";
import { once } from "node:events";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomBytes } from "node:crypto";
import { fileURLToPath } from "node:url";

const SRC = fileURLToPath(new URL("../src/", import.meta.url));

/** A throwaway home directory and socket, so tests never touch ~/.tandem or a running host. */
function sandbox(t) {
  // Unix socket paths are capped near 108 bytes, so keep this short
  const home = mkdtempSync(join(process.platform === "win32" ? tmpdir() : "/tmp", "tdm-"));
  mkdirSync(join(home, ".tandem"));
  const socketPath = process.platform === "win32"
    ? `\\\\.\\pipe\\tandem-test-${randomBytes(6).toString("hex")}`
    : join(home, "s.sock");
  t.after(() => rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
  return { home, socketPath, env: { ...process.env, HOME: home, USERPROFILE: home, TANDEM_SOCKET_PATH: socketPath } };
}

function run(t, file, env, onExit) {
  const child = spawn(process.execPath, [join(SRC, file)], { env, stdio: ["pipe", "pipe", "ignore"] });
  t.after(async () => {
    onExit?.();
    if (child.exitCode === null) { child.kill("SIGKILL"); await once(child, "exit"); }
  });
  return child;
}

/** Write bytes so that every multibyte character is split between two "data" events. */
async function writeSplit(stream, text) {
  const bytes = Buffer.from(text, "utf8");
  let start = 0;
  for (let i = 1; i < bytes.length; i++) {
    const insideCharacter = (bytes[i] & 0xc0) === 0x80;
    if (!insideCharacter) continue;
    stream.write(bytes.subarray(start, i));
    start = i;
    await new Promise(r => setTimeout(r, 15));
  }
  stream.write(bytes.subarray(start));
}

function onLines(stream, handle) {
  let buffer = "";
  stream.setEncoding("utf8");
  stream.on("data", (d) => {
    const lines = (buffer + d).split("\n");
    buffer = lines.pop();
    for (const line of lines) if (line.trim()) handle(JSON.parse(line));
  });
}

/**
 * Real host.js with a fake extension on its stdio.
 * `extension(tool, args)` returns the result content, or throws to send an error.
 */
export async function startHost(t, extension) {
  const { home, socketPath, env } = sandbox(t);
  const child = run(t, "host.js", env);
  const forwarded = [];

  const toHost = (msg) => {
    const body = Buffer.from(JSON.stringify(msg));
    const head = Buffer.alloc(4);
    head.writeUInt32LE(body.length);
    child.stdin.write(Buffer.concat([head, body]));
  };
  let pending = Buffer.alloc(0);
  child.stdout.on("data", async (chunk) => {
    pending = Buffer.concat([pending, chunk]);
    while (pending.length >= 4 && pending.length >= 4 + pending.readUInt32LE(0)) {
      const end = 4 + pending.readUInt32LE(0);
      const msg = JSON.parse(pending.subarray(4, end).toString("utf8"));
      pending = pending.subarray(end);
      if (msg.type !== "tool_request") continue;
      forwarded.push({ tool: msg.tool, args: msg.args });
      try {
        toHost({ type: "tool_response", id: msg.id, result: { content: extension(msg.tool, msg.args) } });
      } catch (e) {
        toHost({ type: "tool_response", id: msg.id, error: { content: e.message } });
      }
    }
  });

  const logPath = join(home, ".tandem", "logs", "host.log");
  const log = () => { try { return readFileSync(logPath, "utf8"); } catch { return ""; } };
  for (let i = 0; !log().includes("Listening for MCP"); i++) {
    if (i > 200) throw new Error("host.js did not start: " + log());
    await new Promise(r => setTimeout(r, 25));
  }

  /** Connect as one MCP session; call(tool, args) resolves to the content or rejects with the tool error. */
  async function connect(sessionId) {
    const socket = createConnection(socketPath);
    await once(socket, "connect");
    const waiting = new Map();
    let n = 0;
    onLines(socket, (msg) => {
      const { resolve, reject } = waiting.get(msg.id);
      msg.error ? reject(new Error(msg.error.content)) : resolve(msg.result.content);
    });
    t.after(() => socket.destroy());
    const token = readFileSync(join(home, ".tandem", "auth.token"), "utf8");
    socket.write(JSON.stringify({ type: "auth", token, sessionId }) + "\n");
    return {
      call: (tool, args = {}, { split = false } = {}) => new Promise((resolve, reject) => {
        const id = `${sessionId}-${++n}`;
        waiting.set(id, { resolve, reject });
        const line = JSON.stringify({ type: "tool_request", id, tool, args }) + "\n";
        split ? writeSplit(socket, line) : socket.write(line);
      }),
      sendRaw: (text) => socket.write(text),
    };
  }
  return { connect, forwarded, log };
}

/** Real server.js with a fake native host. `respond(tool, args)` returns the content it sends back, split mid-character. */
export async function startServer(t, respond) {
  const { home, socketPath, env } = sandbox(t);
  writeFileSync(join(home, ".tandem", "auth.token"), "a".repeat(64));
  const sockets = [];
  const host = createServer((socket) => {
    sockets.push(socket);
    socket.on("error", () => {});
    onLines(socket, (msg) => {
      if (msg.type !== "tool_request") return;
      void writeSplit(socket, JSON.stringify({ type: "tool_response", id: msg.id, result: { content: respond(msg.tool, msg.args) } }) + "\n");
    });
  });
  host.listen(socketPath);
  await once(host, "listening");
  const child = run(t, "server.js", env, () => { sockets.forEach(s => s.destroy()); host.close(); });

  const waiting = new Map();
  let n = 0;
  onLines(child.stdout, (msg) => waiting.get(msg.id)?.(msg));
  const rpc = (method, params) => new Promise((resolve) => {
    const id = ++n;
    waiting.set(id, resolve);
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
  });
  await rpc("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test", version: "0" } });
  child.stdin.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) + "\n");
  return { rpc };
}
