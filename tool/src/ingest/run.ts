import path from "node:path";
import { commit, syncPush } from "../git.js";
import { today } from "../ops.js";
import { applyExtract, describeItem, extractWithClaude, type Extractor } from "./extract.js";
import { rulesPath, saveRule, type Rule } from "./route.js";
import type { World } from "../world.js";
import { GoogleCalendar, IcsCalendar } from "./calendar.js";
import { fileMeeting, resolveTarget } from "./file.js";
import { mergeRecordings } from "./merge.js";
import { PlaudSource } from "./plaud.js";
import {
  appendLedger, dropPending, findExisting, loadPending, loadQueue, nextNumber, parseAnswers,
  pendingItems, queuePath, ledgerPath, saveQueue, savePending, seenIds, type QueueFile,
} from "./queue.js";
import { propose } from "./route.js";
import type { CalEvent, Extracted, LedgerEntry, Meeting, QueueItem, Recording } from "./types.js";
import { ZoomSource } from "./zoom.js";

export interface Sources {
  zoom?: { list(from: string, to: string, skip: (id: string) => boolean): Promise<Recording[]> };
  plaud?: { list(from: string, to: string, skip: (id: string) => boolean): Promise<Recording[]>; close?(): Promise<void> };
  calendar?: { list(fromIso: string, toIso: string): Promise<CalEvent[]> };
}

/** Build the sources this machine is set up for (env vars + ~/.hq/config.yaml). */
export function sourcesFromConfig(w: World): Sources {
  const cfg = w.local.ingest ?? {};
  const s: Sources = {};
  if (cfg.zoom?.enabled !== false && ZoomSource.configured()) s.zoom = new ZoomSource();
  if (cfg.plaud?.enabled === true || (cfg.plaud?.enabled !== false && cfg.plaud?.command)) {
    s.plaud = new PlaudSource(cfg.plaud?.command ?? PlaudSource.defaultCommand, cfg.plaud?.command ? cfg.plaud.args ?? [] : PlaudSource.defaultArgs);
  }
  if (cfg.calendar?.enabled !== false) {
    if (IcsCalendar.configured()) s.calendar = new IcsCalendar(process.env.GOOGLE_CALENDAR_ICS!);
    else if (GoogleCalendar.configured()) s.calendar = new GoogleCalendar(cfg.calendar?.calendarId);
  }
  return s;
}

const ymd = (d: Date) => d.toISOString().slice(0, 10);

export interface CollectReport {
  found: number;
  queued: QueueItem[];
  attached: { item: number; source: string }[];
  autoFiled: string[];
  errors: string[];
}

