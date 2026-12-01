#!/usr/bin/env node
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { add, done, graduate, log, move, overdue, plate, renderPlate, renderTree, setStatus, status, sync } from "./ops.js";
import { answer, fileDecided, triageText } from "./ingest/run.js";
import { NODE_TYPES, STATUSES, World } from "./world.js";

/** MCP server so Claude (Claude Code, Claude Desktop) can read and update the tree. Reloads the tree on every call. */
const server = new McpServer({ name: "hq", version: "0.1.0" });
const text = (s: string) => ({ content: [{ type: "text" as const, text: s }] });
const run = (f: (w: World) => string | Promise<string>) => async () => {
  try { return text(await f(World.load())); }
  catch (e) { return { ...text((e as Error).message), isError: true }; }
};

server.registerTool("tree", {
  description: "Show Shaun's project tree across all hq repos, or the part under one node.",
  inputSchema: { from: z.string().optional().describe("node id to start from"), all: z.boolean().optional().describe("include done nodes") },
}, async ({ from, all }) => run((w) => renderTree(w, from, { all }))());

server.registerTool("status", {
  description: "One node's state: status, next steps, waiting-on, and its latest log lines.",
  inputSchema: { id: z.string() },
}, async ({ id }) => run((w) => status(w, id))());

server.registerTool("plate", {
  description: "What's on Shaun's plate: open projects with their next steps, plus practices and people past their cadence.",
  inputSchema: { under: z.string().optional().describe("limit to one node and everything below it") },
}, async ({ under }) => run((w) => renderPlate(plate(w, { under })))());

server.registerTool("overdue", {
  description: "Practices (piano, flash cards) and people (Patrick) past their cadence, most overdue first.",
  inputSchema: {},
}, async () => run((w) => JSON.stringify(overdue(w), null, 2))());

server.registerTool("log", {
  description: "Add a dated line to a node's log, e.g. what got done in this session or where a project stands. Commits and pushes.",
  inputSchema: { id: z.string(), text: z.string() },
}, async ({ id, text: t }) => run((w) => log(w, id, t).message)());

server.registerTool("add", {
  description: "Create a node under a parent. Commits and pushes.",
  inputSchema: {
    parent: z.string(),
    title: z.string(),
    type: z.enum(NODE_TYPES).optional(),
    cadence: z.string().optional().describe("for practices and people: daily, weekly, 3d, 2w"),
    owner: z.string().optional(),
    id: z.string().optional(),
  },
}, async ({ parent, title, ...o }) => run((w) => add(w, parent, title, o).message)());

server.registerTool("set_status", {
  description: "Set a node's status (active, blocked, waiting, paused, done) with an optional note.",
  inputSchema: { id: z.string(), status: z.enum(STATUSES), note: z.string().optional() },
}, async ({ id, status: st, note }) => run((w) => setStatus(w, id, st, note).message)());

server.registerTool("done", {
  description: "For a practice or person: record that it happened today (resets the cadence). For a project: mark it done.",
  inputSchema: { id: z.string(), note: z.string().optional(), date: z.string().optional().describe("YYYY-MM-DD if not today") },
}, async ({ id, note, date }) => run((w) => done(w, id, note, { date }).message)());

server.registerTool("move", {
  description: "Move a node and everything under it to a new parent, possibly in another repo. Leaves a stub at the old path.",
  inputSchema: { id: z.string(), new_parent: z.string() },
}, async ({ id, new_parent }) => run((w) => move(w, id, new_parent).message)());

server.registerTool("graduate", {
  description: "Promote a subproject to a peer or standalone project (e.g. BT streaming → BT Audio Streamer). Records where it came from.",
  inputSchema: { id: z.string(), new_parent: z.string(), reason: z.string().optional() },
}, async ({ id, new_parent, reason }) => run((w) => graduate(w, id, new_parent, reason).message)());

server.registerTool("triage_list", {
  description: "Meeting recordings waiting for Shaun to say where they go.",
  inputSchema: {},
}, async () => run((w) => triageText(w))());

server.registerTool("triage_answer", {
  description: 'Record Shaun\'s answers to the triage list, in his words, e.g. "1 yes, 2 btt, 3 skip" or "4 nflight always". Then file them.',
  inputSchema: { answers: z.string(), file_now: z.boolean().optional().describe("file the decided items right away (default true)") },
}, async ({ answers, file_now }) => run(async (w) => {
  const r = answer(w, answers);
  const lines = r.applied.map((a) => `${a.n}. ${a.title}: ${a.decision}`).concat(r.rules.map((x) => `rule added: ${x}`));
  if (file_now !== false) {
    const f = await fileDecided(World.load());
    lines.push(...f.filed.map((x) => `filed ${x.n} → ${x.target}${x.link ? ` (${x.link})` : x.note ? ` (${x.note})` : ""}`));
    lines.push(...f.failed.map((x) => `couldn't file ${x.n}: ${x.error}`));
  }
  return lines.join("\n");
})());

server.registerTool("sync", {
  description: "Clone or pull every hq repo this machine can reach.",
  inputSchema: {},
}, async () => run((w) => sync(w).join("\n"))());

await server.connect(new StdioServerTransport());
