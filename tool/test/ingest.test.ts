import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { mergeRecordings, matchEvent } from "../src/ingest/merge.js";
import { normaliseFile, normaliseTranscript } from "../src/ingest/plaud.js";
import { loadQueue, parseAnswers } from "../src/ingest/queue.js";
import { byRules, loadRules } from "../src/ingest/route.js";
import { answer, collect, fileDecided, triageText, type Sources } from "../src/ingest/run.js";
import { resolveTarget } from "../src/ingest/file.js";
import { parseVtt } from "../src/ingest/vtt.js";
import type { CalEvent, Recording } from "../src/ingest/types.js";
import { World } from "../src/world.js";
import { fixture, gitLog, write } from "./helpers.js";

const VTT = `WEBVTT

1
00:00:01.000 --> 00:00:03.000
Hunter Smith: Morning all.

2
00:00:03.500 --> 00:00:06.000
Hunter Smith: Let's start with Ascent.

3
00:00:07.000 --> 00:00:09.000
Shaun Dawson: Rev B is at the fab.
`;

test("parses Zoom VTT and joins a speaker's consecutive cues", () => {
  const lines = parseVtt(VTT);
  assert.equal(lines.length, 2);
  assert.deepEqual(lines[0], { t: 1, speaker: "Hunter Smith", text: "Morning all. Let's start with Ascent." });
  assert.equal(lines[1].speaker, "Shaun Dawson");
});

const rec = (source: "zoom" | "plaud", id: string, start: string, end: string, title = "rec"): Recording =>
  ({ source, sourceId: id, title, start, end, lines: [{ t: 0, speaker: "A", text: `${source} text` }] });

const weekly: CalEvent = { id: "ev1", title: "NFlight Weekly", start: "2026-12-02T19:00:00Z", end: "2026-12-02T20:00:00Z", attendees: ["shaun@x.com", "hunter@nflight.com"] };
const btt: CalEvent = { id: "ev2", title: "AI track sync", start: "2026-12-02T21:00:00Z", end: "2026-12-02T21:30:00Z", attendees: ["shaun@x.com", "lee@btt.example"] };

test("Zoom and Plaud copies of one meeting merge, Zoom first", () => {
  const ms = mergeRecordings([
    rec("plaud", "p1", "2026-12-02T18:58:00Z", "2026-12-02T20:01:00Z", "Plaud 12-02"),
    rec("zoom", "z1", "2026-12-02T19:01:00Z", "2026-12-02T19:58:00Z", "NFlight Weekly (Zoom)"),
    rec("plaud", "p2", "2026-12-02T21:00:00Z", "2026-12-02T21:25:00Z"),
    rec("plaud", "p3", "2026-12-03T02:00:00Z", "2026-12-03T02:20:00Z", "Walk and talk"),
  ], [weekly, btt]);
  assert.equal(ms.length, 3);
  assert.equal(ms[0].key, "cal-ev1");
  assert.equal(ms[0].title, "NFlight Weekly");
  assert.deepEqual(ms[0].recordings.map((r) => r.source), ["zoom", "plaud"]);
  assert.equal(ms[1].event?.id, "ev2");
  assert.equal(ms[2].key, "plaud-p3");
  assert.equal(ms[2].event, undefined);
});

test("recordings with no calendar event still merge when they overlap", () => {
  const ms = mergeRecordings([
    rec("zoom", "z9", "2026-12-04T17:00:00Z", "2026-12-04T17:40:00Z", "Patrick call"),
    rec("plaud", "p9", "2026-12-04T17:05:00Z", "2026-12-04T17:45:00Z"),
  ], []);
  assert.equal(ms.length, 1);
  assert.equal(ms[0].title, "Patrick call");
});

test("a short recording inside a long event matches it; a barely-overlapping one doesn't", () => {
  assert.equal(matchEvent(rec("plaud", "a", "2026-12-02T19:10:00Z", "2026-12-02T19:15:00Z"), [weekly])?.id, "ev1");
  assert.equal(matchEvent(rec("plaud", "b", "2026-12-02T19:50:00Z", "2026-12-02T21:00:00Z"), [weekly]), undefined);
});

