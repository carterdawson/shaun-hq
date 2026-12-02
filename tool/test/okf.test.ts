import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { globToRegExp } from "../src/corpus.js";
import { parseFrontmatter } from "../src/frontmatter.js";
import { resolveTarget } from "../src/ingest/file.js";
import { describeItem, verify } from "../src/ingest/extract.js";
import { mergeRecordings } from "../src/ingest/merge.js";
import { loadQueue } from "../src/ingest/queue.js";
import { byClaude, byRules } from "../src/ingest/route.js";
import { answer, collect, fileDecided, triageText, type Sources } from "../src/ingest/run.js";
import type { CalEvent, Extracted, Recording } from "../src/ingest/types.js";
import { move, plate, renderPlate, renderTree, status } from "../src/ops.js";
import { World } from "../src/world.js";
import { fixture, gitLog, write } from "./helpers.js";

const lines = [
  { t: 5, speaker: "Hunter", text: "Morning all." },
  { t: 62, speaker: "Hunter", text: "OK so we're going with the Rev B layout, no more changes." },
  { t: 125, speaker: "Shaun", text: "I'll order the DSP test boards by Friday." },
  { t: 300, speaker: "Hunter", text: "Again, we're going with the Rev B layout." },
];

const recording = (id: string, start: string, end: string, title = "rec"): Recording =>
  ({ source: "plaud", sourceId: id, title, start, end, lines });

function fakeSources(recs: Recording[], events: CalEvent[] = []): Sources {
  return {
    zoom: { list: async () => [] },
    plaud: { list: async (_f, _t, skip) => recs.filter((r) => !skip(r.sourceId)) },
    calendar: { list: async () => events },
  };
}

const pulled: Extracted[] = [
  { id: "a", kind: "decision", text: "Rev B layout is frozen.", at: "00:01:02", quote: "going with the Rev B layout" },
  { id: "b", kind: "action", text: "Order the DSP test boards.", owner: "Shaun", due: "2026-12-04", at: "00:02:05", quote: "order the DSP test boards" },
];

// ---------- OKF nodes ----------

test("a node without a type, and a leftover node.md, are flagged", () => {
  const { root } = fixture();
  write(path.join(root, "music/guitar/index.md"), "---\nid: guitar\ntitle: Guitar\n---\n");
  write(path.join(root, "music/drums/node.md"), "---\nid: drums\ntype: practice\ntitle: Drums\n---\n");
  write(path.join(root, "music/notes/index.md"), "---\ntype: note\ntitle: Just a note\n---\n"); // other OKF types are ignored
  const w = World.load(root);
  assert.ok(w.problems.some((p) => p.file.endsWith("guitar/index.md") && /no type/.test(p.message)));
  assert.ok(w.problems.some((p) => p.file.endsWith("drums/node.md") && /rename to index\.md/.test(p.message)));
  assert.ok(!w.problems.some((p) => p.file.includes("notes")));
  assert.ok(!w.nodes.has("guitar"));
});

test("a move within a repo leaves an OKF moved stub with a relative link", () => {
  const { root } = fixture();
  move(World.load(root), "piano", "work", { push: false });
  const stub = parseFrontmatter<Record<string, unknown>>(fs.readFileSync(path.join(root, "music/piano/index.md"), "utf8"));
  assert.equal(stub.data.type, "moved");
  assert.equal(stub.data.moved_to, "piano");
  assert.match(stub.body, /\[Piano practice\]\(\.\.\/\.\.\/work\/piano\/index\.md\)/);
  const w = World.load(root);
  assert.equal(w.get("piano").parentId, "work");
  assert.equal(w.problems.length, 0, JSON.stringify(w.problems));
});

// ---------- corpus mounts ----------

test("glob matching: * stays in one folder, ** crosses folders", () => {
  assert.ok(globToRegExp("*/index.md").test("episodes/index.md"));
  assert.ok(!globToRegExp("*/index.md").test("episodes/001/index.md"));
  assert.ok(globToRegExp("**/draft-*.md").test("a/b/draft-x.md"));
});

