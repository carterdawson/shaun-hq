import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { appendToSection, parseFrontmatter, stringifyFrontmatter } from "../frontmatter.js";
import { git, hasRemote, isRepo, parseRemote } from "../git.js";
import { slugify } from "../ops.js";
import type { HqNode, World } from "../world.js";
import { fmtTime } from "./vtt.js";
import type { Meeting, Recording } from "./types.js";

/** Resolve a triage target: "<mount>:<id>", a node id, or a repo name/alias (its root node). */
export function resolveTarget(w: World, token: string): HqNode {
  const t = token.trim();
  if (t.includes(":")) {
    const [mount, id] = t.split(":");
    const n = w.nodes.get(id);
    if (!n) throw new Error(`No node "${id}".`);
    if (w.mount(mount)?.name !== n.mount.name) throw new Error(`Node "${id}" isn't in ${mount}.`);
    return n;
  }
  const byId = w.nodes.get(t) ?? w.nodes.get(slugify(t));
  if (byId) return byId;
  const m = w.mount(t);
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

function transcriptMd(r: Recording): string {
  return r.lines.map((l) => `**${l.speaker ?? "Unknown"}** [${fmtTime(l.t)}]: ${l.text}`).join("\n\n");
}

/** The markdown files for one meeting: the primary transcript, plus one file per extra recording. */
export function renderMeeting(m: Meeting, node: HqNode, tz: string, opts: { extraOnly?: boolean } = {}): { name: string; content: string }[] {
  const base = meetingBaseName(m, tz);
  if (opts.extraOnly) return m.recordings.map((r) => extraFile(m, r, base));
  const [primary, ...rest] = m.recordings;
  const summary = m.recordings.find((r) => r.summary)?.summary;
  const meta = {
    type: "meeting",
    title: m.title,
    start: m.start,
    end: m.end,
    node: node.meta.id,
    calendar_event: m.event?.id,
    attendees: m.event?.attendees?.length ? m.event.attendees : undefined,
    speakers: [...new Set(m.recordings.flatMap((r) => r.participants ?? []))],
    sources: m.recordings.map((r) => ({ source: r.source, id: r.sourceId })),
    primary: primary.source,
    also: rest.length ? rest.map((r) => `${base}-${r.source}.md`) : undefined,
  };
  const body = [
    `# ${m.title}`,
    "",
    humanWhen(m.start, tz),
    "",
    ...(summary ? ["## Summary", "", summary.trim(), ""] : []),
    `## Transcript (${primary.source})`,
    "",
    transcriptMd(primary),
    "",
  ].join("\n");
  return [{ name: `${base}.md`, content: stringifyFrontmatter(meta, body) }, ...rest.map((r) => extraFile(m, r, base))];
}

function extraFile(m: Meeting, r: Recording, base: string): { name: string; content: string } {
  return {
    name: `${base}-${r.source}.md`,
    content: stringifyFrontmatter(
      { type: "meeting-recording", title: m.title, start: r.start, end: r.end, source: r.source, id: r.sourceId, main_file: `${base}.md` },
      `# ${m.title} (${r.source} recording)\n\n${transcriptMd(r)}\n`,
    ),
  };
}

export interface FileResult {
  target: string;
  files: string[];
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
 * other repos get a branch and a PR/MR, unless the mount says review: commit.
 */
export async function fileMeeting(w: World, m: Meeting, node: HqNode, opts: { tz?: string; date?: string; extraOnly?: boolean } = {}): Promise<FileResult> {
  const tz = opts.tz ?? w.local.timezone ?? "America/Los_Angeles";
  const mount = node.mount;
  const repo = mount.dir!;
  const files = renderMeeting(m, node, tz, { extraOnly: opts.extraOnly });
  const relNodeDir = node.rel;
  const relMeetings = path.posix.join(relNodeDir, "meetings");
  const target = `${mount.name}:${node.meta.id}`;
  const review = (mount as { review?: string }).review ?? (mount.name === w.mounts.root ? "commit" : "pr");
  const logLine = `- ${opts.date ?? localParts(new Date().toISOString(), tz).date}: ${opts.extraOnly ? "another recording filed" : "meeting filed"}: ${m.title} (meetings/${files[0].name})`;

  const writeInto = (root: string) => {
    const dir = path.join(root, relMeetings);
    fs.mkdirSync(dir, { recursive: true });
    for (const f of files) fs.writeFileSync(path.join(dir, f.name), f.content);
    const nodeFile = path.join(root, relNodeDir, "node.md");
    const parsed = parseFrontmatter(fs.readFileSync(nodeFile, "utf8"));
    fs.writeFileSync(nodeFile, stringifyFrontmatter(parsed.data, appendToSection(parsed.body, "Log", logLine)));
    return [...files.map((f) => path.posix.join(relMeetings, f.name)), path.posix.join(relNodeDir, "node.md")];
  };

  if (!isRepo(repo)) {
    const written = writeInto(repo);
    return { target, files: written, note: "not a git repo; files written only" };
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
    return { target, files: written };
  }

  // PR/MR: work in a temporary worktree so the user's checkout is untouched
  const remote = hasRemote(repo);
  const base = defaultBranch(repo);
  if (remote) git(repo, ["fetch", "origin", base], { allowFail: true });
  const branch = `hq/meeting-${meetingBaseName(m, tz)}${opts.extraOnly ? `-${m.recordings.map((r) => r.source).join("-")}` : ""}`.slice(0, 100);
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
      const body = `Meeting transcript filed by hq under **${node.meta.title}**.\n\nSources: ${m.recordings.map((r) => r.source).join(", ")}.`;
      link = await openReview(w, node, branch, base, msg, body);
      if (!link) note = `pushed branch ${branch}; open the PR/MR by hand (no token for ${mount.name})`;
    } else note = `committed on local branch ${branch} (no remote)`;
    return { target, files: written, branch, link, note };
  } finally {
    git(repo, ["worktree", "remove", "--force", wt], { allowFail: true });
    fs.rmSync(wt, { recursive: true, force: true });
  }
}
