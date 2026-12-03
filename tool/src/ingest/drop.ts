import fs from "node:fs";
import path from "node:path";
import { normaliseFile, normaliseTranscript, pickString, toIso } from "./plaud.js";
import type { Sources } from "./run.js";
import type { CalEvent, Recording, SourceKind } from "./types.js";
import { parseVtt } from "./vtt.js";

/**
 * A drop folder: recordings and calendar events that something else fetched, as JSON files.
 * This is how the daily job runs as a Claude routine: Claude reads Zoom, Plaud and Google Calendar
 * through its connectors, writes what it got here, and hq takes it from there. No keys on any machine.
 *
 * One file per recording, `{ "source": "zoom" | "plaud", ... }`. The fields can be hq's own
 * (sourceId, title, start, end, lines) or close to what the connector returned:
 *   - id / file_id / uuid, title / topic / name, start_time / start_at, end_time or duration
 *   - the transcript as `vtt` (WebVTT text), or `transcript` (text or a list of segments)
 *   - optionally `summary` (Plaud's note) and `participants`
 * Calendar events go in any file as `{ "events": [...] }`, hq's shape or Google's (summary, start.dateTime,
 * attendees[].email). Files that aren't JSON objects are reported, not guessed at.
 */

export interface Drop {
  recordings: Recording[];
  events: CalEvent[];
  problems: string[];
}

export function readDrop(dir: string): Drop {
  const drop: Drop = { recordings: [], events: [], problems: [] };
  if (!fs.existsSync(dir)) throw new Error(`No drop folder at ${dir}`);
  for (const name of fs.readdirSync(dir).filter((f) => f.endsWith(".json")).sort()) {
    let o: unknown;
    try { o = JSON.parse(fs.readFileSync(path.join(dir, name), "utf8")); }
    catch (e) { drop.problems.push(`${name}: not JSON (${(e as Error).message.slice(0, 60)})`); continue; }
    if (Array.isArray(o)) { drop.problems.push(`${name}: expected an object, got a list`); continue; }
    if (!o || typeof o !== "object") { drop.problems.push(`${name}: expected an object`); continue; }
    const rec = o as Record<string, unknown>;
    if (Array.isArray(rec.events)) {
      for (const e of rec.events) {
        const ev = eventFromJson(e as Record<string, unknown>);
        if (ev) drop.events.push(ev);
      }
      continue;
    }
    const r = recordingFromJson(rec);
    if (typeof r === "string") drop.problems.push(`${name}: ${r}`);
    else if (r) drop.recordings.push(r);
  }
  return drop;
}

/** A recording, a reason it can't be one, or undefined if it has no transcript yet (picked up on a later run). */
export function recordingFromJson(o: Record<string, unknown>): Recording | string | undefined {
  const source = String(o.source ?? "").toLowerCase() as SourceKind;
  if (source !== "zoom" && source !== "plaud") return `source must be "zoom" or "plaud"`;
  const meta = (o.file ?? o.meeting ?? o.recording ?? {}) as Record<string, unknown>;
  const flat: Record<string, unknown> = { ...meta, ...o };
  const id = pickString(flat, ["sourceId", "uuid", "file_id", "fileId", "meeting_uuid", "id"]) ?? (typeof flat.id === "number" ? String(flat.id) : undefined);
  const start = toIso(flat.start ?? flat.start_time ?? flat.startTime ?? flat.start_at ?? flat.recording_start ?? flat.created_at);
  if (!id) return "no id";
  if (!start) return "no start time";
  const base = normaliseFile({ ...flat, id, start_at: start });
  const title = pickString(flat, ["title", "topic", "name", "filename"]) ?? (source === "zoom" ? "Zoom meeting" : "Plaud recording");

  let lines = Array.isArray(o.lines) ? (o.lines as Recording["lines"]) : [];
  if (!lines.length) {
    const vtt = typeof flat.vtt === "string" ? flat.vtt : typeof flat.transcript === "string" && /^WEBVTT/.test(flat.transcript.trim()) ? flat.transcript : undefined;
    lines = vtt ? parseVtt(vtt) : flat.transcript !== undefined ? normaliseTranscript(flat.transcript) : [];
  }
  lines = lines.filter((l) => l && typeof l.text === "string" && l.text.trim());
  if (!lines.length) return undefined;

  // Zoom gives duration in minutes, Plaud in milliseconds; prefer an explicit end
  let end = toIso(flat.end ?? flat.end_time ?? flat.endTime ?? flat.recording_end);
  if (!end && source === "zoom" && typeof flat.duration === "number") end = new Date(Date.parse(start) + flat.duration * 60_000).toISOString();
  if (!end && base?.durationSec) end = new Date(Date.parse(start) + base.durationSec * 1000).toISOString();
  if (!end) end = new Date(Date.parse(start) + (lines[lines.length - 1].t + 30) * 1000).toISOString();

  const summary = typeof flat.summary === "string" ? flat.summary : typeof flat.note === "string" ? flat.note : pickString(flat.note, ["note", "summary", "content", "markdown", "text"]);
  const given = Array.isArray(flat.participants) ? (flat.participants as unknown[]).filter((p): p is string => typeof p === "string") : [];
  return {
    source,
    sourceId: id,
    title,
    start,
    end,
    host: pickString(flat, ["host", "host_email"]),
    summary,
    participants: [...new Set([...given, ...lines.map((l) => l.speaker).filter((s): s is string => Boolean(s))])],
    lines,
  };
}

/** A timed calendar event in hq's shape or Google's; all-day and cancelled events give undefined. */
export function eventFromJson(e: Record<string, unknown>): CalEvent | undefined {
  if (!e || typeof e !== "object" || e.status === "cancelled") return undefined;
  const when = (v: unknown) => (v && typeof v === "object" ? (v as Record<string, unknown>).dateTime : v);
  const start = toIso(when(e.start));
  const end = toIso(when(e.end));
  if (!start || !end || (typeof e.start === "object" && !(e.start as Record<string, unknown>).dateTime)) return undefined;
  const id = pickString(e, ["id", "eventId", "iCalUID", "uid"]);
  if (!id) return undefined;
  const people = (Array.isArray(e.attendees) ? (e.attendees as unknown[]) : []).map((a) => (typeof a === "string" ? a : pickString(a, ["email"]))).filter((x): x is string => Boolean(x));
  const org = e.organizer && typeof e.organizer === "object" ? pickString(e.organizer, ["email"]) : typeof e.organizer === "string" ? e.organizer : undefined;
  return {
    id,
    title: pickString(e, ["title", "summary"]) ?? "(no title)",
    start,
    end,
    attendees: people.map((x) => x.toLowerCase()),
    organizer: org?.toLowerCase(),
    description: pickString(e, ["description"]),
  };
}

/** Sources backed by a drop folder, for collect(). */
export function dropSources(dir: string): Sources & { problems: string[] } {
  const d = readDrop(dir);
  const of = (s: SourceKind) => async (_f: string, _t: string, skip: (id: string) => boolean) => d.recordings.filter((r) => r.source === s && !skip(r.sourceId));
  return {
    problems: d.problems,
    zoom: { list: of("zoom") },
    plaud: { list: of("plaud") },
    calendar: { list: async (from, to) => d.events.filter((e) => e.end >= from && e.start <= to) },
  };
}
