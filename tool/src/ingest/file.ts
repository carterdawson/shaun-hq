import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { appendToSection, parseFrontmatter, stringifyFrontmatter } from "../frontmatter.js";
import { git, hasRemote, isRepo, parseRemote } from "../git.js";
import { slugify } from "../ops.js";
import { NODE_FILE, type HqNode, type World } from "../world.js";
import { applyExtract, describeItem } from "./extract.js";
import { fmtTime } from "./vtt.js";
import type { Extracted, Meeting, Recording } from "./types.js";

/** Resolve a triage target: "<mount>:<id>", a node id, or a repo name/alias (its root node). */
export function resolveTarget(w: World, token: string): HqNode {
  const t = token.trim();
  if (t.includes(":")) {
    const [mount, id] = t.split(":");
    if (w.mount(mount)?.kind === "corpus") throw new Error(`${mount} is a corpus with its own ingest; hq doesn't file into it.`);
    const n = w.nodes.get(id);
    if (!n) throw new Error(`No node "${id}".`);
    if (w.mount(mount)?.name !== n.mount.name) throw new Error(`Node "${id}" isn't in ${mount}.`);
    return n;
  }
  const byId = w.nodes.get(t) ?? w.nodes.get(slugify(t));
  if (byId) return byId;
  const m = w.mount(t);
  if (m?.kind === "corpus") throw new Error(`${m.name} is a corpus with its own ingest; hq doesn't file into it.`);
  if (m) {
    const root = w.mountRoot(m);
    if (root) return root;
    throw new Error(`${m.name} isn't on this machine yet.`);
  }
  throw new Error(`"${token}" isn't a node or a repo I know.`);
}

function localParts(iso: string, tz: string) {
  const f = new Intl.DateTimeFormat("en-CA", { timeZone: tz, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hour12: false });
  const p = Object.fromEntries(f.formatToParts(new Date(iso)).map((x) => [x.type, x.value]));
  return { date: `${p.year}-${p.month}-${p.day}`, hhmm: `${p.hour === "24" ? "00" : p.hour}${p.minute}` };
}

function humanWhen(iso: string, tz: string): string {
  return new Intl.DateTimeFormat("en-US", { timeZone: tz, weekday: "short", month: "short", day: "numeric", year: "numeric", hour: "numeric", minute: "2-digit", timeZoneName: "short" }).format(new Date(iso));
}

export function meetingBaseName(m: Meeting, tz: string): string {
  const { date, hhmm } = localParts(m.start, tz);
  return `${date}-${hhmm}-${slugify(m.title) || "meeting"}`;
}

const SOURCE_NAME: Record<string, string> = { zoom: "Zoom", plaud: "Plaud" };

function transcriptName(r: Recording, primary: boolean): string {
  return primary ? "transcript.md" : `transcript-${r.source}.md`;
}

/** A raw transcript file: OKF `type: transcript`, one timestamped line per turn, never edited after filing. */
function transcriptFile(m: Meeting, r: Recording, primary: boolean, tz: string): { name: string; content: string } {
  const meta = {
    type: "transcript",
    title: `${m.title}: ${SOURCE_NAME[r.source] ?? r.source} transcript`,
    description: "Raw transcript as the recorder produced it. Never edited; what we take from it lives in index.md.",
    timestamp: localParts(r.start, tz).date,
    meeting: `[${m.title}](index.md)`,
    source: r.source,
    source_id: r.sourceId,
    start: r.start,
    end: r.end,
    speakers: [...new Set(r.lines.map((l) => l.speaker).filter(Boolean))],
  };
  const body = r.lines.map((l) => `[${fmtTime(l.t)}] ${l.speaker ?? "Unknown"}: ${l.text}`).join("\n\n");
  return { name: transcriptName(r, primary), content: stringifyFrontmatter(meta, `${body}\n`) };
}

export type ExtractState = { items?: Extracted[]; mode: "none" | "empty" | "review" | "kept" };

const SECTION_TEXT: Record<ExtractState["mode"], string> = {
  none: "Not extracted.",
  empty: "None found in the transcript.",
  review: "Waiting for review in the morning triage.",
  kept: "None kept.",
};

/**
 * The files for one meeting, inside its own folder (meetings/<base>/): index.md (OKF `type: meeting`,
 * the derived notes), transcript.md (the primary recording, raw) and transcript-<source>.md for each extra copy.
 */