test("rules: title regex and attendee domain", () => {
  const ms = mergeRecordings([rec("zoom", "z1", "2026-12-02T19:01:00Z", "2026-12-02T19:58:00Z"), rec("plaud", "p2", "2026-12-02T21:00:00Z", "2026-12-02T21:25:00Z")], [weekly, btt]);
  const rules = [
    { name: "weekly", title: "nflight weekly", to: "nflight-hq:nflight" },
    { name: "btt people", attendee_domain: ["btt.example"], to: "btt-hq:btt" },
  ];
  assert.equal(byRules(rules, ms[0])?.target, "nflight-hq:nflight");
  assert.equal(byRules(rules, ms[1])?.target, "btt-hq:btt");
  assert.equal(byRules([{ name: "empty", to: "x:y" }], ms[0]), undefined);
});

test("parses triage answers", () => {
  assert.deepEqual(parseAnswers("2 yes, 3 btt, 4 skip", [2, 3, 4]), [
    { n: 2, decision: "yes", always: false },
    { n: 3, decision: "btt", always: false },
    { n: 4, decision: "skip", always: false },
  ]);
  assert.deepEqual(parseAnswers("1-2 yes and 3 nflight always", [1, 2, 3]).map((a) => `${a.n}${a.decision}${a.always}`), ["1yesfalse", "2yesfalse", "3nflighttrue"]);
  assert.deepEqual(parseAnswers("yes", [7]), [{ n: 7, decision: "yes", always: false }]);
  assert.throws(() => parseAnswers("yes", [1, 2]), /number/);
});

test("Plaud responses are normalised whatever their shape", () => {
  assert.deepEqual(normaliseFile({ file_id: "abc", name: "Call", start_time: 1764700000000, duration: 600000 }), { id: "abc", title: "Call", start: new Date(1764700000000).toISOString(), end: undefined, durationSec: 600 });
  assert.equal(normaliseFile({ title: "no id" }), undefined);
  assert.deepEqual(normaliseTranscript({ segments: [{ start_time: 1500, speaker: "Speaker 1", content: "hi" }] }), [{ t: 1500, speaker: "Speaker 1", text: "hi" }]);
  assert.deepEqual(normaliseTranscript({ source_list: [{ start: 65000, speaker: "A", text: "x" }, { start: 3_000_000, speaker: "B", text: "y" }] }).map((l) => l.t), [65, 3000]);
  assert.equal(normaliseFile({ id: "r1", name: "Walk", start_at: "2026-12-02T18:00:00-08:00", duration: 30000 })!.durationSec, 30);
  assert.deepEqual(normaliseTranscript("Speaker 1 [00:01:05]: hello"), [{ t: 65, speaker: "Speaker 1", text: "hello" }]);
});

function fakeSources(recs: Recording[], events: CalEvent[]): Sources {
  return {
    zoom: { list: async (_f, _t, skip) => recs.filter((r) => r.source === "zoom" && !skip(r.sourceId)) },
    plaud: { list: async (_f, _t, skip) => recs.filter((r) => r.source === "plaud" && !skip(r.sourceId)) },
    calendar: { list: async () => events },
  };
}

