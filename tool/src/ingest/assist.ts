import fs from "node:fs";
import path from "node:path";
import { fmtTime } from "./vtt.js";
import { verify, transcriptLines, type Extractor } from "./extract.js";
import { resolveTarget } from "./file.js";
import { loadPending, loadQueue, saveQueue, seenIds } from "./queue.js";
import { candidates } from "./route.js";
import { commitInbox } from "./run.js";
import type { Extracted, QueueItem } from "./types.js";
import type { World } from "../world.js";

/**
 * Commands for when Claude itself runs the job (a Claude routine, or a Claude session filing Shaun's answers),
 * instead of hq calling the Claude API. Claude reads what these print, decides, and writes back through them,
 * so every route and every pulled item still goes through hq's checks.
 */

function item(w: World, n: number): QueueItem {
  const i = loadQueue(w).items.find((x) => x.n === n && x.status !== "filed" && x.status !== "skipped");
  if (!i) throw new Error(`There's no open item ${n}.`);
  return i;
}

/** Source ids hq already has ("plaud:abc"), so the routine doesn't fetch their transcripts again. */
export function seenList(w: World): string[] {
  return [...seenIds(w)].sort();
}

/** What Claude needs to choose a home for one recording: the meeting, its opening, and the nodes it can go under. */
export function routingBrief(w: World, n: number): string {
  const i = item(w, n);
  if (i.kind === "review") throw new Error(`Item ${n} is a list of pulled items, not a recording.`);
  const m = loadPending(i.key);
  if (!m) throw new Error(`The transcript for item ${n} isn't in ${"this machine's pending folder"}.`);
  const speakers = [...new Set(m.recordings.flatMap((r) => r.participants ?? []))];
  const summary = m.recordings.find((r) => r.summary)?.summary?.slice(0, 2000);
  const opening = m.recordings[0].lines.slice(0, 40).map((l) => `[${fmtTime(l.t)}] ${l.speaker ?? "?"}: ${l.text}`).join("\n").slice(0, 3000);
  const corpora = w.corpora.filter((c) => c.mount.recordings);
  return [
    `Item ${n}: ${i.title}`,
    `when: ${m.start} to ${m.end}`,
    `recorded by: ${m.recordings.map((r) => r.source).join(", ")}`,
    m.event ? `calendar: "${m.event.title}", attendees ${m.event.attendees.join(", ") || "(none)"}` : "calendar: no event matched",
    `speakers: ${speakers.join(", ") || "(unknown)"}`,
    `current proposal: ${i.proposal.skip ? "skip" : i.proposal.target ?? "none"} (${i.proposal.reason})`,
    "",
    summary ? `Plaud's summary:\n${summary}\n` : "",
    `Opening:\n${opening}`,
    "",
    "Nodes it can go under (target | title | type | path):",
    ...candidates(w).map((c) => `${c.target} | ${c.title} | ${c.type} | ${c.path}`),
    ...(corpora.length
      ? ["", "Recordings that belong to a corpus with its own ingest (route these to skip, with --corpus):", ...corpora.map((c) => `- ${c.mount.name}: ${c.mount.recordings}`)]
      : []),
  ].filter((l) => l !== undefined).join("\n");
}

/** Set Claude's proposal for a recording: a node target, or "skip". Shaun still decides in triage. */
export function setRoute(w: World, n: number, to: string, reason: string, opts: { corpus?: string; confidence?: string } = {}): string {
  const q = loadQueue(w);
  const i = q.items.find((x) => x.n === n && x.status === "pending");
  if (!i) throw new Error(`There's no pending item ${n}.`);
  if (i.kind === "review") throw new Error(`Item ${n} is a list of pulled items, not a recording.`);
  if (i.decision) throw new Error(`Item ${n} already has Shaun's answer (${i.decision}).`);
  if (!reason.trim()) throw new Error("Give a one-line reason.");
  if (opts.corpus && w.mount(opts.corpus)?.kind !== "corpus") throw new Error(`"${opts.corpus}" isn't a corpus mount.`);
  const why = `${reason.trim()}${opts.confidence ? ` (${opts.confidence})` : ""}`;
  if (to.trim().toLowerCase() === "skip") {
    i.proposal = { by: "claude", skip: true, corpus: opts.corpus, reason: opts.corpus ? `looks like a ${opts.corpus} recording, which ${opts.corpus}'s own ingest handles: ${why}` : why };
  } else {
    const node = resolveTarget(w, to);
    i.proposal = { by: "claude", target: `${node.mount.name}:${node.meta.id}`, reason: why };
  }
  saveQueue(w, q);
  commitInbox(w, `hq triage: proposal for ${n}`);
  return `${n}. ${i.title} → ${i.proposal.skip ? "skip" : i.proposal.target}: ${i.proposal.reason}`;
}

/** The whole transcript of an item still waiting to be filed, for pulling decisions and action items out of it. */
export function transcriptOf(w: World, n: number): string {
  const i = item(w, n);
  const target = i.decision && i.decision !== "yes" ? i.decision : i.proposal.target;
  if (target && i.decision !== "skip") {
    const node = resolveTarget(w, target);
    if (node.mount.extract === false || w.local.ingest?.extract === false) throw new Error(`Item ${n} goes to ${node.mount.name}, which has extraction turned off. File it without pulling anything.`);
  }
  const m = loadPending(i.key);
  if (!m) throw new Error(`The transcript for item ${n} isn't in this machine's pending folder.`);
  return [`Item ${n}: ${i.title}, ${m.start} to ${m.end}`, "", transcriptLines(m.recordings[0].lines)].join("\n");
}

interface PulledFile {
  decisions?: { text: string; at: string; quote: string }[];
  actions?: { text: string; at: string; quote: string; owner?: string | null; due?: string | null }[];
}

/**
 * An extractor that reads what Claude wrote to `<dir>/<n>.json` ({decisions: [...], actions: [...]}, each with
 * text, at and a verbatim quote), and keeps only what verify() finds in the transcript. No file: no review.
 */
export function pulledFromDir(w: World, dir: string): Extractor {
  const byKey = new Map(loadQueue(w).items.map((i) => [i.key, i.n]));
  return async (m) => {
    const n = byKey.get(m.key);
    const f = n === undefined ? undefined : path.join(dir, `${n}.json`);
    if (!f || !fs.existsSync(f)) return undefined;
    const p = JSON.parse(fs.readFileSync(f, "utf8")) as PulledFile;
    const raw: Omit<Extracted, "id">[] = [
      ...(p.decisions ?? []).map((d) => ({ kind: "decision" as const, text: d.text, at: d.at, quote: d.quote })),
      ...(p.actions ?? []).map((a) => ({ kind: "action" as const, text: a.text, at: a.at, quote: a.quote, owner: a.owner ?? undefined, due: a.due ?? undefined })),
    ];
    return verify(m.recordings[0].lines, raw).items;
  };
}
