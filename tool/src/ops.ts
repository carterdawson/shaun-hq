import fs from "node:fs";
import path from "node:path";
import { appendToSection, getSection, parseFrontmatter, stringifyFrontmatter } from "./frontmatter.js";
import { commit, git, isRepo, syncPush } from "./git.js";
import { summarizeCorpus, type CorpusItem } from "./corpus.js";
import { nextItems, NODE_FILE, NODE_TYPES, STATUSES, type HqNode, type NodeType, type Status, World } from "./world.js";

export function today(tz = process.env.HQ_TZ ?? "America/Los_Angeles", now = new Date()): string {
  return new Intl.DateTimeFormat("en-CA", { timeZone: tz, year: "numeric", month: "2-digit", day: "2-digit" }).format(now);
}

export function slugify(s: string): string {
  return s.toLowerCase().normalize("NFKD").replace(/[^\w\s-]/g, "").trim().replace(/[\s_]+/g, "-").replace(/-+/g, "-").slice(0, 60);
}

// ---------- reading ----------

const STATUS_MARK: Record<string, string> = { active: "●", blocked: "■", waiting: "◐", paused: "○", done: "✓" };

export function renderTree(w: World, from?: string, opts: { all?: boolean; depth?: number } = {}): string {
  const lines: string[] = [];
  const show = (n: HqNode, depth: number, prefix: string, last: boolean, top: boolean) => {
    if (!opts.all && n.meta.status === "done") return;
    const mark = n.meta.cadence ? overdueMark(n) : STATUS_MARK[n.meta.status ?? "active"] ?? "●";
    const repo = top || n.mount.name !== (n.parentId ? w.nodes.get(n.parentId)?.mount.name : undefined) ? `  [${n.mount.name}]` : "";
    lines.push(`${prefix}${top ? "" : last ? "└─ " : "├─ "}${mark} ${n.meta.title} (${n.meta.id})${repo}`);
    if (opts.depth !== undefined && depth >= opts.depth) return;
    const kids = n.children.filter((c) => opts.all || c.meta.status !== "done");
    const corpora = w.corporaUnder(n.meta.id);
    const inner = top ? "" : prefix + (last ? "   " : "│  ");
    kids.forEach((c, i) => show(c, depth + 1, inner, i === kids.length - 1 && !corpora.length, false));
    corpora.forEach((c, i) => lines.push(`${inner}${i === corpora.length - 1 ? "└─ " : "├─ "}◇ ${c.mount.name} corpus: ${summarizeCorpus(c)}  [${c.mount.name}]`));
  };
  const starts = from ? [w.get(from)] : w.roots;
  starts.forEach((n) => show(n, 0, "", true, true));
  return lines.join("\n");
}

export function status(w: World, id: string): string {
  const n = w.get(id);
  const m = n.meta;
  const out = [
    `${m.title} (${m.id})`,
    `type: ${m.type}   status: ${m.status ?? "active"}   repo: ${n.mount.name}   path: ${w.pathOf(n)}`,
  ];
  if (m.owner) out.push(`owner: ${m.owner}`);
  if (m.cadence) out.push(`cadence: ${m.cadence}   last done: ${m.last_done ?? "never"}${isOverdue(n) ? "   OVERDUE" : ""}`);
  if (m.due) out.push(`due: ${m.due}`);
  for (const s of ["Now", "Next", "Waiting on"]) {
    const sec = getSection(n.body, s);
    if (sec) out.push(`\n## ${s}\n${sec}`);
  }
  const log = getSection(n.body, "Log");
  if (log) out.push(`\n## Log (latest 5)\n${log.split("\n").filter((l) => l.trim()).slice(-5).join("\n")}`);
  for (const c of w.corporaUnder(n.meta.id)) {
    out.push(`\n## Corpus: ${c.mount.name} (read only)\n${summarizeCorpus(c)}`);
    for (const i of c.items.slice(0, 10)) out.push(`- ${i.title} (${i.state})`);
  }
  if (n.children.length) out.push(`\nchildren: ${n.children.map((c) => c.meta.id).join(", ")}`);
  return out.join("\n");
}

/** Parse "daily", "weekly", "3d", "2w", "monthly" into days. */
export function cadenceDays(c?: string): number | undefined {
  if (!c) return undefined;
  const s = c.trim().toLowerCase();
  if (s === "daily") return 1;
  if (s === "weekly") return 7;
  if (s === "biweekly") return 14;
  if (s === "monthly") return 30;
  const m = /^(\d+)\s*([dw])$/.exec(s);
  if (!m) return undefined;
  return Number(m[1]) * (m[2] === "w" ? 7 : 1);
}

