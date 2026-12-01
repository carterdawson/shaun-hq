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
export function fixture(): { root: string; nflight: string; home: string } {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "hq-test-"));
  const root = path.join(base, "shaun-hq");
  const nflight = path.join(base, "nflight-hq");
  const home = path.join(base, "home");
  write(path.join(home, "config.yaml"), `push: false\npaths:\n  nflight-hq: ${nflight}\ningest:\n  llm:\n    enabled: false\n`);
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
`);
  write(path.join(root, "node.md"), "---\nid: shaun\ntype: area\ntitle: Shaun\n---\n\n## Notes\n");
  write(path.join(root, "work/node.md"), "---\nid: work\ntype: area\ntitle: Work\n---\n");
  write(path.join(root, "music/node.md"), "---\nid: music\ntype: area\ntitle: Music\n---\n");
  write(path.join(root, "music/piano/node.md"), "---\nid: piano\ntype: practice\ntitle: Piano practice\ncadence: daily\nlast_done: 2026-11-28\n---\n\n## Log\n\n- 2026-11-28: done\n");
  write(path.join(nflight, "node.md"), "---\nid: nflight\ntype: area\ntitle: NFlight\n---\n");
  write(path.join(nflight, "ascent/node.md"), "---\nid: ascent\ntype: project\ntitle: Ascent\nstatus: active\n---\n\n## Now\n\nRev B boards.\n\n## Next\n\n- [ ] Order DSP test boards\n- [x] Old thing\n\n## Log\n");
  write(path.join(nflight, "ascent/bt-streaming/node.md"), "---\nid: bt-streaming\ntype: project\ntitle: BT streaming\nstatus: active\n---\n\n## Log\n");
  gitInit(root);
  gitInit(nflight);
  process.env.HQ_ROOT = root;
  process.env.HQ_HOME = home;
  return { root, nflight, home };
}
