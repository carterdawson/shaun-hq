import fs from "node:fs";
import path from "node:path";
import { findRoot, loadEnvFile, loadLocalConfig, loadMounts, type LocalConfig, type Mount, type MountsFile } from "./config.js";
import { readCorpus, type CorpusView } from "./corpus.js";
import { getSection, parseFrontmatter } from "./frontmatter.js";

/**
 * Every node is a folder with an index.md: an OKF v0.2 concept file whose `type` is one of NODE_TYPES.
 * Other OKF files in the tree (meetings, transcripts, moved stubs) have other types and aren't nodes.
 */
export const NODE_FILE = "index.md";
export const OKF_VERSION = "0.2";
/** Folders that never hold nodes. */
const SKIP_DIRS = new Set(["node_modules", "tool", "inbox", "ingest", "meetings"]);

export const NODE_TYPES = ["area", "project", "practice", "person"] as const;
export const STATUSES = ["active", "blocked", "waiting", "paused", "done"] as const;
export type NodeType = (typeof NODE_TYPES)[number];
export type Status = (typeof STATUSES)[number];

export interface NodeMeta {
  id: string;
  type: NodeType;
  title: string;
  status?: Status;
  parent?: string;
  owner?: string;
  visibility?: string;
  cadence?: string;
  last_done?: string;
  due?: string;
  graduated_from?: string;
  [k: string]: unknown;
}

export interface HqNode {
  meta: NodeMeta;
  body: string;
  mount: Mount;
  dir: string; // absolute folder
  file: string; // absolute index.md path
  rel: string; // folder relative to the repo root ("" for the repo root)
  parentId?: string;
  children: HqNode[];
}

export interface Problem {
  file: string;
  message: string;
}

export class World {
  nodes = new Map<string, HqNode>();
  /** Old path stubs: moved id -> where the stub sits. */
  redirects = new Map<string, string>();
  problems: Problem[] = [];
  roots: HqNode[] = [];
  /** Knowledge repos (kind: corpus) and what's waiting in their pipelines. */
  corpora: CorpusView[] = [];

  constructor(
    public rootDir: string,
    public mounts: MountsFile,
    public local: LocalConfig,
  ) {}

  static load(rootDir = findRoot()): World {
    loadEnvFile();
    const local = loadLocalConfig();
    const w = new World(rootDir, loadMounts(rootDir, local), local);
    for (const m of w.mounts.mounts) {
      if (m.enabled === false || !m.dir || !fs.existsSync(m.dir)) continue;
      if (m.kind === "corpus") w.corpora.push(readCorpus(m));
      else w.scanMount(m);
    }
    w.link();
    for (const c of w.corpora) {
      if (c.problem) w.problems.push({ file: c.mount.dir!, message: `corpus ${c.mount.name}: ${c.problem}` });
      if (c.attach && !w.nodes.has(c.attach)) w.problems.push({ file: c.mount.dir!, message: `corpus ${c.mount.name} attaches to "${c.attach}", which isn't a node` });
    }
    return w;
  }

  mount(name: string): Mount | undefined {
    return this.mounts.mounts.find((m) => m.name === name || m.aliases?.includes(name) || m.name === `${name}-hq`);
  }

  activeMounts(): Mount[] {
    return this.mounts.mounts.filter((m) => m.enabled !== false && m.dir && fs.existsSync(m.dir));
  }

  get(id: string): HqNode {
    const n = this.nodes.get(id);
    if (!n) {
      const moved = this.redirects.get(id);
      throw new Error(moved ? `Node ${id} has a stub at ${moved}; its new id should be listed there.` : `No node with id "${id}".`);
    }
    return n;
  }

  /** Corpora that hang under a node. */
  corporaUnder(id: string): CorpusView[] {
    return this.corpora.filter((c) => c.attach === id);
  }

  /** Root node of a mount (the index.md at the repo root). */
  mountRoot(m: Mount): HqNode | undefined {
    for (const n of this.nodes.values()) if (n.mount.name === m.name && n.rel === "") return n;
    return undefined;
  }