export function daysSince(date: string | undefined, now: string): number {
  if (!date) return Infinity;
  return Math.round((Date.parse(now) - Date.parse(date)) / 86_400_000);
}

export function isOverdue(n: HqNode, now = today()): boolean {
  const d = cadenceDays(n.meta.cadence);
  if (d === undefined || n.meta.status === "done" || n.meta.status === "paused") return false;
  return daysSince(n.meta.last_done, now) >= d;
}

function overdueMark(n: HqNode): string {
  return isOverdue(n) ? "!" : "●";
}

export interface OverdueItem {
  id: string;
  title: string;
  type: NodeType;
  cadence: string;
  last_done?: string;
  days_since: number | null;
  repo: string;
}

export function overdue(w: World, now = today()): OverdueItem[] {
  const out: OverdueItem[] = [];
  for (const n of w.nodes.values()) {
    if (!isOverdue(n, now)) continue;
    const ds = daysSince(n.meta.last_done, now);
    out.push({ id: n.meta.id, title: n.meta.title, type: n.meta.type, cadence: n.meta.cadence!, last_done: n.meta.last_done, days_since: Number.isFinite(ds) ? ds : null, repo: n.mount.name });
  }
  return out.sort((a, b) => (b.days_since ?? 1e9) - (a.days_since ?? 1e9));
}

export interface PlateItem {
  id: string;
  title: string;
  status: string;
  path: string;
  next: string[];
  due?: string;
}

/** Everything that needs Shaun: open projects owned by him (or unowned) with their next steps, plus overdue cadences. */
export function plate(w: World, opts: { owner?: string; under?: string } = {}) {
  const owner = opts.owner ?? "shaun";
  const scope = opts.under ? new Set([opts.under, ...w.descendants(w.get(opts.under)).map((d) => d.meta.id)]) : undefined;
  const projects: PlateItem[] = [];
  for (const n of w.nodes.values()) {
    if (scope && !scope.has(n.meta.id)) continue;
    if (n.meta.type !== "project") continue;
    const st = n.meta.status ?? "active";
    if (st === "done" || st === "paused") continue;
    if (n.meta.owner && n.meta.owner !== owner) continue;
    projects.push({ id: n.meta.id, title: n.meta.title, status: st, path: w.pathOf(n), next: nextItems(n), due: n.meta.due });
  }
  const rank: Record<string, number> = { blocked: 0, active: 1, waiting: 2 };
  projects.sort((a, b) => (a.due ?? "9999").localeCompare(b.due ?? "9999") || (rank[a.status] ?? 3) - (rank[b.status] ?? 3) || a.title.localeCompare(b.title));
  const od = overdue(w).filter((o) => !scope || scope.has(o.id));
  const corpora = w.corpora
    .filter((c) => c.items.length && (!scope || (c.attach && scope.has(c.attach))))
    .map((c) => ({ name: c.mount.name, under: c.attach, items: c.items }));
  return { projects, overdue: od, corpora };
}

/** Group a corpus's waiting items by state, e.g. recorded first, then booked. */
function byState(items: CorpusItem[]): [string, CorpusItem[]][] {
  const g = new Map<string, CorpusItem[]>();
  for (const i of items) g.set(i.state, [...(g.get(i.state) ?? []), i]);
  return [...g];
}

export function renderPlate(p: ReturnType<typeof plate>): string {
  const out: string[] = [];
  if (p.overdue.length) {
    out.push("Overdue:");
    for (const o of p.overdue) out.push(`  ! ${o.title} (${o.id}): ${o.days_since === null ? "never done" : `${o.days_since} days since`}, cadence ${o.cadence}`);
    out.push("");
  }
  out.push(p.projects.length ? "Open projects:" : "Open projects: none yet");
  for (const x of p.projects) {
    out.push(`  ${STATUS_MARK[x.status] ?? "●"} ${x.title} (${x.id}) ${x.status}${x.due ? `, due ${x.due}` : ""}`);
    for (const s of x.next.slice(0, 3)) out.push(`      - ${s}`);
  }
  for (const c of p.corpora) {
    out.push("", `Waiting in the ${c.name} corpus (it runs its own pipeline):`);
    for (const [state, items] of byState(c.items)) {
      out.push(`  ◇ ${state}: ${items.length}`);
      for (const i of items.slice(0, 5)) out.push(`      - ${i.title}`);
      if (items.length > 5) out.push(`      - and ${items.length - 5} more`);
    }
  }
  return out.join("\n");
}