export function renderMeeting(m: Meeting, node: HqNode, tz: string, opts: { extraOnly?: boolean; extract?: ExtractState } = {}): { folder: string; files: { name: string; content: string }[] } {
  const folder = meetingBaseName(m, tz);
  if (opts.extraOnly) return { folder, files: m.recordings.map((r) => transcriptFile(m, r, false, tz)) };
  const [primary, ...rest] = m.recordings;
  const summary = m.recordings.find((r) => r.summary);
  const state = opts.extract?.mode ?? "none";
  const meta = {
    type: "meeting",
    title: m.title,
    description: `Meeting on ${localParts(m.start, tz).date}, filed under ${node.meta.title}.`,
    timestamp: localParts(m.start, tz).date,
    start: m.start,
    end: m.end,
    node: node.meta.id,
    calendar_event: m.event?.id,
    attendees: m.event?.attendees?.length ? m.event.attendees : undefined,
    speakers: [...new Set(m.recordings.flatMap((r) => r.participants ?? []))],
    sources: m.recordings.map((r) => ({ source: r.source, id: r.sourceId })),
    extracted: state === "empty",
  };
  const body = [
    `# ${m.title}`,
    "",
    `${humanWhen(m.start, tz)}. Filed under ${node.meta.title}.`,
    "",
    "## Transcripts",
    "",
    `- [${SOURCE_NAME[primary.source] ?? primary.source} transcript](transcript.md)`,
    ...rest.map((r) => `- [${SOURCE_NAME[r.source] ?? r.source} transcript](${transcriptName(r, false)})`),
    "",
    ...(summary?.summary ? [`## Summary from ${SOURCE_NAME[summary.source] ?? summary.source}`, "", summary.summary.trim(), ""] : []),
    "## Decisions",
    "",
    SECTION_TEXT[state],
    "",
    "## Action items",
    "",
    SECTION_TEXT[state],
    "",
  ].join("\n");
  return {
    folder,
    files: [
      { name: "index.md", content: stringifyFrontmatter(meta, body) },
      transcriptFile(m, primary, true, tz),
      ...rest.map((r) => transcriptFile(m, r, false, tz)),
    ],
  };
}

export interface FileResult {
  target: string;
  files: string[];
  /** The meeting folder, relative to the node folder ("meetings/<base>"). */
  meeting: string;
  branch?: string;
  link?: string;
  note?: string;
}

function defaultBranch(dir: string): string {
  const ref = git(dir, ["symbolic-ref", "--short", "refs/remotes/origin/HEAD"], { allowFail: true });
  if (ref) return ref.replace(/^origin\//, "");
  return git(dir, ["rev-parse", "--abbrev-ref", "HEAD"]);
}

async function openReview(w: World, node: HqNode, branch: string, base: string, title: string, body: string): Promise<string | undefined> {
  const m = node.mount;
  const remote = m.url ?? git(m.dir!, ["remote", "get-url", "origin"], { allowFail: true });
  const r = remote ? parseRemote(remote) : undefined;
  if (!r) return undefined;
  if ((m.host ?? (r.host.includes("github") ? "github" : "gitlab")) === "github") {
    const token = process.env.GITHUB_TOKEN ?? process.env.GH_TOKEN;
    if (!token) return undefined;
    const res = await fetch(`https://api.github.com/repos/${r.project}/pulls`, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}`, Accept: "application/vnd.github+json", "User-Agent": "hq" },
      body: JSON.stringify({ title, head: branch, base, body }),
    });
    if (!res.ok) throw new Error(`GitHub PR: HTTP ${res.status}`);
    return ((await res.json()) as { html_url: string }).html_url;
  }
  const token = process.env.GITLAB_TOKEN;
  if (!token) return undefined;
  const res = await fetch(`https://${r.host}/api/v4/projects/${encodeURIComponent(r.project)}/merge_requests`, {
    method: "POST",
    headers: { "PRIVATE-TOKEN": token, "Content-Type": "application/json" },
    body: JSON.stringify({ source_branch: branch, target_branch: base, title, description: body, remove_source_branch: true }),
  });
  if (!res.ok) throw new Error(`GitLab MR: HTTP ${res.status}`);
  return ((await res.json()) as { web_url: string }).web_url;
}

/**
 * Write a meeting under a node, in that node's repo. The root repo (shaun-hq) gets a direct commit;
 * other repos get a branch and a PR/MR (mounts.yaml `review` can change that).
 * `extract` says what was pulled from the transcript: in a PR the items go straight into the node and the
 * meeting notes (merging is the approval); on a direct commit they wait for the morning triage instead.
 */