  private scanMount(m: Mount) {
    const walk = (dir: string) => {
      const file = path.join(dir, NODE_FILE);
      if (fs.existsSync(file)) this.readNode(m, dir, file);
      if (fs.existsSync(path.join(dir, "node.md"))) this.problems.push({ file: path.join(dir, "node.md"), message: `rename to ${NODE_FILE} (nodes are OKF concept files now)` });
      for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
        if (!e.isDirectory() || e.name.startsWith(".") || SKIP_DIRS.has(e.name)) continue;
        walk(path.join(dir, e.name));
      }
    };
    walk(m.dir!);
  }

  private readNode(m: Mount, dir: string, file: string) {
    const { data, body } = parseFrontmatter<NodeMeta & { moved_to?: string }>(fs.readFileSync(file, "utf8"));
    if (!data.type) {
      this.problems.push({ file, message: "no type (OKF requires one)" });
      return;
    }
    if ((data.type as string) === "moved") {
      if (data.moved_to) this.redirects.set(String(data.moved_to), file);
      return;
    }
    if (!NODE_TYPES.includes(data.type)) return; // another kind of OKF file, not a node
    if (!data.id || !data.title) {
      this.problems.push({ file, message: "a node needs id and title" });
      return;
    }
    if (data.status && !STATUSES.includes(data.status)) this.problems.push({ file, message: `unknown status "${data.status}"` });
    const id = String(data.id);
    if (this.nodes.has(id)) {
      this.problems.push({ file, message: `duplicate id "${id}" (also ${this.nodes.get(id)!.file})` });
      return;
    }
    this.nodes.set(id, {
      meta: { ...data, id, last_done: normDate(data.last_done), due: normDate(data.due) },
      body,
      mount: m,
      dir,
      file,
      rel: path.relative(m.dir!, dir).split(path.sep).join("/"),
      children: [],
    });
  }

  /** Resolve each node's parent: frontmatter parent, else nearest folder above, else the mount's attach point. */
  private link() {
    const byDir = new Map<string, HqNode>();
    for (const n of this.nodes.values()) byDir.set(n.dir, n);
    for (const n of this.nodes.values()) {
      let parentId = n.meta.parent ? String(n.meta.parent) : undefined;
      if (!parentId) {
        if (n.rel === "") parentId = n.mount.attach;
        else {
          let d = path.dirname(n.dir);
          while (d.startsWith(n.mount.dir!)) {
            const p = byDir.get(d);
            if (p) { parentId = p.meta.id; break; }
            if (d === n.mount.dir) break;
            d = path.dirname(d);
          }
        }
      }
      if (parentId && !this.nodes.has(parentId)) {
        // parent may live in a repo this machine can't see (e.g. BTT); keep the node as a root
        this.problems.push({ file: n.file, message: `parent "${parentId}" not found in the repos on this machine` });
        parentId = undefined;
      }
      n.parentId = parentId;
    }
    for (const n of this.nodes.values()) {
      if (n.parentId) this.nodes.get(n.parentId)!.children.push(n);
      else this.roots.push(n);
    }
    const order = (a: HqNode, b: HqNode) => a.meta.title.localeCompare(b.meta.title);
    for (const n of this.nodes.values()) n.children.sort(order);
    this.roots.sort((a, b) => (a.mount.name === this.mounts.root ? -1 : b.mount.name === this.mounts.root ? 1 : order(a, b)));
  }

  ancestors(n: HqNode): HqNode[] {
    const out: HqNode[] = [];
    let cur = n.parentId ? this.nodes.get(n.parentId) : undefined;
    while (cur) {
      out.unshift(cur);
      cur = cur.parentId ? this.nodes.get(cur.parentId) : undefined;
    }
    return out;
  }

  descendants(n: HqNode): HqNode[] {
    const out: HqNode[] = [];
    const walk = (x: HqNode) => x.children.forEach((c) => { out.push(c); walk(c); });
    walk(n);
    return out;
  }

  pathOf(n: HqNode): string {
    return [...this.ancestors(n), n].map((x) => x.meta.id).join(" / ");
  }
}

export function normDate(v: unknown): string | undefined {
  if (!v) return undefined;
  if (v instanceof Date) return v.toISOString().slice(0, 10);
  return String(v).slice(0, 10);
}

/** Unchecked "- [ ]" items in the node's "Next" section. */
export function nextItems(n: HqNode): string[] {
  const s = getSection(n.body, "Next");
  if (!s) return [];
  return s.split("\n").filter((l) => /^\s*-\s*\[ \]/.test(l)).map((l) => l.replace(/^\s*-\s*\[ \]\s*/, "").trim());
}