// ---------- writing ----------

export interface WriteResult {
  message: string;
  files: string[];
  committed: boolean;
}

function writeNode(n: HqNode, meta: Record<string, unknown>, body: string) {
  fs.writeFileSync(n.file, stringifyFrontmatter(meta, body));
}

function finish(w: World, repoDir: string, paths: string[], message: string, opts: { push?: boolean } = {}): boolean {
  const ok = commit(repoDir, paths, message);
  const push = opts.push ?? w.local.push ?? true;
  if (ok && push) {
    try { syncPush(repoDir); } catch (e) { console.error(`(pushed nothing: ${(e as Error).message})`); }
  }
  return ok;
}

export function log(w: World, id: string, text: string, opts: { date?: string; push?: boolean } = {}): WriteResult {
  const n = w.get(id);
  const date = opts.date ?? today();
  const body = appendToSection(n.body, "Log", `- ${date}: ${text.replace(/\s*\n\s*/g, " ").trim()}`);
  writeNode(n, n.meta, body);
  n.body = body;
  const committed = finish(w, n.mount.dir!, [n.file], `hq log ${id}: ${text.slice(0, 60)}`, opts);
  return { message: `Logged to ${n.meta.title}.`, files: [n.file], committed };
}

export function setStatus(w: World, id: string, st: Status, note?: string, opts: { push?: boolean } = {}): WriteResult {
  if (!STATUSES.includes(st)) throw new Error(`status must be one of ${STATUSES.join(", ")}`);
  const n = w.get(id);
  const meta = { ...n.meta, status: st };
  const body = appendToSection(n.body, "Log", `- ${today()}: status → ${st}${note ? `. ${note}` : ""}`);
  writeNode(n, meta, body);
  const committed = finish(w, n.mount.dir!, [n.file], `hq status ${id}: ${st}`, opts);
  return { message: `${n.meta.title} is now ${st}.`, files: [n.file], committed };
}

/** For a practice/person: record that it happened today. For a project: mark it done. */
export function done(w: World, id: string, note?: string, opts: { date?: string; push?: boolean } = {}): WriteResult {
  const n = w.get(id);
  if (n.meta.cadence) {
    const date = opts.date ?? today();
    const meta = { ...n.meta, last_done: date };
    const body = appendToSection(n.body, "Log", `- ${date}: done${note ? `. ${note}` : ""}`);
    writeNode(n, meta, body);
    const committed = finish(w, n.mount.dir!, [n.file], `hq done ${id} ${date}`, opts);
    return { message: `${n.meta.title}: done on ${date}.`, files: [n.file], committed };
  }
  return setStatus(w, id, "done", note, opts);
}

export interface AddOpts {
  type?: NodeType;
  status?: Status;
  owner?: string;
  cadence?: string;
  id?: string;
  slug?: string;
  description?: string;
  push?: boolean;
}

export function add(w: World, parentId: string, title: string, opts: AddOpts = {}): WriteResult {
  const parent = w.get(parentId);
  const type = opts.type ?? "project";
  if (!NODE_TYPES.includes(type)) throw new Error(`type must be one of ${NODE_TYPES.join(", ")}`);
  const slug = opts.slug ?? slugify(title);
  const id = opts.id ?? slug;
  if (w.nodes.has(id)) throw new Error(`id "${id}" is taken (${w.nodes.get(id)!.file}). Pass --id.`);
  const dir = path.join(parent.dir, slug);
  if (fs.existsSync(dir)) throw new Error(`${dir} already exists`);
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, NODE_FILE);
  const meta: Record<string, unknown> = { type, id, title, description: opts.description, status: type === "project" ? opts.status ?? "active" : opts.status, owner: opts.owner, cadence: opts.cadence };
  const body = type === "project"
    ? `## Now\n\n## Next\n\n## Waiting on\n\n## Decisions\n\n## Log\n\n- ${today()}: created\n`
    : `## Notes\n\n## Log\n\n- ${today()}: created\n`;
  fs.writeFileSync(file, stringifyFrontmatter(meta, body));
  const committed = finish(w, parent.mount.dir!, [file], `hq add ${id} under ${parentId}`, opts);
  return { message: `Added ${title} (${id}) under ${parent.meta.title} in ${parent.mount.name}.`, files: [file], committed };
}

/**
 * Move a node (and everything under it) to a new parent. Within one repo this is a git mv.
 * Across repos the folder is copied, removed from the source, and a stub left behind.
 * `graduate` is the same move plus a graduated_from record and Decisions entry.
 */