test("daily flow: collect, answer, file, late copy, no repeats", async () => {
  const { root, nflight, home } = fixture();
  write(path.join(root, "ingest/rules.yaml"), "rules:\n  - name: weekly\n    title: nflight weekly\n    to: nflight-hq:nflight\n");
  const now = new Date("2026-12-03T14:00:00Z");
  const zoom = rec("zoom", "z1", "2026-12-02T19:01:00Z", "2026-12-02T19:58:00Z");
  const walk = rec("plaud", "p3", "2026-12-03T02:00:00Z", "2026-12-03T02:20:00Z", "Walk and talk");
  let w = World.load(root);

  const c1 = await collect(w, fakeSources([zoom, walk], [weekly]), { now, llm: false });
  assert.equal(c1.queued.length, 2);
  let q = loadQueue(w);
  assert.equal(q.items[0].proposal.target, "nflight-hq:nflight");
  assert.equal(q.items[1].proposal.by, "none");
  assert.doesNotMatch(fs.readFileSync(path.join(root, "inbox/triage/queue.yaml"), "utf8"), /zoom text/); // no transcript text in the repo
  assert.ok(fs.existsSync(path.join(home, "pending", "cal-ev1.json")));
  assert.match(triageText(w), /1\. NFlight Weekly.*→ nflight/);

  // Plaud copy of the weekly shows up a run later: merged into item 1, not a new item
  const plaudCopy = rec("plaud", "p1", "2026-12-02T18:58:00Z", "2026-12-02T20:01:00Z");
  const c2 = await collect(World.load(root), fakeSources([zoom, walk, plaudCopy], [weekly]), { now, llm: false });
  assert.equal(c2.found, 1); // zoom z1 and p3 skipped via ledger
  assert.equal(c2.queued.length, 0);
  assert.deepEqual(c2.attached, [{ item: 1, source: "plaud" }]);

  w = World.load(root);
  const a = answer(w, "1 yes, 2 music always");
  assert.deepEqual(a.applied.map((x) => x.decision), ["yes", "shaun-hq:music"]);
  assert.equal(loadRules(w).length, 2);

  const f = await fileDecided(World.load(root));
  assert.equal(f.failed.length, 0, JSON.stringify(f.failed));
  assert.equal(f.filed.length, 2);
  // nflight-hq is not the root repo: it gets a branch (here local, no remote), main is untouched
  const branches = execFileSync("git", ["branch", "--list", "hq/*"], { cwd: nflight, encoding: "utf8" });
  assert.match(branches, /hq\/meeting-2026-12-02-1101-nflight-weekly/);
  const files = execFileSync("git", ["show", "--name-only", "--format=", branches.trim().replace(/^\*?\s*/, "")], { cwd: nflight, encoding: "utf8" });
  assert.match(files, /meetings\/2026-12-02-1101-nflight-weekly\/index\.md/);
  assert.match(files, /meetings\/2026-12-02-1101-nflight-weekly\/transcript\.md/);
  assert.match(files, /meetings\/2026-12-02-1101-nflight-weekly\/transcript-plaud\.md/);
  assert.ok(!fs.existsSync(path.join(nflight, "meetings")));
  // shaun-hq (root) gets a direct commit
  const walkFile = path.join(root, "music/meetings/2026-12-02-1800-walk-and-talk/transcript.md");
  assert.ok(fs.existsSync(walkFile));
  assert.match(fs.readFileSync(walkFile, "utf8"), /^type: transcript$/m);
  assert.match(fs.readFileSync(walkFile, "utf8"), /\[00:00:00\] A: plaud text/);
  const walkNotes = fs.readFileSync(path.join(root, "music/meetings/2026-12-02-1800-walk-and-talk/index.md"), "utf8");
  assert.match(walkNotes, /^type: meeting$/m);
  assert.match(walkNotes, /\[Plaud transcript\]\(transcript\.md\)/);
  assert.match(fs.readFileSync(path.join(root, "music/index.md"), "utf8"), /meeting filed: \[Walk and talk\]\(meetings\/2026-12-02-1800-walk-and-talk\/index\.md\)/);
  assert.match(gitLog(root).join("\n"), /hq: file meeting "Walk and talk"/);
  assert.ok(!fs.existsSync(path.join(home, "pending", "cal-ev1.json")));

  // nothing new next time
  const c3 = await collect(World.load(root), fakeSources([zoom, walk, plaudCopy], [weekly]), { now, llm: false });
  assert.equal(c3.found, 0);
});

