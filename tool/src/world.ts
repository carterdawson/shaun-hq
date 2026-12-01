import fs from "node:fs";
import path from "node:path";
import { findRoot, loadEnvFile, loadLocalConfig, loadMounts, type LocalConfig, type Mount, type MountsFile } from "./config.js";
import { getSection, parseFrontmatter } from "./frontmatter.js";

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
  file: string; // absolute node.md path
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
      w.scanMount(m);
    }
    w.link();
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

  /** Root node of a mount (the node.md at the repo root). */
  mountRoot(m: Mount): HqNode | undefined {
    for (const n of this.nodes.values()) if (n.mount.name === m.name && n.rel === "") return n;
    return undefined;
  }

  private scanMount(m: Mount) {
    const walk = (dir: string) => {
      const file = path.join(dir, "node.md");
      if (fs.existsSync(file)) this.readNode(m, dir, file);
      for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
        if (!e.isDirectory() || e.name.startsWith(".") || e.name === "node_modules" || e.name === "tool") continue;
        walk(path.join(dir, e.name));
      }
    };
    walk(m.dir!);
  }

  private readNode(m: Mount, dir: string, file: string) {
    const { data, body } = parseFrontmatter<NodeMeta & { moved_to?: string }>(fs.readFileSync(file, "utf8"));
    if (data.moved_to && !data.id) {
      this.redirects.set(String(data.moved_to), file);
      return;
    }
    if (!data.id || !data.type || !data.title) {
      this.problems.push({ file, message: "node.md needs id, type and title" });
      return;
    }
    if (!NODE_TYPES.includes(data.type)) this.problems.push({ file, message: `unknown type "${data.type}"` });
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