export function move(w: World, id: string, newParentId: string, opts: { graduate?: boolean; reason?: string; push?: boolean } = {}): WriteResult {
  const n = w.get(id);
  const np = w.get(newParentId);
  if (n.rel === "") throw new Error(`${id} is a repo root; change attach in mounts.yaml instead.`);
  if (id === newParentId || w.descendants(n).some((d) => d.meta.id === newParentId)) throw new Error("Can't move a node under itself.");
  const oldParent = n.parentId;
  const slug = path.basename(n.dir);
  const dest = path.join(np.dir, slug);
  if (fs.existsSync(dest)) throw new Error(`${dest} already exists`);
  const sameRepo = n.mount.name === np.mount.name;
  const oldDir = n.dir;
  const date = today();

  // 1) move the files
  if (sameRepo && isRepo(n.mount.dir!)) git(n.mount.dir!, ["mv", oldDir, dest]);
  else {
    fs.cpSync(oldDir, dest, { recursive: true });
    fs.rmSync(oldDir, { recursive: true, force: true });
  }

  // 2) rewrite the moved node's frontmatter (parent is implied by folder in-repo; explicit across repos)
  const movedFile = path.join(dest, NODE_FILE);
  const parsed = parseFrontmatter<Record<string, unknown>>(fs.readFileSync(movedFile, "utf8"));
  const meta = { ...parsed.data };
  if (sameRepo) delete meta.parent; else meta.parent = newParentId;
  if (opts.graduate) meta.graduated_from = oldParent;
  let body = parsed.body;
  if (opts.graduate) body = appendToSection(body, "Decisions", `- ${date}: graduated from ${oldParent} to ${newParentId}${opts.reason ? `. ${opts.reason}` : ""}`);
  body = appendToSection(body, "Log", `- ${date}: moved from ${oldParent} to ${newParentId}`);
  fs.writeFileSync(movedFile, stringifyFrontmatter(meta, body));

  // 3) stub at the old path so old links still lead somewhere
  fs.mkdirSync(oldDir, { recursive: true });
  const stub = path.join(oldDir, NODE_FILE);
  const where = sameRepo
    ? `[${n.meta.title}](${path.relative(oldDir, path.join(dest, NODE_FILE)).split(path.sep).join("/")})`
    : `${n.meta.title} (${id}) in ${np.mount.name}`;
  fs.writeFileSync(stub, stringifyFrontmatter(
    { type: "moved", title: `Moved: ${n.meta.title}`, moved_to: id, moved_on: date, now_under: newParentId, repo: np.mount.name },
    `Moved on ${date}. Now at ${where}, under ${np.meta.title}.\n`,
  ));

  const verb = opts.graduate ? "graduate" : "move";
  const msg = `hq ${verb} ${id}: ${oldParent} -> ${newParentId}`;
  let committed = false;
  if (sameRepo) committed = finish(w, n.mount.dir!, [oldDir, dest], msg, opts);
  else {
    committed = finish(w, np.mount.dir!, [dest], msg, opts);
    committed = finish(w, n.mount.dir!, [oldDir], msg, opts) || committed;
  }
  return {
    message: `${opts.graduate ? "Graduated" : "Moved"} ${n.meta.title} to ${np.meta.title}${sameRepo ? "" : ` (${n.mount.name} → ${np.mount.name})`}.`,
    files: [movedFile, stub],
    committed,
  };
}

export function graduate(w: World, id: string, newParentId: string, reason?: string, opts: { push?: boolean } = {}): WriteResult {
  return move(w, id, newParentId, { ...opts, graduate: true, reason });
}

/** Clone missing repos and pull existing ones. */
export function sync(w: World): string[] {
  const out: string[] = [];
  for (const m of w.mounts.mounts) {
    if (m.enabled === false) { out.push(`${m.name}: off`); continue; }
    if (!m.dir) continue;
    try {
      if (!fs.existsSync(m.dir)) {
        if (!m.url) { out.push(`${m.name}: no url`); continue; }
        fs.mkdirSync(path.dirname(m.dir), { recursive: true });
        git(path.dirname(m.dir), ["clone", m.url, m.dir]);
        out.push(`${m.name}: cloned`);
      } else if (isRepo(m.dir)) {
        // a corpus is read only here: fast-forward, never rebase local work into it
        git(m.dir, m.kind === "corpus" ? ["pull", "--ff-only"] : ["pull", "--rebase", "--autostash"], { allowFail: true });
        out.push(`${m.name}: pulled`);
      }
    } catch (e) {
      out.push(`${m.name}: ${(e as Error).message}`);
    }
  }
  return out;
}