/** Pull new recordings, merge duplicates, propose a home for each, and add them to the triage queue. */
export async function collect(w: World, sources: Sources, opts: { days?: number; now?: Date; llm?: boolean; dryRun?: boolean } = {}): Promise<CollectReport> {
  const now = opts.now ?? new Date();
  const days = opts.days ?? w.local.ingest?.lookbackDays ?? 3;
  const from = new Date(now.getTime() - days * 86_400_000);
  const seen = seenIds(w);
  const skip = (src: string) => (id: string) => seen.has(`${src}:${id}`);
  const report: CollectReport = { found: 0, queued: [], attached: [], autoFiled: [], errors: [] };

  const recs: Recording[] = [];
  for (const [name, src] of [["zoom", sources.zoom], ["plaud", sources.plaud]] as const) {
    if (!src) continue;
    try { recs.push(...(await src.list(ymd(from), ymd(now), skip(name)))); }
    catch (e) { report.errors.push(`${name}: ${(e as Error).message}`); }
  }
  await sources.plaud?.close?.();
  report.found = recs.length;
  if (!recs.length) return report;

  let events: CalEvent[] = [];
  if (sources.calendar) {
    const starts = recs.map((r) => Date.parse(r.start));
    const ends = recs.map((r) => Date.parse(r.end));
    try { events = await sources.calendar.list(new Date(Math.min(...starts) - 3_600_000).toISOString(), new Date(Math.max(...ends) + 3_600_000).toISOString()); }
    catch (e) { report.errors.push(`calendar: ${(e as Error).message}`); }
  }

  const meetings = mergeRecordings(recs, events);
  const q = loadQueue(w);
  const ledger: LedgerEntry[] = [];
  const at = now.toISOString();
  const llm = opts.llm ?? w.local.ingest?.llm?.enabled ?? true;

  for (const m of meetings) {
    const existing = findExisting(q, m);
    if (existing && existing.status !== "skipped") {
      // a second copy of a meeting we already have (e.g. Plaud finished transcribing after Zoom)
      if (existing.status === "filed" && existing.filed_to) {
        const extra = { ...m, title: existing.title, start: existing.start, end: existing.end, key: existing.key };
        if (!opts.dryRun) {
          try {
            const node = resolveTarget(w, existing.filed_to);
            const res = await fileMeeting(w, extra, node, { extraOnly: true });
            report.autoFiled.push(`${m.recordings.map((r) => r.source).join("+")} copy of "${existing.title}" → ${res.target}`);
          } catch (e) { report.errors.push(`late copy of ${existing.title}: ${(e as Error).message}`); }
        }
      } else {
        const prev = loadPending(existing.key);
        const merged: Meeting = prev ? { ...prev, recordings: [...prev.recordings, ...m.recordings] } : m;
        merged.recordings.sort((a, b) => (a.source === "zoom" ? 0 : 1) - (b.source === "zoom" ? 0 : 1));
        if (!opts.dryRun) savePending({ ...merged, key: existing.key });
        for (const r of m.recordings) {
          if (!existing.sources.some((s) => s.source === r.source && s.id === r.sourceId)) existing.sources.push({ source: r.source, id: r.sourceId });
          report.attached.push({ item: existing.n, source: r.source });
        }
      }
      for (const r of m.recordings) ledger.push({ source: r.source, id: r.sourceId, key: existing.key, status: existing.status === "filed" ? "filed" : "queued", target: existing.filed_to?.split(":")[0], at });
      continue;
    }
    const proposal = await propose(w, m, { llm, model: w.local.ingest?.llm?.model, includeExcerpt: w.local.ingest?.llm?.includeExcerpt });
    const item: QueueItem = {
      n: nextNumber(q),
      key: m.key,
      title: m.title,
      start: m.start,
      end: m.end,
      sources: m.recordings.map((r) => ({ source: r.source, id: r.sourceId })),
      attendees: m.event?.attendees.length,
      proposal,
      status: "pending",
      queued_on: at,
    };
    q.items.push(item);
    report.queued.push(item);
    if (!opts.dryRun) savePending(m);
    for (const r of m.recordings) ledger.push({ source: r.source, id: r.sourceId, key: m.key, status: "queued", at });
  }

  if (!opts.dryRun) {
    saveQueue(w, q);
    appendLedger(w, ledger);
    commitInbox(w, `hq ingest: ${report.queued.length} new, ${report.attached.length} merged`);
  }
  return report;
}

export function commitInbox(w: World, message: string, extra: string[] = []) {
  const ok = commit(w.rootDir, [queuePath(w), ledgerPath(w), rulesPath(w), ...extra.map((p) => path.join(w.rootDir, p))], message);
  if (ok && (w.local.push ?? true)) {
    try { syncPush(w.rootDir); } catch (e) { console.error(`(push failed: ${(e as Error).message})`); }
  }
}

/**
 * Record Shaun's answers in the queue. "always" also writes a routing rule for that meeting title.
 * Review items (what was pulled from a filed meeting) are settled here as soon as every item has an answer:
 * kept ones go into the node and the meeting notes, in one commit.
 */
