import assert from "node:assert/strict";
import path from "node:path";
import { test } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { fixture } from "./helpers.js";

test("MCP server lists its tools and answers plate", async () => {
  const { root, home } = fixture();
  const c = new Client({ name: "t", version: "0" });
  await c.connect(new StdioClientTransport({
    command: process.execPath,
    args: ["--import", "tsx", path.resolve("src/mcp.ts")],
    env: { ...process.env, HQ_ROOT: root, HQ_HOME: home } as Record<string, string>,
  }));
  const tools = (await c.listTools()).tools.map((t) => t.name).sort();
  assert.deepEqual(tools, ["add", "done", "graduate", "log", "move", "overdue", "plate", "set_status", "status", "sync", "tree", "triage_answer", "triage_list"]);
  const r = (await c.callTool({ name: "plate", arguments: {} })) as { content: { text: string }[] };
  assert.match(r.content[0].text, /Order DSP test boards/);
  const bad = (await c.callTool({ name: "status", arguments: { id: "nope" } })) as { isError?: boolean };
  assert.equal(bad.isError, true);
  await c.close();
});
