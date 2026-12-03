import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { pulledFromDir, routingBrief, seenList, setRoute, transcriptOf } from "../src/ingest/assist.js";
import { dropSources, eventFromJson, readDrop, recordingFromJson } from "../src/ingest/drop.js";
import { loadQueue } from "../src/ingest/queue.js";
import { answer, collect, fileDecided, triageText } from "../src/ingest/run.js";
import { World } from "../src/world.js";
import { fixture, write } from "./helpers.js";

const VTT = `WEBVTT

1
00:00:01.000 --> 00:00:03.000
Hunter Smith: Morning all.

2
00:01:02.000 --> 00:01:06.000
Hunter Smith: OK so we're going with the Rev B layout, no more changes.

3
00:02:05.000 --> 00:02:09.000
Shaun Dawson: I'll order the DSP test boards by Friday.
`;

/** What a Claude routine writes after reading the connectors: close to their own shapes. */
function dropFolder(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hq-drop-"));
  write(path.join(dir, "zoom-1.json"), JSON.stringify({ source: "zoom", uuid: "zU1==", topic: "NFlight Weekly", start_time: "2026-12-02T19:01:00Z", duration: 57, vtt: VTT }));
  write(path.join(dir, "plaud-1.json"), JSON.stringify({
    source: "plaud",
    file: { file_id: "p1", name: "Plaud 12-02", start_time: Date.parse("2026-12-02T18:58:00Z"), duration: 3_780_000 },
    transcript: { segments: [{ start_time: 61_000, speaker: "Speaker 1", content: "OK so we're going with the Rev B layout" }] },
    note: { summary: "Rev B and DSP boards." },
  }));
  write(path.join(dir, "plaud-2.json"), JSON.stringify({ source: "plaud", id: "p2", title: "Still transcribing", start_at: "2026-12-03T01:00:00Z", transcript: [] }));
  write(path.join(dir, "walk.json"), JSON.stringify({ source: "plaud", id: "p3", title: "Walk and talk", start_at: "2026-12-03T02:00:00Z", end_time: "2026-12-03T02:20:00Z", transcript: "Speaker 1 [00:00:05]: Piano scales then the new song." }));
  write(path.join(dir, "events.json"), JSON.stringify({ events: [
    { id: "ev1", summary: "NFlight Weekly", start: { dateTime: "2026-12-02T11:00:00-08:00" }, end: { dateTime: "2026-12-02T12:00:00-08:00" }, attendees: [{ email: "Shaun@x.com" }, { email: "hunter@nflight.com" }], organizer: { email: "hunter@nflight.com" } },
    { id: "ev2", summary: "Holiday", start: { date: "2026-12-02" }, end: { date: "2026-12-03" } },
    { id: "ev3", summary: "Gone", status: "cancelled", start: { dateTime: "2026-12-02T09:00:00-08:00" }, end: { dateTime: "2026-12-02T09:30:00-08:00" } },
  ] }));
  write(path.join(dir, "bad.json"), "[1, 2]");
  write(path.join(dir, "worse.json"), JSON.stringify({ source: "teams", id: "x" }));
  return dir;
}

test("a drop folder reads connector-shaped recordings and Google events", () => {
  const d = readDrop(dropFolder());
  assert.deepEqual(d.recordings.map((r) => `${r.source}:${r.sourceId}`).sort(), ["plaud:p1", "plaud:p3", "zoom:zU1=="]); // p2 has no transcript yet
  const z = d.recordings.find((r) => r.source === "zoom")!;
  assert.equal(z.end, "2026-12-02T19:58:00.000Z"); // Zoom duration is minutes
  assert.equal(z.lines[1].t, 62);
  const p = d.recordings.find((r) => r.sourceId === "p1")!;
  assert.equal(p.end, "2026-12-02T20:01:00.000Z"); // Plaud duration is milliseconds
  assert.equal(p.lines[0].t, 61);
  assert.equal(p.summary, "Rev B and DSP boards.");
  assert.deepEqual(d.events.map((e) => e.id), ["ev1"]);
  assert.deepEqual(d.events[0].attendees, ["shaun@x.com", "hunter@nflight.com"]);
  assert.equal(d.events[0].start, "2026-12-02T19:00:00.000Z");
  assert.equal(d.problems.length, 2);
  assert.match(d.problems.join("\n"), /bad\.json: expected an object/);
  assert.match(d.problems.join("\n"), /worse\.json: source must be/);
  assert.equal(recordingFromJson({ source: "zoom", topic: "x", vtt: VTT }), "no id");
  assert.equal(eventFromJson({ id: "a", start: "2026-12-02T10:00:00Z", end: "2026-12-02T11:00:00Z", attendees: ["A@b.com"] })?.attendees[0], "a@b.com");
});

