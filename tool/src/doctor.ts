import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { hqHome } from "./config.js";
import { git } from "./git.js";
import { GoogleCalendar, IcsCalendar } from "./ingest/calendar.js";
import { PlaudSource } from "./ingest/plaud.js";
import { ZoomSource } from "./ingest/zoom.js";
import type { World } from "./world.js";

type Check = { ok: boolean | "skip"; name: string; detail: string };

const ymd = (d: Date) => d.toISOString().slice(0, 10);

/** Check that this machine can run the daily job. Prints counts only, never transcript text. */
export async function doctor(w: World, opts: { days?: number } = {}): Promise<string> {
  const checks: Check[] = [];
  const add = (ok: Check["ok"], name: string, detail: string) => checks.push({ ok, name, detail });
  const days = opts.days ?? 14;
  const now = new Date();
  const from = new Date(now.getTime() - days * 86_400_000);

  add(w.problems.length === 0, "tree", `${w.nodes.size} nodes in ${w.activeMounts().length} repo(s)${w.problems.length ? `, ${w.problems.length} problem(s): run hq check` : ""}`);
  for (const m of w.mounts.mounts.filter((x) => x.kind === "corpus" && x.enabled !== false)) {
    const c = w.corpora.find((x) => x.mount.name === m.name);
    if (!c) add("skip", `corpus ${m.name}`, `not on this machine (hq sync clones it; the daily job doesn't need it)`);
    else add(!c.problem, `corpus ${m.name}`, c.problem ?? `${c.items.length} item(s) waiting, read only`);
  }
  const remote = git(w.rootDir, ["remote", "get-url", "origin"], { allowFail: true });
  add(Boolean(remote), "shaun-hq remote", remote || "no origin remote; commits won't reach GitHub");

  const envFile = path.join(hqHome(), "env");
  add(fs.existsSync(envFile) ? true : "skip", "keys file", fs.existsSync(envFile) ? envFile : `${envFile} not found (keys can also come from environment variables)`);

  // calendar
  try {
    const cal = IcsCalendar.configured() ? new IcsCalendar(process.env.GOOGLE_CALENDAR_ICS!) : GoogleCalendar.configured() ? new GoogleCalendar(w.local.ingest?.calendar?.calendarId) : undefined;
    if (!cal) add(false, "calendar", "set GOOGLE_CALENDAR_ICS (your calendar's secret iCal address)");
    else {
      const ev = await cal.list(from.toISOString(), now.toISOString());
      add(ev.length > 0, "calendar", `${ev.length} timed events in the last ${days} days`);
    }
  } catch (e) { add(false, "calendar", (e as Error).message); }

  // zoom
  if (!ZoomSource.configured()) add("skip", "zoom", "not set up (ZOOM_ACCOUNT_ID, ZOOM_CLIENT_ID, ZOOM_CLIENT_SECRET)");
  else {
    try {
      const recs = await new ZoomSource().list(ymd(from), ymd(now));
      add(true, "zoom", `${recs.length} recordings with transcripts in the last ${days} days${recs.length ? `, ${recs.reduce((n, r) => n + r.lines.length, 0)} lines` : " (only meetings you host, recorded to the cloud with audio transcript on)"}`);
    } catch (e) { add(false, "zoom", (e as Error).message); }
  }

  // plaud
  if (w.local.ingest?.plaud?.enabled === false) add("skip", "plaud", "turned off in config");
  else {
    const p = new PlaudSource(w.local.ingest?.plaud?.command ?? PlaudSource.defaultCommand, w.local.ingest?.plaud?.command ? w.local.ingest.plaud.args ?? [] : PlaudSource.defaultArgs);
    try {
      const tools = await p.toolNames();
      const missing = ["list_files", "get_transcript"].filter((t) => !tools.includes(t));
      if (missing.length) add(false, "plaud", `server is missing ${missing.join(", ")}`);
      else {
        const recs = await p.list(ymd(new Date(now.getTime() - 7 * 86_400_000)), ymd(now));
        const lines = recs.reduce((n, r) => n + r.lines.length, 0);
        const speakers = recs.some((r) => r.lines.some((l) => l.speaker));
        add(recs.length > 0 && lines > 0 ? true : recs.length === 0 ? "skip" : false, "plaud",
          recs.length ? `${recs.length} transcribed recordings in the last 7 days, ${lines} lines, ${speakers ? "with" : "WITHOUT"} speaker labels` : "signed in, but no transcribed recordings in the last 7 days to test with");
      }
    } catch (e) { add(false, "plaud", `${(e as Error).message.slice(0, 160)} (sign in once with: npx -y @plaud-ai/mcp@latest install)`); }
    finally { await p.close().catch(() => {}); }
  }

  // claude
  const llmOn = w.local.ingest?.llm?.enabled !== false;
  add(!llmOn ? "skip" : Boolean(process.env.ANTHROPIC_API_KEY || process.env.ANTHROPIC_AUTH_TOKEN), "claude proposals", !llmOn ? "turned off in config" : process.env.ANTHROPIC_API_KEY || process.env.ANTHROPIC_AUTH_TOKEN ? "API key set" : "set ANTHROPIC_API_KEY, or only rules will propose");

  // schedule (Windows)
  if (process.platform === "win32") {
    try {
      execFileSync("schtasks", ["/Query", "/TN", "hq ingest daily"], { stdio: "ignore" });
      add(true, "schedule", 'task "hq ingest daily" is registered');
    } catch { add(false, "schedule", "not scheduled yet: run tool\\scripts\\schedule-windows.ps1"); }
  }

  const mark = (c: Check) => (c.ok === true ? "✓" : c.ok === "skip" ? "–" : "✗");
  return checks.map((c) => `${mark(c)} ${c.name.padEnd(17)} ${c.detail}`).join("\n");
}
