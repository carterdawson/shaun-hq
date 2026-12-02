import fs from "node:fs";
import path from "node:path";
import YAML from "yaml";
import { hqHome } from "../config.js";
import type { World } from "../world.js";
import { overlapShare } from "./merge.js";
import type { LedgerEntry, Meeting, QueueItem } from "./types.js";

// ---------- triage queue (in shaun-hq; titles, times and proposals only) ----------

export interface QueueFile {
  next_n: number;
  items: QueueItem[];
}

export function queuePath(w: World): string {
  return path.join(w.rootDir, "inbox", "triage", "queue.yaml");
}

export function loadQueue(w: World): QueueFile {
  const p = queuePath(w);
  if (!fs.existsSync(p)) return { next_n: 1, items: [] };
  const q = (YAML.parse(fs.readFileSync(p, "utf8")) ?? {}) as Partial<QueueFile>;
  return { next_n: q.next_n ?? 1, items: q.items ?? [] };
}

export function saveQueue(w: World, q: QueueFile): void {
  const p = queuePath(w);
  fs.mkdirSync(path.dirname(p), { recursive: true });
  // keep finished items for two weeks so "what happened to X" can be answered, then drop them
  const cutoff = Date.now() - 14 * 86_400_000;
  q.items = q.items.filter((i) => i.status === "pending" || i.status === "approved" || i.status === "failed" || Date.parse(i.queued_on) > cutoff);
  const header = "# hq triage queue. Written by `hq ingest`; answer with `hq triage answer` or Claude's triage_answer.\n# Recording items hold no transcript text. Review items hold what was pulled from meetings already filed in shaun-hq.\n";
  fs.writeFileSync(p, header + YAML.stringify(q, { lineWidth: 0 }));
}

export function pendingItems(q: QueueFile): QueueItem[] {
  return q.items.filter((i) => i.status === "pending").sort((a, b) => a.n - b.n);
}

/** Find a queued item this meeting belongs to: same key, or overlapping by more than half. */
export function findExisting(q: QueueFile, m: Meeting): QueueItem | undefined {
  return q.items.find((i) => i.key === m.key) ??
    q.items.find((i) => i.status !== "skipped" && overlapShare(i.start, i.end, m.start, m.end) > 0.5);
}

export function nextNumber(q: QueueFile): number {
  if (!pendingItems(q).length) q.next_n = 1;
  return q.next_n++;
}

// ---------- ledger (in shaun-hq; source ids and outcomes only) ----------

export function ledgerPath(w: World): string {
  return path.join(w.rootDir, "inbox", "ledger.jsonl");
}

export function loadLedger(w: World): LedgerEntry[] {
  const p = ledgerPath(w);
  if (!fs.existsSync(p)) return [];
  return fs.readFileSync(p, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l) as LedgerEntry);
}

export function appendLedger(w: World, entries: LedgerEntry[]): void {
  if (!entries.length) return;
  const p = ledgerPath(w);
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.appendFileSync(p, entries.map((e) => JSON.stringify(e)).join("\n") + "\n");
}

export function seenIds(w: World): Set<string> {
  return new Set(loadLedger(w).map((e) => `${e.source}:${e.id}`));
}

// ---------- pending transcripts (this machine only; never committed) ----------

export function pendingDir(): string {
  return path.join(hqHome(), "pending");
}

function safeName(key: string): string {
  return key.replace(/[^\w.-]+/g, "_");
}

export function savePending(m: Meeting): void {
  fs.mkdirSync(pendingDir(), { recursive: true });
  fs.writeFileSync(path.join(pendingDir(), `${safeName(m.key)}.json`), JSON.stringify(m));
}

export function loadPending(key: string): Meeting | undefined {
  const p = path.join(pendingDir(), `${safeName(key)}.json`);
  return fs.existsSync(p) ? (JSON.parse(fs.readFileSync(p, "utf8")) as Meeting) : undefined;
}

export function dropPending(key: string): void {
  fs.rmSync(path.join(pendingDir(), `${safeName(key)}.json`), { force: true });
}

// ---------- answers ----------

export interface Answer {
  n: number;
  /** One pulled item of a review, e.g. "b" in "4b skip". */
  letter?: string;
  decision: string; // yes | skip | <target>
  always: boolean;
}

/**
 * Parse Shaun's reply to the morning list, e.g. "2 yes, 3 btt, 4 skip", "1-3 yes", "all yes",
 * "3 nflight always", or for a review "5 yes, 5b skip". A bare "yes" works when only one item is pending.
 */
export function parseAnswers(text: string, pendingNs: number[]): Answer[] {
  const out: Answer[] = [];
  const parts = text.split(/[,;\n]+|\band\b/i).map((s) => s.trim()).filter(Boolean);
  for (const part of parts) {
    const words = part.split(/\s+/);
    let ns: number[] = [];
    let letter: string | undefined;
    const first = words[0].toLowerCase().replace(/[:.)#]/g, "");
    const lettered = /^(\d+)([a-z])$/.exec(first);
    if (lettered) { ns = [Number(lettered[1])]; letter = lettered[2]; words.shift(); }
    else if (first === "all") { ns = [...pendingNs]; words.shift(); }
    else if (/^\d+-\d+$/.test(first)) {
      const [a, b] = first.split("-").map(Number);
      ns = pendingNs.filter((n) => n >= a && n <= b);
      words.shift();
    } else if (/^\d+$/.test(first)) { ns = [Number(first)]; words.shift(); }
    else if (pendingNs.length === 1) ns = [pendingNs[0]];
    else throw new Error(`Which item does "${part}" mean? Start it with the item's number.`);
    let always = false;
    if (words.length && /^(always|from now on)$/i.test(words[words.length - 1])) { always = true; words.pop(); }
    let decision = words.join(" ").trim().toLowerCase();
    if (/^(y|yes|ok|okay|yep|approve|good|👍)$/.test(decision)) decision = "yes";
    else if (/^(n|no|skip|drop|ignore|delete|nope)$/.test(decision)) decision = "skip";
    if (!decision) throw new Error(`No decision in "${part}".`);
    for (const n of ns) out.push(letter ? { n, letter, decision, always } : { n, decision, always });
  }
  return out;
}
