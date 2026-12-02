import fs from "node:fs";
import path from "node:path";
import YAML from "yaml";
import Anthropic from "@anthropic-ai/sdk";
import { betaZodOutputFormat } from "@anthropic-ai/sdk/helpers/beta/zod";
import { z } from "zod";
import type { World } from "../world.js";
import type { Meeting, Proposal } from "./types.js";

export interface Rule {
  name: string;
  /** Case-insensitive regex on the meeting title. */
  title?: string;
  attendee?: string[];
  attendee_domain?: string[];
  source?: "zoom" | "plaud";
  /** "<mount>:<node-id>", or "skip" for recordings that never get filed (e.g. podcast tapings). */
  to: string;
}

export function rulesPath(w: World): string {
  return path.join(w.rootDir, "ingest", "rules.yaml");
}

export function loadRules(w: World): Rule[] {
  const p = rulesPath(w);
  if (!fs.existsSync(p)) return [];
  return ((YAML.parse(fs.readFileSync(p, "utf8")) ?? {}).rules ?? []) as Rule[];
}

export function saveRule(w: World, rule: Rule): void {
  const p = rulesPath(w);
  const doc = fs.existsSync(p) ? YAML.parse(fs.readFileSync(p, "utf8")) ?? {} : {};
  doc.rules = [...(doc.rules ?? []), rule];
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, YAML.stringify(doc, { lineWidth: 0 }));
}

function attendees(m: Meeting): string[] {
  return (m.event?.attendees ?? []).map((a) => a.toLowerCase());
}

export function ruleMatches(rule: Rule, m: Meeting): boolean {
  if (rule.title && !new RegExp(rule.title, "i").test(m.title)) return false;
  const att = attendees(m);
  if (rule.attendee?.length && !rule.attendee.some((a) => att.includes(a.toLowerCase()))) return false;
  if (rule.attendee_domain?.length && !att.some((a) => rule.attendee_domain!.some((d) => a.endsWith(`@${d.toLowerCase()}`)))) return false;
  if (rule.source && !m.recordings.some((r) => r.source === rule.source)) return false;
  return Boolean(rule.title || rule.attendee?.length || rule.attendee_domain?.length || rule.source);
}

export function byRules(rules: Rule[], m: Meeting): Proposal | undefined {
  const r = rules.find((x) => ruleMatches(x, m));
  if (!r) return undefined;
  if (r.to.trim().toLowerCase() === "skip") return { by: "rule", rule: r.name, skip: true, reason: `rule "${r.name}" says skip` };
  return { target: r.to, by: "rule", rule: r.name, reason: `rule "${r.name}"` };
}

/** Every node a meeting could be filed under, as "<mount>:<id>". */
export function candidates(w: World): { target: string; title: string; type: string; path: string }[] {
  return [...w.nodes.values()]
    .filter((n) => n.meta.status !== "done" && n.meta.type !== "practice")
    .map((n) => ({ target: `${n.mount.name}:${n.meta.id}`, title: n.meta.title, type: n.meta.type, path: w.pathOf(n) }));
}

/** Ask Claude which node a meeting belongs under. Returns a proposal with a one-line reason, or "none". */
export async function byClaude(
  w: World,
  m: Meeting,
  opts: { model?: string; includeExcerpt?: boolean; client?: Anthropic } = {},
): Promise<Proposal> {
  const cands = candidates(w);
  if (!cands.length) return { by: "none", reason: "no nodes to file under" };
  const client = opts.client ?? new Anthropic();
  const ids = cands.map((c) => c.target) as [string, ...string[]];
  // corpora with their own ingest (e.g. Raising Men episodes): flag those recordings rather than file them
  const corpora = w.corpora.filter((c) => c.mount.recordings).map((c) => ({ name: c.mount.name, what: c.mount.recordings! }));
  const Answer = z.object({
    target: z.enum([...ids, "none"] as [string, ...string[]]),
    confidence: z.enum(["high", "medium", "low"]),
    reason: z.string(),
    ...(corpora.length ? { corpus_recording: z.enum(["no", ...corpora.map((c) => c.name)] as [string, ...string[]]) } : {}),
  });

  const p = m.recordings[0];
  const excerpt = opts.includeExcerpt === false
    ? ""
    : (m.recordings.find((r) => r.summary)?.summary?.slice(0, 2000) ??
      p.lines.slice(0, 40).map((l) => `${l.speaker ?? "?"}: ${l.text}`).join("\n").slice(0, 3000));

  const prompt = [
    "Decide where this meeting's transcript should be filed in Shaun's project tree.",
    "Pick the most specific node the meeting is mainly about. If it spans several, pick the one most of the time went to.",
    "Answer \"none\" if nothing fits. Keep the reason to one short sentence that names the evidence (title, attendees or what was discussed).",
    ...(corpora.length
      ? [
        "",
        "Some recordings belong to a separate knowledge corpus that has its own ingest, and must not be filed here.",
        "If this recording is one of these, set corpus_recording to its name (and still pick the closest node); otherwise \"no\".",
        ...corpora.map((c) => `- ${c.name}: ${c.what}`),
        "Meetings about running the corpus's business (planning, partners, money) are not corpus recordings.",
      ]
      : []),
    "",
    "Nodes (target | title | type | path):",
    ...cands.map((c) => `${c.target} | ${c.title} | ${c.type} | ${c.path}`),
    "",
    "Meeting:",
    `title: ${m.title}`,
    `when: ${m.start} to ${m.end}`,
    `recorded by: ${m.recordings.map((r) => r.source).join(", ")}`,
    m.event ? `calendar attendees: ${m.event.attendees.join(", ") || "(none)"}` : "no calendar event matched",
    `speakers: ${[...new Set(m.recordings.flatMap((r) => r.participants ?? []))].join(", ") || "(unknown)"}`,
    excerpt ? `\nopening of the conversation or summary:\n${excerpt}` : "",
  ].join("\n");

  const res = await client.beta.messages.parse({
    model: opts.model ?? "claude-opus-5-5",
    max_tokens: 4000,
    betas: ["server-side-fallback-2026-07-01"],
    fallbacks: "default",
    output_config: { effort: "low", format: betaZodOutputFormat(Answer) },
    messages: [{ role: "user", content: prompt }],
  });
  if (res.stop_reason === "refusal") return { by: "none", reason: "Claude declined to classify this one" };
  const a = res.parsed_output;
  if (!a) return { by: "none", reason: "no usable answer from Claude" };
  const corpus = (a as { corpus_recording?: string }).corpus_recording;
  if (corpus && corpus !== "no") {
    return { by: "claude", skip: true, corpus, reason: `looks like a ${corpus} recording, which ${corpus}'s own ingest handles: ${a.reason}` };
  }
  if (a.target === "none") return { by: "claude", reason: a.reason };
  return { target: a.target, by: "claude", reason: `${a.reason} (${a.confidence})` };
}

export async function propose(
  w: World,
  m: Meeting,
  opts: { rules?: Rule[]; llm?: boolean; model?: string; includeExcerpt?: boolean; client?: Anthropic } = {},
): Promise<Proposal> {
  const r = byRules(opts.rules ?? loadRules(w), m);
  if (r) return r;
  if (opts.llm === false) return { by: "none", reason: "no rule matched" };
  try {
    return await byClaude(w, m, opts);
  } catch (e) {
    return { by: "none", reason: `no rule matched; Claude unavailable (${(e as Error).message.slice(0, 80)})` };
  }
}