export async function fileMeeting(
  w: World,
  m: Meeting,
  node: HqNode,
  opts: { tz?: string; date?: string; extraOnly?: boolean; extract?: Extracted[] } = {},
): Promise<FileResult> {
  const tz = opts.tz ?? w.local.timezone ?? "America/Los_Angeles";
  const mount = node.mount;
  const repo = mount.dir!;
  const review = mount.review ?? (mount.name === w.mounts.root ? "commit" : "pr");
  const items = opts.extract;
  const mode: ExtractState["mode"] = items === undefined ? "none" : items.length === 0 ? "empty" : review === "pr" ? "kept" : "review";
  const { folder, files } = renderMeeting(m, node, tz, { extraOnly: opts.extraOnly, extract: { mode } });
  const relNodeDir = node.rel;
  const meetingRel = path.posix.join("meetings", folder);
  const relMeeting = path.posix.join(relNodeDir, meetingRel);
  const target = `${mount.name}:${node.meta.id}`;
  const date = opts.date ?? localParts(new Date().toISOString(), tz).date;
  const logLine = opts.extraOnly
    ? `- ${date}: another recording of [${m.title}](${meetingRel}/index.md) filed (${m.recordings.map((r) => r.source).join(", ")})`
    : `- ${date}: meeting filed: [${m.title}](${meetingRel}/index.md)`;

  const writeInto = (root: string) => {
    const dir = path.join(root, relMeeting);
    fs.mkdirSync(dir, { recursive: true });
    for (const f of files) fs.writeFileSync(path.join(dir, f.name), f.content);
    const nodeFile = path.join(root, relNodeDir, NODE_FILE);
    const parsed = parseFrontmatter(fs.readFileSync(nodeFile, "utf8"));
    fs.writeFileSync(nodeFile, stringifyFrontmatter(parsed.data, appendToSection(parsed.body, "Log", logLine)));
    const written = [...files.map((f) => path.posix.join(relMeeting, f.name)), path.posix.join(relNodeDir, NODE_FILE)];
    const meetingIndex = path.join(dir, "index.md");
    if (opts.extraOnly && fs.existsSync(meetingIndex)) {
      // list the late copy beside the first one (the transcripts themselves stay untouched)
      const mi = parseFrontmatter<Record<string, unknown>>(fs.readFileSync(meetingIndex, "utf8"));
      let b = mi.body;
      for (const r of m.recordings) b = appendToSection(b, "Transcripts", `- [${SOURCE_NAME[r.source] ?? r.source} transcript](${transcriptName(r, false)})`);
      const sources = [...((mi.data.sources as unknown[]) ?? []), ...m.recordings.map((r) => ({ source: r.source, id: r.sourceId }))];
      fs.writeFileSync(meetingIndex, stringifyFrontmatter({ ...mi.data, sources }, b));
      written.push(path.posix.join(relMeeting, "index.md"));
    }
    if (mode === "kept" && items?.length) written.push(...applyExtract(root, relNodeDir, meetingRel, m.title, items, date));
    return [...new Set(written)];
  };

  if (!isRepo(repo)) {
    const written = writeInto(repo);
    return { target, files: written, meeting: meetingRel, note: "not a git repo; files written only" };
  }

  const msg = `hq: file meeting "${m.title}" (${localParts(m.start, tz).date})`;
  if (review === "commit") {
    const written = writeInto(repo);
    git(repo, ["add", "--", ...written]);
    git(repo, ["commit", "-m", msg]);
    if (hasRemote(repo) && (w.local.push ?? true)) {
      git(repo, ["pull", "--rebase", "--autostash"], { allowFail: true });
      git(repo, ["push"]);
    }
    return { target, files: written, meeting: meetingRel };
  }

  // PR/MR: work in a temporary worktree so the user's checkout is untouched
  const remote = hasRemote(repo);
  const base = defaultBranch(repo);
  if (remote) git(repo, ["fetch", "origin", base], { allowFail: true });
  const branch = `hq/meeting-${folder}${opts.extraOnly ? `-${m.recordings.map((r) => r.source).join("-")}` : ""}`.slice(0, 100);
  const wt = fs.mkdtempSync(path.join(os.tmpdir(), "hq-wt-"));
  try {
    git(repo, ["worktree", "add", "-b", branch, wt, remote ? `origin/${base}` : base]);
    const written = writeInto(wt);
    git(wt, ["add", "--", ...written]);
    git(wt, ["commit", "-m", msg]);
    let link: string | undefined;
    let note: string | undefined;
    if (remote) {
      git(wt, ["push", "-u", "origin", branch]);
      const pulled = items?.length
        ? [
          "",
          "Pulled from the transcript and added to the node (each cites its transcript line). Merging keeps them;",
          "edit or delete lines in this PR to change them.",
          "",
          ...items.map((i) => `- ${describeItem(i)}`),
        ]
        : [];
      const body = [`Meeting transcript filed by hq under **${node.meta.title}**.`, "", `Sources: ${m.recordings.map((r) => r.source).join(", ")}.`, ...pulled].join("\n");
      link = await openReview(w, node, branch, base, msg, body);
      if (!link) note = `pushed branch ${branch}; open the PR/MR by hand (no token for ${mount.name})`;
    } else note = `committed on local branch ${branch} (no remote)`;
    return { target, files: written, meeting: meetingRel, branch, link, note };
  } finally {
    git(repo, ["worktree", "remove", "--force", wt], { allowFail: true });
    fs.rmSync(wt, { recursive: true, force: true });
  }
}