export function answer(w: World, text: string): { applied: { n: number; title: string; decision: string }[]; rules: string[]; kept: string[] } {
  const q = loadQueue(w);
  const pend = pendingItems(q);
  const answers = parseAnswers(text, pend.map((i) => i.n));
  const applied: { n: number; title: string; decision: string }[] = [];
  const rules: string[] = [];
  const kept: string[] = [];
  const touched: string[] = [];
  const reviews = new Map<number, { item: QueueItem; whole?: "yes" | "skip" }>();
  for (const a of answers) {
    const item = pend.find((i) => i.n === a.n);
    if (!item) throw new Error(`There's no pending item ${a.n}.`);

    if (item.kind === "review") {
      if (a.decision !== "yes" && a.decision !== "skip") throw new Error(`Item ${a.n} is a list of pulled items: answer it with yes or skip ("${a.n} yes", "${a.n}b skip").`);
      const r = reviews.get(a.n) ?? { item };
      if (a.letter) {
        if (!item.items?.some((x) => x.id === a.letter)) throw new Error(`Item ${a.n} has no ${a.letter}.`);
        const keep = a.decision === "yes";
        item.kept = [...new Set([...(item.kept ?? []).filter((l) => keep || l !== a.letter), ...(keep ? [a.letter] : [])])];
        item.dropped = [...new Set([...(item.dropped ?? []).filter((l) => !keep || l !== a.letter), ...(keep ? [] : [a.letter])])];
      } else r.whole = a.decision;
      reviews.set(a.n, r);
      applied.push({ n: a.n, title: item.title, decision: `${a.letter ?? ""}${a.letter ? " " : ""}${a.decision}` });
      continue;
    }

    if (a.letter) throw new Error(`Item ${a.n} is a recording; answer it without a letter.`);
    let decision = a.decision;
    if (decision === "yes" && item.proposal.skip) decision = "skip";
    if (decision !== "skip") {
      const target = decision === "yes" ? item.proposal.target : decision;
      if (!target) throw new Error(`Item ${a.n} has no proposal. Say where it goes, e.g. "${a.n} nflight".`);
      const node = resolveTarget(w, target); // validate now, so a typo is caught before filing
      if (decision !== "yes") decision = `${node.mount.name}:${node.meta.id}`;
      if (a.always) {
        const rule: Rule = { name: `"${item.title}" → ${node.meta.id}`, title: `^${escapeRe(item.title)}$`, to: `${node.mount.name}:${node.meta.id}` };
        saveRule(w, rule);
        rules.push(rule.name);
      }
    } else if (a.always) {
      const rule: Rule = { name: `"${item.title}" → skip`, title: `^${escapeRe(item.title)}$`, to: "skip" };
      saveRule(w, rule);
      rules.push(rule.name);
    }
    item.decision = decision;
    applied.push({ n: a.n, title: item.title, decision });
  }

  // settle reviews that now have an answer for every pulled item
  for (const { item, whole } of reviews.values()) {
    const all = item.items ?? [];
    const decided = new Set([...(item.kept ?? []), ...(item.dropped ?? [])]);
    if (!whole && !all.every((x) => decided.has(x.id))) continue;
    const keep: Extracted[] = all.filter((x) =>
      item.kept?.includes(x.id) || (!item.dropped?.includes(x.id) && whole !== "skip"));
    const node = w.get(item.node!);
    touched.push(...applyExtract(w.rootDir, node.rel, item.meeting!, item.title, keep, today()));
    item.status = keep.length ? "filed" : "skipped";
    item.decision = keep.length ? `kept ${keep.map((x) => x.id).join("")}` : "skip";
    kept.push(`${item.n}. ${item.title}: ${keep.length ? `kept ${keep.length} of ${all.length}` : "nothing kept"}`);
  }

  saveQueue(w, q);
  commitInbox(w, `hq triage: ${answers.map((a) => `${a.n}${a.letter ?? ""} ${a.decision}`).join(", ")}`, touched);
  return { applied, rules, kept };
}

