import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export function write(file: string, content: string) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
}

export function gitInit(dir: string) {
  const g = (...a: string[]) => execFileSync("git", a, { cwd: dir, stdio: "ignore" });
  g("init", "-q", "-b", "main");
  g("config", "user.email", "test@example.com");
  g("config", "user.name", "test");
  g("add", "-A");
  g("commit", "-q", "-m", "init", "--allow-empty");
}

export function gitLog(dir: string, ref = "HEAD"): string[] {
  return execFileSync("git", ["log", "--format=%s", ref], { cwd: dir, encoding: "utf8" }).trim().split("\n");
}

/** A root repo (shaun-hq) and an attached repo (nflight-hq), both git, with push off. */
export function fixture(): { root: string; nflight: string; home: string; corpus: string } {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "hq-test-"));
  const root = path.join(base, "shaun-hq");
  const nflight = path.join(base, "nflight-hq");
  const corpus = path.join(base, "show");
  const home = path.join(base, "home");
  write(path.join(home, "config.yaml"), `push: false\npaths:\n  nflight-hq: ${nflight}\n  show: ${corpus}\ningest:\n  llm:\n    enabled: false\n`);
  write(path.join(root, "mounts.yaml"), `root: shaun-hq
mounts:
  - name: shaun-hq
    aliases: [me]
  - name: nflight-hq
    attach: work
    aliases: [nflight]
  - name: btt-hq
    attach: work
    aliases: [btt]
    enabled: false
  - name: show
    kind: corpus
    attach: music
    track: [episodes, principles]
    recordings: podcast episode tapings
`);
  // a small OKF corpus shaped like raising-men
  write(path.join(corpus, "corpus.yaml"), `name: show
description: A podcast's system of record.
exclude: ["*/index.md"]
dirs:
  principles: { type: principle, ready: { needs_review: false } }
  episodes:   { type: episode, entry: index.md, ready: { status: published } }
  guests:     { type: guest, ready: { status: published } }
`);
  write(path.join(corpus, "episodes/index.md"), "# Episodes\n");
  write(path.join(corpus, "episodes/001-a/index.md"), "---\ntype: episode\ntitle: \"001 — Done\"\nstatus: published\n---\n");
  write(path.join(corpus, "episodes/002-b/index.md"), "---\ntype: episode\ntitle: \"002 — TBD\"\nstatus: recorded\n---\n");
  write(path.join(corpus, "episodes/003-c/index.md"), "---\ntype: episode\ntitle: \"003 — TBD\"\nstatus: booked\n---\n");
  write(path.join(corpus, "principles/a.md"), "---\ntype: principle\ntitle: A's Principle\n---\n");
  write(path.join(corpus, "principles/b.md"), "---\ntype: principle\ntitle: B's Principle\nneeds_review: true\n---\n");
  write(path.join(corpus, "guests/c.md"), "---\ntype: guest\ntitle: C\nstatus: prospective\n---\n");
  write(path.join(root, "index.md"), "---\nid: shaun\ntype: area\ntitle: Shaun\n---\n\n## Notes\n");
  write(path.join(root, "work/index.md"), "---\nid: work\ntype: area\ntitle: Work\n---\n");
  write(path.join(root, "music/index.md"), "---\nid: music\ntype: area\ntitle: Music\n---\n");
  write(path.join(root, "music/piano/index.md"), "---\nid: piano\ntype: practice\ntitle: Piano practice\ncadence: daily\nlast_done: 2026-11-28\n---\n\n## Log\n\n- 2026-11-28: done\n");
  write(path.join(nflight, "index.md"), "---\nid: nflight\ntype: area\ntitle: NFlight\n---\n");
  write(path.join(nflight, "ascent/index.md"), "---\nid: ascent\ntype: project\ntitle: Ascent\nstatus: active\n---\n\n## Now\n\nRev B boards.\n\n## Next\n\n- [ ] Order DSP test boards\n- [x] Old thing\n\n## Log\n");
  write(path.join(nflight, "ascent/bt-streaming/index.md"), "---\nid: bt-streaming\ntype: project\ntitle: BT streaming\nstatus: active\n---\n\n## Log\n");
  gitInit(root);
  gitInit(nflight);
  process.env.HQ_ROOT = root;
  process.env.HQ_HOME = home;
  return { root, nflight, home, corpus };
}
