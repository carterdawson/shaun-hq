import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import YAML from "yaml";

/** One repository in the hierarchy, as listed in mounts.yaml in shaun-hq. */
export interface Mount {
  name: string; // repo name, e.g. nflight-hq
  url?: string; // clone URL
  host?: "github" | "gitlab";
  /** Node id (in another mount) that this repo's root node hangs under. Empty for the root repo. */
  attach?: string;
  /** Short words that mean this repo in triage answers, e.g. [btt]. */
  aliases?: string[];
  enabled?: boolean;
  /**
   * "hq" (default): a tree of nodes that hq reads and writes.
   * "corpus": an OKF knowledge repo (like raising-men) with its own corpus.yaml. hq reads its pipeline
   * and never writes to it.
   */
  kind?: "hq" | "corpus";
  /** corpus only: which corpus.yaml dirs to surface (entities not yet "ready"). Default: every dir with a ready rule. */
  track?: string[];
  /** corpus only: what recordings belong to the corpus's own ingest, so the daily job flags them instead of filing. */
  recordings?: string;
  /** hq only: pull decisions and action items out of meeting transcripts filed here (default true). */
  extract?: boolean;
  /** hq only: "commit" files straight onto the default branch; "pr" opens a PR/MR. Default: commit for the root repo, pr otherwise. */
  review?: "commit" | "pr";
  /** Filled in at load time: where the checkout lives on this machine. */
  dir?: string;
}

export interface MountsFile {
  root: string;
  mounts: Mount[];
}

/** Per-machine settings in ~/.hq/config.yaml. Never committed. */
export interface LocalConfig {
  workspace?: string; // where non-root repos are cloned
  push?: boolean; // push after each commit (default true)
  paths?: Record<string, string>; // mount name -> existing checkout on this machine
  timezone?: string;
  ingest?: {
    zoom?: { enabled?: boolean };
    plaud?: { enabled?: boolean; command?: string; args?: string[] };
    calendar?: { enabled?: boolean; calendarId?: string };
    llm?: { enabled?: boolean; model?: string; includeExcerpt?: boolean };
    /** Pull decisions and action items from filed meetings (default true when an Anthropic key is set). */
    extract?: boolean;
    lookbackDays?: number;
  };
}

export function hqHome(): string {
  return process.env.HQ_HOME ?? path.join(os.homedir(), ".hq");
}

/**
 * Load KEY=VALUE lines from ~/.hq/env into process.env (without overriding what's already set),
 * so the scheduled job and the CLI see the same keys on Windows and Unix alike.
 */
export function loadEnvFile(file = path.join(hqHome(), "env")): string[] {
  if (!fs.existsSync(file)) return [];
  const loaded: string[] = [];
  for (const raw of fs.readFileSync(file, "utf8").split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    const m = /^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/.exec(line);
    if (!m) continue;
    let v = m[2].trim();
    if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) v = v.slice(1, -1);
    if (process.env[m[1]] === undefined) { process.env[m[1]] = v; loaded.push(m[1]); }
  }
  return loaded;
}

export function loadLocalConfig(): LocalConfig {
  const p = path.join(hqHome(), "config.yaml");
  if (!fs.existsSync(p)) return {};
  return (YAML.parse(fs.readFileSync(p, "utf8")) ?? {}) as LocalConfig;
}

/** Find the shaun-hq checkout: $HQ_ROOT, a parent of cwd holding mounts.yaml, or the workspace copy. */
export function findRoot(cwd = process.cwd()): string {
  if (process.env.HQ_ROOT) return path.resolve(process.env.HQ_ROOT);
  let dir = path.resolve(cwd);
  for (;;) {
    if (fs.existsSync(path.join(dir, "mounts.yaml"))) return dir;
    const up = path.dirname(dir);
    if (up === dir) break;
    dir = up;
  }
  const local = loadLocalConfig();
  const ws = local.workspace ?? path.join(hqHome(), "workspace");
  const guess = path.join(ws, "shaun-hq");
  if (fs.existsSync(path.join(guess, "mounts.yaml"))) return guess;
  throw new Error("Can't find shaun-hq. Run hq from inside it, or set HQ_ROOT.");
}

export function loadMounts(root: string, local = loadLocalConfig()): MountsFile {
  const file = YAML.parse(fs.readFileSync(path.join(root, "mounts.yaml"), "utf8")) as MountsFile;
  const ws = local.workspace ?? path.join(hqHome(), "workspace");
  for (const m of file.mounts) {
    if (m.name === file.root) m.dir = root;
    else m.dir = local.paths?.[m.name] ?? path.join(ws, m.name);
  }
  return file;
}