function escapeRe(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

export interface FileReport {
  filed: { n: number; title: string; target: string; link?: string; note?: string }[];
  skipped: { n: number; title: string }[];
  failed: { n: number; title: string; error: string }[];
}

/** Pull decisions and action items with Claude, unless this machine or the target repo turned that off. */
export function extractorFor(w: World, mountExtract: boolean | undefined): Extractor | undefined {
  const cfg = w.local.ingest ?? {};
  if (mountExtract === false || cfg.extract === false || cfg.llm?.enabled === false) return undefined;
  if (!process.env.ANTHROPIC_API_KEY) return undefined;
  return async (m, nodeTitle) => (await extractWithClaude(m, nodeTitle, { model: cfg.llm?.model })).items;
}

/**
 * File every queue item that has a decision. Each filed meeting also has its decisions and action items
 * pulled from the transcript: in shaun-hq they become a review item for the next triage; elsewhere they go in the PR/MR.
 */
export async function fileDecided(w: World, opts: { dryRun?: boolean; extractor?: Extractor | null } = {}): Promise<FileReport> {
  const q: QueueFile = loadQueue(w);
  const report: FileReport = { filed: [], skipped: [], failed: [] };
  const ledger: LedgerEntry[] = [];
  const at = new Date().toISOString();
  for (const item of [...q.items]) {
    if (item.kind === "review") continue;
    if (!item.decision || (item.status !== "pending" && item.status !== "approved" && item.status !== "failed")) continue;
    if (item.decision === "skip") {
      if (!opts.dryRun) {
        item.status = "skipped";
        dropPending(item.key);
        for (const s of item.sources) ledger.push({ source: s.source, id: s.id, key: item.key, status: "skipped", at });
      }
      report.skipped.push({ n: item.n, title: item.title });
      continue;
    }
    const target = item.decision === "yes" ? item.proposal.target : item.decision;
    try {
      if (!target) throw new Error("no target");
      const node = resolveTarget(w, target);
      const m = loadPending(item.key);
      if (!m) throw new Error("transcript isn't on this machine (it may have been filed from another one)");
      if (opts.dryRun) { report.filed.push({ n: item.n, title: item.title, target: `${node.mount.name}:${node.meta.id}`, note: "dry run" }); continue; }
      const meeting = { ...m, title: item.title };
      // a repo with extract: false (btt-hq) never gets extraction, whoever supplies the extractor
      const allowed = node.mount.extract !== false && w.local.ingest?.extract !== false;
      const extractor = !allowed || opts.extractor === null ? undefined : opts.extractor ?? extractorFor(w, node.mount.extract);
      let pulled: Extracted[] | undefined;
      let extractNote: string | undefined;
      if (extractor) {
        try { pulled = await extractor(meeting, node.meta.title); }
        catch (e) { extractNote = `couldn't pull decisions (${(e as Error).message.slice(0, 80)})`; }
      }
      const res = await fileMeeting(w, meeting, node, { extract: pulled });
      const review = node.mount.review ?? (node.mount.name === w.mounts.root ? "commit" : "pr");
      if (pulled?.length && review === "commit") {
        q.items.push({
          n: nextNumber(q),
          kind: "review",
          key: `${item.key}#review`,
          title: item.title,
          start: item.start,
          end: item.end,
          sources: [],
          proposal: { by: "claude", reason: "pulled from the transcript" },
          status: "pending",
          queued_on: at,
          meeting: res.meeting,
          node: node.meta.id,
          items: pulled,
        });
      }
      item.status = "filed";
      item.filed_to = res.target;
      item.link = res.link;
      delete item.error;
      dropPending(item.key);
      for (const s of item.sources) ledger.push({ source: s.source, id: s.id, key: item.key, status: "filed", target: node.mount.name, at });
      const notes = [res.note, extractNote, pulled?.length ? `${pulled.length} item${pulled.length === 1 ? "" : "s"} pulled${review === "commit" ? " for review" : " into the PR"}` : undefined].filter(Boolean);
      report.filed.push({ n: item.n, title: item.title, target: res.target, link: res.link, note: notes.join("; ") || undefined });
    } catch (e) {
      item.status = "failed";
      item.error = (e as Error).message.slice(0, 200);
      report.failed.push({ n: item.n, title: item.title, error: item.error });
    }
  }
  if (!opts.dryRun) {
    saveQueue(w, q);
    appendLedger(w, ledger);
    commitInbox(w, `hq file: ${report.filed.length} filed, ${report.skipped.length} skipped`);
  }
  return report;
}

/** The daily job: file anything already decided, then collect what's new. */
export async function daily(w: World, sources = sourcesFromConfig(w), opts: { now?: Date; llm?: boolean } = {}) {
  const filed = await fileDecided(w);
  const collected = await collect(w, sources, opts);
  return { filed, collected };
}

/** Text for the morning triage message: only the items that still need Shaun. */
export function triageText(w: World, tz = w.local.timezone ?? "America/Los_Angeles"): string {
  const pend = pendingItems(loadQueue(w)).filter((i) => !i.decision);
  if (!pend.length) return "Nothing to file or review.";
  const when = (iso: string) => new Intl.DateTimeFormat("en-US", { timeZone: tz, weekday: "short", hour: "numeric", minute: "2-digit" }).format(new Date(iso));
  const recs = pend.filter((i) => i.kind !== "review");
  const reviews = pend.filter((i) => i.kind === "review");
  const out: string[] = [];
  if (recs.length) {
    out.push(`${recs.length} recording${recs.length === 1 ? "" : "s"} to file.`, "");
    for (const i of recs) {
      const where = i.proposal.skip ? "→ skip" : i.proposal.target ? `→ ${i.proposal.target.split(":")[1]}` : "→ ?";
      const srcs = [...new Set(i.sources.map((s) => s.source))].join("+");
      out.push(`${i.n}. ${i.title}, ${when(i.start)} (${srcs}) ${where}: ${i.proposal.reason}`);
    }
    out.push("");
  }
  if (reviews.length) {
    out.push(`${reviews.length} meeting${reviews.length === 1 ? "" : "s"} with decisions and action items to check.`, "");
    for (const i of reviews) {
      const left = (i.items ?? []).filter((x) => !i.kept?.includes(x.id) && !i.dropped?.includes(x.id));
      out.push(`${i.n}. ${i.title}, ${when(i.start)} (filed under ${i.node}):`);
      for (const x of left) out.push(`   ${describeItem(x, String(i.n))}`);
    }
    out.push("");
  }
  out.push('Answer like "1 yes, 2 btt, 3 skip". Add "always" to make it a rule.');
  if (reviews.length) out.push(`For pulled items, "${reviews[0].n} yes" keeps them all and "${reviews[0].n}b skip" drops one.`);
  return out.join("\n");
}
