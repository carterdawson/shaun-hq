import fs from "node:fs";
import path from "node:path";
import YAML from "yaml";
import type { Mount } from "./config.js";
import { parseFrontmatter } from "./frontmatter.js";

/** One directory in a corpus.yaml manifest (the raising-men shape). */
export interface CorpusDir {
  type: string;
  /** Entities are folders holding this file (e.g. episodes/012-dave-rossi/index.md) rather than files in the dir. */
  entry?: string;
  /** Frontmatter values an entity must have to count as finished, e.g. { status: published }. */
  ready?: Record<string, unknown>;
  [k: string]: unknown;
}

export interface CorpusManifest {
  name?: string;
  description?: string;
  exclude?: string[];
  dirs: Record<string, CorpusDir>;
}

/** An entity that isn't ready yet: work waiting in the corpus's own pipeline. */
export interface CorpusItem {
  dir: string;
  type: string;
  file: string; // relative to the corpus root
  title: string;
  /** What it's waiting on, e.g. "recorded", "booked", "needs review". */
  state: string;
}

export interface CorpusView {
  mount: Mount;
  title: string;
  attach?: string;
  items: CorpusItem[];
  problem?: string;
}

/** Glob to RegExp: "*" stays inside one path segment, "**" crosses them. */
export function globToRegExp(glob: string): RegExp {
  let re = "";
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i];
    if (c === "*" && glob[i + 1] === "*") {
      i++;
      if (glob[i + 1] === "/") { i++; re += "(?:.*/)?"; } else re += ".*";
    } else if (c === "*") re += "[^/]*";
    else if (c === "?") re += "[^/]";
    else re += c.replace(/[.+^${}()|[\]\\]/g, "\\$&");
  }
  return new RegExp(`^${re}$`);
}

function isReady(data: Record<string, unknown>, ready: Record<string, unknown>): { ok: boolean; state: string } {
  for (const [k, want] of Object.entries(ready)) {
    const have = data[k];
    const ok = want === false ? !have : String(have) === String(want);
    if (!ok) {
      if (have === true) return { ok: false, state: k.replace(/_/g, " ") };
      return { ok: false, state: have === undefined || have === null || have === "" ? `no ${k}` : String(have) };
    }
  }
  return { ok: true, state: "ready" };
}

/** Read a corpus mount's manifest and list the entities in its tracked dirs that aren't ready yet. */
export function readCorpus(m: Mount): CorpusView {
  const view: CorpusView = { mount: m, title: m.name, attach: m.attach, items: [] };
  const manifestFile = path.join(m.dir!, "corpus.yaml");
  if (!fs.existsSync(manifestFile)) {
    view.problem = "no corpus.yaml at its root";
    return view;
  }
  let manifest: CorpusManifest;
  try {
    manifest = YAML.parse(fs.readFileSync(manifestFile, "utf8")) as CorpusManifest;
  } catch (e) {
    view.problem = `corpus.yaml doesn't parse: ${(e as Error).message}`;
    return view;
  }
  view.title = manifest.description ? `${m.name}: ${manifest.description}` : m.name;
  const exclude = (manifest.exclude ?? []).map(globToRegExp);
  const tracked = m.track ?? Object.entries(manifest.dirs ?? {}).filter(([, d]) => d.ready).map(([k]) => k);
  for (const dirName of tracked) {
    const spec = manifest.dirs?.[dirName];
    if (!spec) { view.problem = `track lists "${dirName}", which corpus.yaml doesn't have`; continue; }
    if (!spec.ready) continue;
    const abs = path.join(m.dir!, dirName);
    if (!fs.existsSync(abs)) continue;
    const files: string[] = [];
    for (const e of fs.readdirSync(abs, { withFileTypes: true })) {
      if (spec.entry) {
        if (e.isDirectory() && fs.existsSync(path.join(abs, e.name, spec.entry))) files.push(`${dirName}/${e.name}/${spec.entry}`);
      } else if (e.isFile() && e.name.endsWith(".md")) files.push(`${dirName}/${e.name}`);
    }
    for (const rel of files.sort()) {
      if (exclude.some((r) => r.test(rel))) continue;
      const { data } = parseFrontmatter<Record<string, unknown>>(fs.readFileSync(path.join(m.dir!, rel), "utf8"));
      if (data.type && data.type !== spec.type) continue;
      const r = isReady(data, spec.ready);
      if (r.ok) continue;
      view.items.push({ dir: dirName, type: spec.type, file: rel, title: String(data.title ?? path.basename(path.dirname(rel))), state: r.state });
    }
  }
  return view;
}

/** "episodes: 1 recorded, 2 booked; principles: 1 needs review" */
export function summarizeCorpus(v: CorpusView): string {
  if (v.problem && !v.items.length) return v.problem;
  if (!v.items.length) return "nothing waiting";
  const byDir = new Map<string, Map<string, number>>();
  for (const i of v.items) {
    const d = byDir.get(i.dir) ?? new Map<string, number>();
    d.set(i.state, (d.get(i.state) ?? 0) + 1);
    byDir.set(i.dir, d);
  }
  return [...byDir].map(([dir, states]) => `${dir}: ${[...states].map(([s, n]) => `${n} ${s}`).join(", ")}`).join("; ");
}
