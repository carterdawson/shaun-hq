import fs from "node:fs";
import path from "node:path";
import Anthropic from "@anthropic-ai/sdk";
import { betaZodOutputFormat } from "@anthropic-ai/sdk/helpers/beta/zod";
import { z } from "zod";
import { appendToSection, parseFrontmatter, setSection, stringifyFrontmatter } from "../frontmatter.js";
import { NODE_FILE } from "../world.js";
import type { Extracted, Meeting, TranscriptLine } from "./types.js";
import { fmtTime } from "./vtt.js";

/**
 * Meetings follow the corpus rule: the transcript is the raw source and is never edited. What we take
 * from it (decisions, action items) is derived, cites the line it came from, and is only kept once
 * Shaun approves it.
 */

/** Returns the pulled items, or undefined when there is nothing to go on (the meeting is filed without a review). */
export type Extractor = (m: Meeting, nodeTitle: string) => Promise<Extracted[] | undefined>;

const MAX_CHARS = 400_000;

export function transcriptLines(lines: TranscriptLine[]): string {
  return lines.map((l) => `[${fmtTime(l.t)}] ${l.speaker ?? "Unknown"}: ${l.text}`).join("\n");
}

function seconds(ts: string): number {
  const p = ts.replace(/[[\]]/g, "").trim().split(":").map(Number);
  if (p.some((x) => Number.isNaN(x))) return NaN;
  return p.reduce((a, x) => a * 60 + x, 0);
}

const norm = (s: string) => s.toLowerCase().normalize("NFKD").replace(/[^\p{L}\p{N}]+/gu, " ").trim();

type Raw = Omit<Extracted, "id">;

/**
 * Keep only items whose quote really is in the transcript (3 words or more), and re-point `at`
 * at the line it was found on, nearest the time Claude gave. Returns the kept items and how many were dropped.
 */
export function verify(lines: TranscriptLine[], raw: Raw[]): { items: Extracted[]; dropped: number } {
  const normed = lines.map((l) => norm(l.text));
  const items: Extracted[] = [];
  let dropped = 0;
  for (const r of raw) {
    const q = norm(r.quote ?? "");
    if (q.split(" ").filter(Boolean).length < 3) { dropped++; continue; }
    const want = seconds(r.at ?? "");
    let best = -1;
    normed.forEach((t, i) => {
      if (!t.includes(q)) return;
      if (best < 0 || (Number.isFinite(want) && Math.abs(lines[i].t - want) < Math.abs(lines[best].t - want))) best = i;
    });
    if (best < 0) { dropped++; continue; }
    if (items.length >= 26) { dropped++; continue; }
    items.push({ ...r, id: String.fromCharCode(97 + items.length), at: fmtTime(lines[best].t), owner: r.owner || undefined, due: r.due || undefined });
  }
  return { items, dropped };
}

/** Ask Claude for the decisions made and action items committed to in a meeting, then verify each against the transcript. */
export async function extractWithClaude(
  m: Meeting,
  nodeTitle: string,
  opts: { model?: string; client?: Anthropic } = {},
): Promise<{ items: Extracted[]; dropped: number }> {
  const primary = m.recordings[0];
  const client = opts.client ?? new Anthropic();
  const Item = z.object({
    text: z.string().describe("one plain sentence, in your words"),
    at: z.string().describe("the [HH:MM:SS] of the transcript line it comes from, copied exactly"),
    quote: z.string().describe("4 to 20 words copied verbatim from that line"),
  });
  const Answer = z.object({
    decisions: z.array(Item),
    actions: z.array(Item.extend({
      owner: z.string().nullable().describe("who committed to it, as named in the transcript; null if nobody did"),
      due: z.string().nullable().describe("YYYY-MM-DD if a date or day was said, resolved from the meeting date; else null"),
    })),
  });
  const prompt = [
    `This is the raw transcript of "${m.title}", held ${m.start} (filed under "${nodeTitle}" in Shaun's project tree).`,
    "List the decisions the people in it actually made, and the action items someone actually committed to.",
    "Leave out ideas, options discussed but not settled, and things that were only reported as already done.",
    "Every item must cite the one transcript line it rests on: copy that line's timestamp into `at` and a",
    "verbatim run of words from that line into `quote`. Items whose quote isn't in the transcript are thrown away.",
    "Speech-to-text errors stay as they are in the quote. An empty list is a fine answer.",
    "",
    "<transcript>",
    transcriptLines(primary.lines).slice(0, MAX_CHARS),
    "</transcript>",
  ].join("\n");
  const res = await client.beta.messages.parse({
    model: opts.model ?? "claude-opus-5-5",
    max_tokens: 16000,
    betas: ["server-side-fallback-2026-07-01"],
    fallbacks: "default",
    output_config: { effort: "medium", format: betaZodOutputFormat(Answer) },
    messages: [{ role: "user", content: prompt }],
  });
  if (res.stop_reason === "refusal" || !res.parsed_output) return { items: [], dropped: 0 };
  const a = res.parsed_output;
  const raw: Raw[] = [
    ...a.decisions.map((d) => ({ kind: "decision" as const, ...d })),
    ...a.actions.map((x) => ({ kind: "action" as const, text: x.text, at: x.at, quote: x.quote, owner: x.owner ?? undefined, due: x.due ?? undefined })),
  ];
  return verify(primary.lines, raw);
}