test("a corpus shows under its node in tree, status and plate, read only", () => {
  const { root } = fixture();
  const w = World.load(root);
  assert.equal(w.problems.length, 0, JSON.stringify(w.problems));
  const tree = renderTree(w);
  assert.match(tree, /◇ show corpus: episodes: 1 recorded, 1 booked; principles: 1 needs review\s+\[show\]/);
  assert.doesNotMatch(tree, /guests/); // not tracked in this mount
  assert.match(status(w, "music"), /## Corpus: show \(read only\)[\s\S]*002 — TBD \(recorded\)/);
  const p = plate(w);
  assert.deepEqual(p.corpora.map((c) => c.name), ["show"]);
  assert.match(renderPlate(p), /Waiting in the show corpus[\s\S]*◇ recorded: 1[\s\S]*002 — TBD/);
  assert.equal(plate(w, { under: "work" }).corpora.length, 0);
  assert.throws(() => resolveTarget(w, "show:episodes"), /corpus with its own ingest/);
  assert.throws(() => resolveTarget(w, "show"), /corpus with its own ingest/);
});

test("a corpus attached to a missing node is a problem", () => {
  const { root } = fixture();
  fs.writeFileSync(path.join(root, "mounts.yaml"), fs.readFileSync(path.join(root, "mounts.yaml"), "utf8").replace("attach: music", "attach: nowhere"));
  assert.ok(World.load(root).problems.some((p) => /attaches to "nowhere"/.test(p.message)));
});

// ---------- podcast recordings are skipped, not filed ----------

test("a skip rule and Claude's corpus flag both propose skip; yes then means skip", async () => {
  const { root } = fixture();
  const m = mergeRecordings([recording("p1", "2026-12-04T17:00:00Z", "2026-12-04T18:00:00Z", "Episode taping")], [])[0];
  assert.equal(byRules([{ name: "tapings", title: "taping", to: "skip" }], m)?.skip, true);

  const fake = { beta: { messages: { parse: async (p: { messages: { content: string }[] }) => {
    assert.match(p.messages[0].content, /- show: podcast episode tapings/);
    return { stop_reason: "end_turn", parsed_output: { target: "shaun-hq:music", confidence: "medium", reason: "guest interview", corpus_recording: "show" } };
  } } } };
  const prop = await byClaude(World.load(root), m, { client: fake as never });
  assert.equal(prop.skip, true);
  assert.equal(prop.corpus, "show");

  write(path.join(root, "ingest/rules.yaml"), "rules:\n  - name: tapings\n    title: taping\n    to: skip\n");
  await collect(World.load(root), fakeSources([recording("p1", "2026-12-04T17:00:00Z", "2026-12-04T18:00:00Z", "Episode taping")]), { now: new Date("2026-12-05T14:00:00Z"), llm: false });
  assert.match(triageText(World.load(root)), /1\. Episode taping.*→ skip/);
  answer(World.load(root), "1 yes");
  const f = await fileDecided(World.load(root), { extractor: null });
  assert.equal(f.skipped.length, 1);
  assert.equal(f.filed.length, 0);
});

// ---------- raw transcript, derived items ----------

test("verify keeps only quotes found in the transcript and points at the nearest line", () => {
  const { items, dropped } = verify(lines, [
    { kind: "decision", text: "Rev B frozen", at: "00:05:10", quote: "We're going with the Rev B layout" },
    { kind: "action", text: "Invented", at: "00:01:00", quote: "we will ship on Monday" },
    { kind: "action", text: "Too short", at: "00:02:05", quote: "DSP boards" },
    { kind: "action", text: "Boards", at: "bad", quote: "order the DSP test boards", owner: "", due: "" },
  ]);
  assert.equal(dropped, 2);
  assert.deepEqual(items.map((i) => `${i.id}:${i.at}`), ["a:00:05:00", "b:00:02:05"]);
  assert.equal(items[1].owner, undefined);
  assert.equal(describeItem(pulled[1], "3"), "3b. Action (Shaun, due 2026-12-04): Order the DSP test boards. [00:02:05]");
});

test("in shaun-hq, pulled items wait for review; only the kept ones land", async () => {
  const { root } = fixture();
  await collect(World.load(root), fakeSources([recording("p2", "2026-12-03T02:00:00Z", "2026-12-03T02:20:00Z", "Walk and talk")]), { now: new Date("2026-12-03T14:00:00Z"), llm: false });
  answer(World.load(root), "1 music");
  const f = await fileDecided(World.load(root), { extractor: async () => pulled });
  assert.match(f.filed[0].note ?? "", /2 items pulled for review/);
  const folder = path.join(root, "music/meetings/2026-12-02-1800-walk-and-talk");
  const before = fs.readFileSync(path.join(folder, "index.md"), "utf8");
  assert.doesNotMatch(before, /^extracted: true$/m);
  assert.doesNotMatch(fs.readFileSync(path.join(root, "music/index.md"), "utf8"), /Rev B/); // nothing kept yet

  const text = triageText(World.load(root));
  assert.match(text, /2\. Walk and talk.*filed under music/);
  assert.match(text, /2a\. Decision: Rev B layout is frozen\. \[00:01:02\]/);
  assert.match(text, /2b\. Action \(Shaun, due 2026-12-04\)/);

  const half = answer(World.load(root), "2b skip");
  assert.equal(half.kept.length, 0); // a still undecided
  assert.doesNotMatch(triageText(World.load(root)), /2b\./);
  const done = answer(World.load(root), "2a yes");
  assert.deepEqual(done.kept, ["2. Walk and talk: kept 1 of 2"]);

  const node = fs.readFileSync(path.join(root, "music/index.md"), "utf8");
  assert.match(node, /## Decisions\n\n- \d{4}-\d\d-\d\d: Rev B layout is frozen\. \(\[00:01:02\]\(meetings\/2026-12-02-1800-walk-and-talk\/transcript\.md\), Walk and talk\)/);
  assert.doesNotMatch(node, /DSP/);
  const notes = fs.readFileSync(path.join(folder, "index.md"), "utf8");
  assert.match(notes, /^extracted: true$/m);
  assert.match(notes, /Rev B layout is frozen\. \(\[00:01:02\]\(transcript\.md\)\): "going with the Rev B layout"/);
  assert.match(fs.readFileSync(path.join(folder, "transcript.md"), "utf8"), /\[00:01:02\] Hunter: OK so we're going/); // raw stays raw
  assert.equal(loadQueue(World.load(root)).items.find((i) => i.n === 2)?.status, "filed");
  assert.match(gitLog(root)[0], /hq triage: 2a yes/);
  assert.equal(triageText(World.load(root)), "Nothing to file or review.");
});

test("answering a review whole: yes keeps everything left, skip drops it", async () => {
  const { root } = fixture();
  await collect(World.load(root), fakeSources([recording("p2", "2026-12-03T02:00:00Z", "2026-12-03T02:20:00Z", "Walk and talk")]), { now: new Date("2026-12-03T14:00:00Z"), llm: false });
  answer(World.load(root), "1 music");
  await fileDecided(World.load(root), { extractor: async () => pulled });
  assert.throws(() => answer(World.load(root), "2 nflight"), /yes or skip/);
  assert.throws(() => answer(World.load(root), "2c yes"), /no c/);
  const r = answer(World.load(root), "2a skip, 2 yes");
  assert.deepEqual(r.kept, ["2. Walk and talk: kept 1 of 2"]);
  const node = fs.readFileSync(path.join(root, "music/index.md"), "utf8");
  assert.match(node, /- \[ \] Order the DSP test boards\. \(Shaun, due 2026-12-04\)/);
  assert.doesNotMatch(node, /Rev B/);
});

test("in another repo, pulled items go straight into the PR branch", async () => {
  const { root, nflight } = fixture();
  await collect(World.load(root), fakeSources([recording("p4", "2026-12-04T17:00:00Z", "2026-12-04T17:30:00Z", "Ascent sync")]), { now: new Date("2026-12-05T14:00:00Z"), llm: false });
  answer(World.load(root), "1 ascent");
  const f = await fileDecided(World.load(root), { extractor: async () => pulled });
  assert.equal(f.failed.length, 0, JSON.stringify(f.failed));
  assert.match(f.filed[0].note ?? "", /2 items pulled into the PR/);
  assert.equal(loadQueue(World.load(root)).items.filter((i) => i.kind === "review").length, 0);
  const branch = execFileSync("git", ["branch", "--list", "hq/*", "--format=%(refname:short)"], { cwd: nflight, encoding: "utf8" }).trim();
  const node = execFileSync("git", ["show", `${branch}:ascent/index.md`], { cwd: nflight, encoding: "utf8" });
  assert.match(node, /Rev B layout is frozen/);
  assert.match(node, /- \[ \] Order the DSP test boards\./);
  assert.doesNotMatch(fs.readFileSync(path.join(nflight, "ascent/index.md"), "utf8"), /Rev B layout is frozen/); // main untouched
});

test("a repo with extract off, or no API key, gets no extraction", async () => {
  const { root } = fixture();
  const { extractorFor } = await import("../src/ingest/run.js");
  const w = World.load(root);
  const key = process.env.ANTHROPIC_API_KEY;
  process.env.ANTHROPIC_API_KEY = "test";
  try {
    assert.equal(extractorFor(w, false), undefined);
    assert.equal(extractorFor(w, undefined), undefined); // fixture turns the LLM off
  } finally {
    if (key === undefined) delete process.env.ANTHROPIC_API_KEY; else process.env.ANTHROPIC_API_KEY = key;
  }
});