test("targets resolve by id, repo alias and repo:id", () => {
  const { root } = fixture();
  const w = World.load(root);
  assert.equal(resolveTarget(w, "ascent").meta.id, "ascent");
  assert.equal(resolveTarget(w, "nflight").meta.id, "nflight");
  assert.equal(resolveTarget(w, "me").meta.id, "shaun");
  assert.equal(resolveTarget(w, "nflight-hq:ascent").meta.id, "ascent");
  assert.throws(() => resolveTarget(w, "btt"), /isn't on this machine/);
  assert.throws(() => resolveTarget(w, "shaun-hq:ascent"), /isn't in/);
});

test("a copy that turns up after filing goes straight to the same place", async () => {
  const { root } = fixture();
  const now = new Date("2026-12-03T14:00:00Z");
  const walk = rec("plaud", "p3", "2026-12-03T02:00:00Z", "2026-12-03T02:20:00Z", "Walk and talk");
  await collect(World.load(root), fakeSources([walk], []), { now, llm: false });
  answer(World.load(root), "1 music");
  await fileDecided(World.load(root));
  const late = rec("zoom", "z3", "2026-12-03T02:01:00Z", "2026-12-03T02:19:00Z", "Zoom call");
  const c = await collect(World.load(root), fakeSources([walk, late], []), { now, llm: false });
  assert.equal(c.queued.length, 0);
  assert.equal(c.autoFiled.length, 1);
  const folder = path.join(root, "music/meetings/2026-12-02-1800-walk-and-talk");
  assert.deepEqual(fs.readdirSync(folder).sort(), ["index.md", "transcript-zoom.md", "transcript.md"]);
  assert.match(fs.readFileSync(path.join(folder, "transcript.md"), "utf8"), /plaud text/); // original untouched
  assert.match(fs.readFileSync(path.join(folder, "index.md"), "utf8"), /\[Zoom transcript\]\(transcript-zoom\.md\)/);
});

test("Claude's pick is limited to real nodes and carries a reason", async () => {
  const { root } = fixture();
  const w = World.load(root);
  const { byClaude } = await import("../src/ingest/route.js");
  let sent: { model: string; prompt: string } | undefined;
  const fake = {
    beta: {
      messages: {
        parse: async (p: { model: string; messages: { content: string }[] }) => {
          sent = { model: p.model, prompt: p.messages[0].content };
          return { stop_reason: "end_turn", parsed_output: { target: "nflight-hq:ascent", confidence: "high", reason: "Rev B boards came up throughout" } };
        },
      },
    },
  };
  const m = mergeRecordings([rec("plaud", "p5", "2026-12-04T17:00:00Z", "2026-12-04T17:30:00Z")], [])[0];
  const p = await byClaude(w, m, { client: fake as never });
  assert.equal(p.target, "nflight-hq:ascent");
  assert.match(p.reason, /Rev B.*\(high\)/);
  assert.equal(sent?.model, "claude-opus-5-5");
  assert.match(sent!.prompt, /nflight-hq:bt-streaming \| BT streaming/);
  assert.doesNotMatch(sent!.prompt, /piano/); // practices aren't filing targets
});

test("calendar feed: recurring events expand, all-day and cancelled ones drop", async () => {
  const { eventsFromIcs } = await import("../src/ingest/calendar.js");
  const ics = [
    "BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:test",
    "BEGIN:VEVENT", "UID:weekly@x", "DTSTAMP:20261101T000000Z", "DTSTART:20261104T190000Z", "DTEND:20261104T200000Z",
    "RRULE:FREQ=WEEKLY;BYDAY=WE", "SUMMARY:NFlight Weekly", "ORGANIZER;CN=Hunter:mailto:Hunter@nflight.com",
    "ATTENDEE;CN=Shaun:mailto:shaun@x.com", "ATTENDEE;CN=Hunter:mailto:hunter@nflight.com", "END:VEVENT",
    "BEGIN:VEVENT", "UID:allday@x", "DTSTAMP:20261101T000000Z", "DTSTART;VALUE=DATE:20261202", "DTEND;VALUE=DATE:20261203", "SUMMARY:Holiday", "END:VEVENT",
    "BEGIN:VEVENT", "UID:gone@x", "DTSTAMP:20261101T000000Z", "DTSTART:20261202T170000Z", "DTEND:20261202T173000Z", "STATUS:CANCELLED", "SUMMARY:Cancelled", "END:VEVENT",
    "BEGIN:VEVENT", "UID:one@x", "DTSTAMP:20261101T000000Z", "DTSTART:20261203T170000Z", "DTEND:20261203T173000Z", "SUMMARY:Patrick 1:1", "END:VEVENT",
    "END:VCALENDAR", "",
  ].join("\r\n");
  const ev = eventsFromIcs(ics, "2026-11-30T00:00:00Z", "2026-12-10T00:00:00Z");
  assert.deepEqual(ev.map((e) => `${e.title}@${e.start}`), [
    "NFlight Weekly@2026-12-02T19:00:00.000Z",
    "Patrick 1:1@2026-12-03T17:00:00.000Z",
    "NFlight Weekly@2026-12-09T19:00:00.000Z",
  ]);
  assert.deepEqual(ev[0].attendees, ["shaun@x.com", "hunter@nflight.com"]);
  assert.equal(ev[0].organizer, "hunter@nflight.com");
  assert.notEqual(ev[0].id, ev[2].id);
});

test("keys file loads without overriding the environment", async () => {
  const { loadEnvFile } = await import("../src/config.js");
  const { home } = fixture();
  write(path.join(home, "env"), '# keys\nHQ_T_A=one\nexport HQ_T_B="two"\nHQ_T_C=three\r\n');
  process.env.HQ_T_C = "already";
  assert.deepEqual(loadEnvFile(path.join(home, "env")), ["HQ_T_A", "HQ_T_B"]);
  assert.equal(process.env.HQ_T_B, "two");
  assert.equal(process.env.HQ_T_C, "already");
});
