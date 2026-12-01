import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import type { Recording, TranscriptLine } from "./types.js";

/**
 * Plaud recordings via Plaud's own MCP server (tools list_files, get_file, get_transcript, get_note).
 * The server signs in once in a browser and keeps its token on this machine; hq only launches it.
 * Configure the launch command in ~/.hq/config.yaml under ingest.plaud.command / args.
 *
 * Plaud doesn't publish its response shapes, so everything here is read defensively and
 * normalised. Check `hq ingest collect --dry-run` output the first time it runs against the real server.
 */
export class PlaudSource {
  private client?: Client;

  constructor(private command: string, private args: string[] = []) {}

  private async connect(): Promise<Client> {
    if (this.client) return this.client;
    const c = new Client({ name: "hq", version: "0.1.0" });
    await c.connect(new StdioClientTransport({ command: this.command, args: this.args }));
    this.client = c;
    return c;
  }

  async close() {
    await this.client?.close();
  }

  private async call(name: string, args: Record<string, unknown>): Promise<unknown> {
    const c = await this.connect();
    const res = (await c.callTool({ name, arguments: args })) as { content?: { type: string; text?: string }[]; structuredContent?: unknown; isError?: boolean };
    if (res.isError) throw new Error(`Plaud ${name}: ${res.content?.map((x) => x.text).join(" ") ?? "error"}`);
    if (res.structuredContent) return res.structuredContent;
    const text = (res.content ?? []).filter((x) => x.type === "text").map((x) => x.text ?? "").join("\n");
    try { return JSON.parse(text); } catch { return text; }
  }

  async list(from: string, to: string, skip: (id: string) => boolean = () => false): Promise<Recording[]> {
    const listed = await this.call("list_files", { date_from: from, date_to: to });
    const files = asArray(listed, ["files", "data", "items", "recordings"]);
    const out: Recording[] = [];
    for (const f of files) {
      const meta = normaliseFile(f);
      if (!meta || skip(meta.id)) continue;
      const tr = await this.call("get_transcript", { file_id: meta.id });
      const lines = normaliseTranscript(tr);
      if (!lines.length) continue; // not transcribed yet; picked up on a later run
      let summary: string | undefined;
      try {
        const note = await this.call("get_note", { file_id: meta.id });
        summary = typeof note === "string" ? note : pickString(note, ["note", "summary", "content", "markdown", "text"]);
      } catch { /* no note yet */ }
      const end = meta.end ?? new Date(Date.parse(meta.start) + (meta.durationSec ?? lastT(lines)) * 1000).toISOString();
      out.push({
        source: "plaud",
        sourceId: meta.id,
        title: meta.title,
        start: meta.start,
        end,
        summary,
        participants: [...new Set(lines.map((l) => l.speaker).filter((s): s is string => Boolean(s)))],
        lines,
      });
    }
    return out;
  }
}

// ---- normalisers (exported for tests) ----

export function asArray(v: unknown, keys: string[]): Record<string, unknown>[] {
  if (Array.isArray(v)) return v as Record<string, unknown>[];
  if (v && typeof v === "object") {
    for (const k of keys) {
      const x = (v as Record<string, unknown>)[k];
      if (Array.isArray(x)) return x as Record<string, unknown>[];
    }
  }
  return [];
}

function pickString(o: unknown, keys: string[]): string | undefined {
  if (!o || typeof o !== "object") return undefined;
  for (const k of keys) {
    const v = (o as Record<string, unknown>)[k];
    if (typeof v === "string" && v.trim()) return v;
  }
  return undefined;
}

function pickNumber(o: Record<string, unknown>, keys: string[]): number | undefined {
  for (const k of keys) {
    const v = o[k];
    if (typeof v === "number") return v;
    if (typeof v === "string" && v.trim() && !Number.isNaN(Number(v))) return Number(v);
  }
  return undefined;
}

function toIso(v: unknown): string | undefined {
  if (v === undefined || v === null || v === "") return undefined;
  if (typeof v === "number") return new Date(v > 1e12 ? v : v * 1000).toISOString();
  const d = new Date(String(v));
  return Number.isNaN(d.getTime()) ? undefined : d.toISOString();
}

export function normaliseFile(f: Record<string, unknown>): { id: string; title: string; start: string; end?: string; durationSec?: number } | undefined {
  const id = pickString(f, ["id", "file_id", "fileId", "uuid"]) ?? (typeof f.id === "number" ? String(f.id) : undefined);
  const start = toIso(f.start_time ?? f.startTime ?? f.created_at ?? f.createdAt ?? f.recorded_at ?? f.date);
  if (!id || !start) return undefined;
  let durationSec = pickNumber(f, ["duration", "duration_sec", "durationSec", "duration_seconds"]);
  if (durationSec && durationSec > 36_000) durationSec = durationSec / 1000; // milliseconds
  return {
    id,
    title: pickString(f, ["title", "name", "filename", "file_name"]) ?? "Plaud recording",
    start,
    end: toIso(f.end_time ?? f.endTime),
    durationSec,
  };
}

export function normaliseTranscript(tr: unknown): TranscriptLine[] {
  if (typeof tr === "string") {
    // "Speaker 1 [00:01:02]: text" or "Speaker 1: text" lines
    return tr.split("\n").map((l) => l.trim()).filter(Boolean).map((l) => {
      const m = /^(.+?)\s*(?:\[(\d+:\d+(?::\d+)?)\])?\s*:\s+(.*)$/.exec(l);
      if (!m) return { t: 0, text: l };
      const t = m[2] ? m[2].split(":").map(Number).reduce((a, b) => a * 60 + b, 0) : 0;
      return { t, speaker: m[1], text: m[3] };
    });
  }
  const segs = asArray(tr, ["segments", "transcript", "utterances", "data", "items"]);
  return segs.map((s) => {
    let t = pickNumber(s, ["start", "start_time", "startTime", "begin", "offset"]) ?? 0;
    if (t > 100_000) t = t / 1000; // ms
    return {
      t,
      speaker: pickString(s, ["speaker", "speaker_name", "speakerName", "label"]),
      text: pickString(s, ["text", "content", "sentence"]) ?? "",
    };
  }).filter((l) => l.text);
}

function lastT(lines: TranscriptLine[]): number {
  return lines.length ? lines[lines.length - 1].t + 30 : 0;
}