// ---------- writing what was kept ----------

function cite(i: Extracted, transcriptRel: string): string {
  return `[${i.at}](${transcriptRel})`;
}

function actionLine(i: Extracted, transcriptRel: string): string {
  const who = [i.owner, i.due ? `due ${i.due}` : undefined].filter(Boolean).join(", ");
  return `- [ ] ${i.text}${who ? ` (${who})` : ""} (${cite(i, transcriptRel)})`;
}

/** "3a. Decision: ...", for triage lists and PR bodies. */
export function describeItem(i: Extracted, prefix = ""): string {
  const who = i.kind === "action" ? [i.owner, i.due ? `due ${i.due}` : undefined].filter(Boolean).join(", ") : "";
  return `${prefix}${i.id}. ${i.kind === "decision" ? "Decision" : "Action"}${who ? ` (${who})` : ""}: ${i.text} [${i.at}]`;
}

/**
 * Write kept items into the node (Decisions, and Next for actions) and into the meeting's own index.md,
 * and mark the meeting extracted. Paths are relative to `repoRoot`; returns the files changed.
 */
export function applyExtract(
  repoRoot: string,
  nodeRel: string,
  meetingRel: string, // the meeting folder, relative to the node folder ("meetings/<base>")
  meetingTitle: string,
  items: Extracted[],
  date: string,
  opts: { note?: string } = {},
): string[] {
  const nodeFile = path.join(repoRoot, nodeRel, NODE_FILE);
  const meetingFile = path.join(repoRoot, nodeRel, meetingRel, "index.md");
  const fromNode = path.posix.join(meetingRel, "transcript.md");

  const node = parseFrontmatter(fs.readFileSync(nodeFile, "utf8"));
  let body = node.body;
  for (const i of items) {
    if (i.kind === "decision") body = appendToSection(body, "Decisions", `- ${date}: ${i.text} (${cite(i, fromNode)}, ${meetingTitle})`);
    else body = appendToSection(body, "Next", actionLine(i, fromNode));
  }
  const kept = items.length;
  body = appendToSection(body, "Log", `- ${date}: ${kept ? `kept ${kept} item${kept === 1 ? "" : "s"}` : "nothing kept"} from [${meetingTitle}](${path.posix.join(meetingRel, "index.md")})`);
  fs.writeFileSync(nodeFile, stringifyFrontmatter(node.data, body));

  const mt = parseFrontmatter(fs.readFileSync(meetingFile, "utf8"));
  const decisions = items.filter((i) => i.kind === "decision");
  const actions = items.filter((i) => i.kind === "action");
  const none = opts.note ?? "None kept.";
  let mb = setSection(mt.body, "Decisions", decisions.length ? decisions.map((i) => `- ${i.text} (${cite(i, "transcript.md")}): "${i.quote}"`).join("\n") : none);
  mb = setSection(mb, "Action items", actions.length ? actions.map((i) => `${actionLine(i, "transcript.md")}: "${i.quote}"`).join("\n") : none);
  fs.writeFileSync(meetingFile, stringifyFrontmatter({ ...mt.data, extracted: true }, mb));

  return [path.posix.join(nodeRel, NODE_FILE), path.posix.join(nodeRel, meetingRel, "index.md")];
}