test("routine flow: collect from the drop, Claude routes, Shaun answers, Claude pulls, hq files", async () => {
  const { root, nflight } = fixture();
  const dir = dropFolder();
  const now = new Date("2026-12-03T14:00:00Z");

  const c = await collect(World.load(root), dropSources(dir), { now, llm: false });
  assert.equal(c.found, 3);
  assert.equal(c.queued.length, 2); // Zoom and Plaud copies of the weekly merged
  let q = loadQueue(World.load(root));
  assert.equal(q.items[0].title, "NFlight Weekly");
  assert.deepEqual(q.items[0].sources.map((s) => s.source), ["zoom", "plaud"]);
  assert.equal(q.items[0].proposal.by, "none");
  assert.deepEqual(seenList(World.load(root)), ["plaud:p1", "plaud:p3", "zoom:zU1=="]);

  // Claude reads the brief and routes
  const brief = routingBrief(World.load(root), 1);
  assert.match(brief, /calendar: "NFlight Weekly", attendees shaun@x\.com, hunter@nflight\.com/);
  assert.match(brief, /nflight-hq:ascent \| Ascent \| project/);
  assert.match(brief, /- show: podcast episode tapings/);
  assert.match(setRoute(World.load(root), 1, "ascent", "Rev B and the DSP boards", { confidence: "high" }), /1\. NFlight Weekly → nflight-hq:ascent/);
  setRoute(World.load(root), 2, "music", "piano practice talk");
  assert.throws(() => setRoute(World.load(root), 2, "nowhere", "x"), /isn't a node/);
  assert.throws(() => setRoute(World.load(root), 2, "skip", "x", { corpus: "nope" }), /isn't a corpus/);
  assert.match(triageText(World.load(root)), /1\. NFlight Weekly.*→ ascent: Rev B and the DSP boards \(high\)/);

  // a second run with the same drop adds nothing
  const again = await collect(World.load(root), dropSources(dir), { now, llm: false });
  assert.equal(again.found, 0);

  // Shaun answers; Claude reads the transcripts and writes what it pulled
  answer(World.load(root), "1 yes, 2 yes");
  assert.match(transcriptOf(World.load(root), 1), /\[00:01:02\] Hunter Smith: OK so we're going with the Rev B layout/);
  const pulled = fs.mkdtempSync(path.join(os.tmpdir(), "hq-pulled-"));
  write(path.join(pulled, "1.json"), JSON.stringify({
    decisions: [{ text: "Rev B layout is frozen.", at: "00:01:00", quote: "going with the Rev B layout" }, { text: "Made up", at: "00:00:01", quote: "we ship on Monday then" }],
    actions: [{ text: "Order the DSP test boards.", at: "00:02:05", quote: "order the DSP test boards", owner: "Shaun", due: "2026-12-04" }],
  }));
  write(path.join(pulled, "2.json"), JSON.stringify({ decisions: [], actions: [] }));
  const f = await fileDecided(World.load(root), { extractor: pulledFromDir(World.load(root), pulled) });
  assert.equal(f.failed.length, 0, JSON.stringify(f.failed));
  assert.match(f.filed.find((x) => x.n === 1)!.note ?? "", /2 items pulled into the PR/); // the made-up one is gone

  const branch = execFileSync("git", ["branch", "--list", "hq/*", "--format=%(refname:short)"], { cwd: nflight, encoding: "utf8" }).trim();
  const node = execFileSync("git", ["show", `${branch}:ascent/index.md`], { cwd: nflight, encoding: "utf8" });
  assert.match(node, /Rev B layout is frozen\. \(\[00:01:02\]/);
  assert.doesNotMatch(node, /Made up/);
  const walk = fs.readFileSync(path.join(root, "music/meetings/2026-12-02-1800-walk-and-talk/index.md"), "utf8");
  assert.match(walk, /^extracted: true$/m); // Claude looked and found nothing: no review item
  assert.equal(loadQueue(World.load(root)).items.filter((i) => i.kind === "review").length, 0);
});

test("a repo with extraction off gets none, even when Claude wrote a file for it", async () => {
  const { root, nflight } = fixture();
  fs.writeFileSync(path.join(root, "mounts.yaml"), fs.readFileSync(path.join(root, "mounts.yaml"), "utf8").replace("    aliases: [nflight]\n", "    aliases: [nflight]\n    extract: false\n"));
  execFileSync("git", ["commit", "-qam", "extract off"], { cwd: root });
  await collect(World.load(root), dropSources(dropFolder()), { now: new Date("2026-12-03T14:00:00Z"), llm: false });
  answer(World.load(root), "1 ascent, 2 skip");
  assert.throws(() => transcriptOf(World.load(root), 1), /extraction turned off/);
  const pulled = fs.mkdtempSync(path.join(os.tmpdir(), "hq-pulled-"));
  write(path.join(pulled, "1.json"), JSON.stringify({ decisions: [{ text: "Rev B layout is frozen.", at: "00:01:02", quote: "going with the Rev B layout" }] }));
  const f = await fileDecided(World.load(root), { extractor: pulledFromDir(World.load(root), pulled) });
  assert.equal(f.filed.length, 1);
  assert.doesNotMatch(f.filed[0].note ?? "", /pulled/);
  const branch = execFileSync("git", ["branch", "--list", "hq/*", "--format=%(refname:short)"], { cwd: nflight, encoding: "utf8" }).trim();
  assert.doesNotMatch(execFileSync("git", ["show", `${branch}:ascent/index.md`], { cwd: nflight, encoding: "utf8" }), /Rev B layout is frozen/);
});
