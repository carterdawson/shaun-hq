import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

export function git(dir: string, args: string[], opts: { allowFail?: boolean } = {}): string {
  try {
    return execFileSync("git", args, { cwd: dir, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
  } catch (e) {
    if (opts.allowFail) return "";
    const err = e as { stderr?: string; message: string };
    throw new Error(`git ${args.join(" ")} failed in ${dir}: ${err.stderr?.trim() || err.message}`);
  }
}

export function isRepo(dir: string): boolean {
  return fs.existsSync(path.join(dir, ".git"));
}

export function hasRemote(dir: string): boolean {
  return git(dir, ["remote"], { allowFail: true }).length > 0;
}

/** Stage the given paths and commit. Returns false when there was nothing to commit. */
export function commit(dir: string, paths: string[], message: string): boolean {
  if (!isRepo(dir)) return false;
  const existing = paths.filter((p) => fs.existsSync(path.resolve(dir, p)));
  if (!existing.length) return false;
  git(dir, ["add", "-A", "--", ...existing]);
  const staged = git(dir, ["diff", "--cached", "--name-only"], { allowFail: true });
  if (!staged) return false;
  git(dir, ["commit", "-m", message]);
  return true;
}

export function currentBranch(dir: string): string {
  return git(dir, ["rev-parse", "--abbrev-ref", "HEAD"]);
}

/** Pull (rebase) then push the current branch, if there is a remote. */
export function syncPush(dir: string): void {
  if (!isRepo(dir) || !hasRemote(dir)) return;
  const branch = currentBranch(dir);
  git(dir, ["pull", "--rebase", "--autostash", "origin", branch], { allowFail: true });
  git(dir, ["push", "origin", branch]);
}

/** Parse a GitHub/GitLab remote into host + project path ("owner/repo" or "group/sub/repo"). */
export function parseRemote(url: string): { host: string; project: string } | undefined {
  const ssh = /^git@([^:]+):(.+?)(\.git)?$/.exec(url);
  if (ssh) return { host: ssh[1], project: ssh[2] };
  try {
    const u = new URL(url);
    return { host: u.host, project: u.pathname.replace(/^\//, "").replace(/\.git$/, "") };
  } catch {
    return undefined;
  }
}
