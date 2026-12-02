import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { appendToSection, getSection, parseFrontmatter } from "../src/frontmatter.js";
import { add, cadenceDays, done, graduate, log, move, overdue, plate, renderTree, setStatus } from "../src/ops.js";
import { World } from "../src/world.js";
import { fixture, gitLog, write } from "./helpers.js";

test("frontmatter sections", () => {
  const body = "## Now\n\nx\n\n## Log\n\n- a\n";
  assert.equal(getSection(body, "Log"), "- a");
  assert.equal(getSection(appendToSection(body, "Log", "- b"), "Log"), "- a\n- b");
  assert.equal(getSection(appendToSection("## Now\n", "Log", "- b"), "Log"), "- b");
  assert.equal(getSection(appendToSection("## Log\n\n## Next\n", "Log", "- b"), "Log"), "- b");
});

test("loads nodes across repos and hangs nflight-hq under work", () => {
  const { root } = fixture();
  const w = World.load(root);
  assert.deepEqual(w.problems, []);
  assert.equal(w.get("nflight").parentId, "work");
  assert.equal(w.get("bt-streaming").parentId, "ascent");
  assert.equal(w.pathOf(w.get("bt-streaming")), "shaun / work / nflight / ascent / bt-streaming");
  const tree = renderTree(w);
  assert.match(tree, /NFlight \(nflight\)\s+\[nflight-hq\]/);
  assert.match(tree, /! Piano practice/);
});

test("duplicate ids and missing parents are reported", () => {
  const { root } = fixture();
  write(path.join(root, "music/dup/index.md"), "---\nid: piano\ntype: practice\ntitle: Dup\n---\n");
  write(path.join(root, "music/orphan/index.md"), "---\nid: orphan\ntype: project\ntitle: Orphan\nparent: nowhere\n---\n");
  const w = World.load(root);
  assert.equal(w.problems.length, 2);
});

test("cadence, overdue, done", () => {
  const { root } = fixture();
  assert.equal(cadenceDays("2w"), 14);
  assert.equal(cadenceDays("daily"), 1);
  let w = World.load(root);
  assert.deepEqual(overdue(w, "2026-12-01").map((o) => [o.id, o.days_since]), [["piano", 3]]);
  done(w, "piano", "scales", { date: "2026-12-01" });
  w = World.load(root);
  assert.equal(w.get("piano").meta.last_done, "2026-12-01");
  assert.deepEqual(overdue(w, "2026-12-01"), []);
  assert.match(gitLog(root)[0], /hq done piano/);
});

test("log, add, set status, plate", () => {
  const { root, nflight } = fixture();
  let w = World.load(root);
  log(w, "ascent", "Sent Rev B gerbers\nto the fab", { date: "2026-12-01" });
  w = World.load(root);
  assert.match(getSection(w.get("ascent").body, "Log")!, /- 2026-12-01: Sent Rev B gerbers to the fab/);
  assert.match(gitLog(nflight)[0], /hq log ascent/);
  add(w, "ascent", "Enclosure tooling");
  w = World.load(root);
  assert.equal(w.get("enclosure-tooling").parentId, "ascent");
  assert.ok(fs.existsSync(path.join(nflight, "ascent/enclosure-tooling/index.md")));
  setStatus(w, "bt-streaming", "blocked", "waiting on codec samples");
  w = World.load(root);
  const p = plate(w);
  assert.equal(p.projects[0].id, "bt-streaming"); // blocked first
  assert.deepEqual(p.projects.find((x) => x.id === "ascent")!.next, ["Order DSP test boards"]);
  assert.throws(() => add(World.load(root), "ascent", "Enclosure tooling"), /taken/);
});

test("move within a repo leaves a stub and keeps children", () => {
  const { root, nflight } = fixture();
  write(path.join(nflight, "ascent/bt-streaming/codec/index.md"), "---\nid: codec\ntype: project\ntitle: Codec\n---\n");
  let w = World.load(root);
  move(w, "bt-streaming", "nflight");
  w = World.load(root);
  assert.equal(w.get("bt-streaming").parentId, "nflight");
  assert.equal(w.get("codec").parentId, "bt-streaming");
  assert.ok(w.redirects.has("bt-streaming"));
  const stub = parseFrontmatter(fs.readFileSync(path.join(nflight, "ascent/bt-streaming/index.md"), "utf8")).data as Record<string, string>;
  assert.equal(stub.moved_to, "bt-streaming");
  assert.deepEqual(w.problems, []);
});

test("graduate records where it came from", () => {
  const { root } = fixture();
  let w = World.load(root);
  graduate(w, "bt-streaming", "nflight", "Becoming its own product: BT Audio Streamer");
  w = World.load(root);
  const n = w.get("bt-streaming");
  assert.equal(n.meta.graduated_from, "ascent");
  assert.match(getSection(n.body, "Decisions")!, /graduated from ascent to nflight. Becoming its own product/);
});

test("move across repos copies, removes and stubs", () => {
  const { root, nflight } = fixture();
  let w = World.load(root);
  move(w, "bt-streaming", "music");
  w = World.load(root);
  const n = w.get("bt-streaming");
  assert.equal(n.mount.name, "shaun-hq");
  assert.equal(n.parentId, "music");
  assert.equal(n.meta.parent, "music");
  assert.ok(fs.existsSync(path.join(nflight, "ascent/bt-streaming/index.md"))); // stub
  assert.match(gitLog(root)[0], /hq move bt-streaming/);
  assert.match(gitLog(nflight)[0], /hq move bt-streaming/);
});
