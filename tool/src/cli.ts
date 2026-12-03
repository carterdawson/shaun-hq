#!/usr/bin/env node
import { parseArgs } from "node:util";
import { add, done, graduate, log, move, overdue, plate, renderPlate, renderTree, setStatus, status, sync } from "./ops.js";
import { doctor } from "./doctor.js";
import { answer, collect, daily, fileDecided, sourcesFromConfig, triageText } from "./ingest/run.js";
import { pulledFromDir, routingBrief, seenList, setRoute, transcriptOf } from "./ingest/assist.js";
import { dropSources } from "./ingest/drop.js";
import { World, type NodeType, type Status } from "./world.js";

const HELP = `hq: your project tree across shaun-hq, nflight-hq, btt-hq and friends

Reading
  hq tree [id] [--all] [--depth N]   the tree (from a node, or everything)
  hq status <id>                     one node: state, next steps, latest log
  hq plate [--under id]              open projects and their next steps, plus anything overdue
  hq overdue                         practices and people past their cadence
  hq check                           problems in node files (missing ids, bad parents)

Writing (each one commits, and pushes unless push: false in ~/.hq/config.yaml)
  hq log <id> <text...>              add a dated line to a node's log
  hq add <parent> <title...> [--type project|area|practice|person] [--cadence 3d] [--owner x] [--id x]
  hq set <id> <status> [note...]     active | blocked | waiting | paused | done
  hq done <id> [note...]             practice/person: did it today. project: mark done
  hq move <id> <new-parent>
  hq graduate <id> <new-parent> [reason...]
  hq sync                            clone or pull every repo in mounts.yaml
  hq doctor                          check this machine can run the daily job (calendar, Zoom, Plaud, Claude)

Transcripts
  hq ingest daily                    file what's decided, then collect new recordings
  hq ingest collect [--days N] [--dry-run] [--no-llm] [--from <dir>]
                                     --from: take recordings and events from JSON files (see README)
  hq ingest file [--dry-run] [--pulled <dir>]
                                     file every queue item that has a decision; --pulled: decisions and
                                     action items Claude wrote to <dir>/<n>.json
  hq ingest seen                     source ids already queued or filed ("plaud:abc")
  hq ingest show <n>                 a recording's details and the nodes it can go under
  hq ingest route <n> <target|skip> <reason...> [--corpus name] [--confidence high|medium|low]
  hq ingest transcript <n>           the whole transcript of an item waiting to be filed
  hq triage                          what still needs a decision
  hq triage answer "<answers>"       e.g. "1 yes, 2 btt, 3 skip", "4 nflight always"
`;

async function main(argv: string[]) {
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      all: { type: "boolean" },
      depth: { type: "string" },
      under: { type: "string" },
      type: { type: "string" },
      cadence: { type: "string" },
      owner: { type: "string" },
      id: { type: "string" },
      days: { type: "string" },
      from: { type: "string" },
      pulled: { type: "string" },
      corpus: { type: "string" },
      confidence: { type: "string" },
      "dry-run": { type: "boolean" },
      "no-llm": { type: "boolean" },
      "no-push": { type: "boolean" },
      json: { type: "boolean" },
      help: { type: "boolean", short: "h" },
    },
  });
  const [cmd, ...rest] = positionals;
  if (!cmd || values.help) return console.log(HELP);
  const w = World.load();
  const push = values["no-push"] ? false : undefined;
  const out = (x: unknown) => console.log(typeof x === "string" ? x : JSON.stringify(x, null, 2));
  const need = (n: number, usage: string) => { if (rest.length < n) throw new Error(`usage: hq ${usage}`); };

  switch (cmd) {
    case "tree": return out(renderTree(w, rest[0], { all: values.all, depth: values.depth ? Number(values.depth) : undefined }));
    case "status": need(1, "status <id>"); return out(status(w, rest[0]));
    case "plate": { const p = plate(w, { under: values.under }); return out(values.json ? p : renderPlate(p)); }
    case "overdue": { const o = overdue(w); return out(values.json ? o : o.length ? o.map((x) => `! ${x.title} (${x.id}): ${x.days_since === null ? "never done" : `${x.days_since} days since`}, cadence ${x.cadence}`).join("\n") : "Nothing overdue."); }
    case "check": return out(w.problems.length ? w.problems.map((p) => `${p.file}: ${p.message}`).join("\n") : `OK: ${w.nodes.size} nodes in ${w.activeMounts().length} repos.`);
    case "log": need(2, "log <id> <text>"); return out(log(w, rest[0], rest.slice(1).join(" "), { push }).message);
    case "add": need(2, "add <parent> <title>"); return out(add(w, rest[0], rest.slice(1).join(" "), { type: values.type as NodeType, cadence: values.cadence, owner: values.owner, id: values.id, push }).message);
    case "set": need(2, "set <id> <status>"); return out(setStatus(w, rest[0], rest[1] as Status, rest.slice(2).join(" ") || undefined, { push }).message);
    case "done": need(1, "done <id>"); return out(done(w, rest[0], rest.slice(1).join(" ") || undefined, { push }).message);
    case "move": need(2, "move <id> <new-parent>"); return out(move(w, rest[0], rest[1], { push }).message);
    case "graduate": need(2, "graduate <id> <new-parent>"); return out(graduate(w, rest[0], rest[1], rest.slice(2).join(" ") || undefined, { push }).message);
    case "sync": return out(sync(w).join("\n"));
    case "doctor": return out(await doctor(w, { days: values.days ? Number(values.days) : undefined }));
    case "triage":
      if (rest[0] === "answer") { need(2, 'triage answer "1 yes, 2 btt"'); const r = answer(w, rest.slice(1).join(" ")); return out([...r.applied.map((a) => `${a.n}. ${a.title}: ${a.decision}`), ...r.rules.map((x) => `rule added: ${x}`)].join("\n")); }
      return out(triageText(w));
    case "ingest": {
      const sub = rest[0] ?? "daily";
      const dryRun = values["dry-run"];
      const llm = values["no-llm"] ? false : undefined;
      if (sub === "collect") {
        if (values.from) {
          const src = dropSources(values.from);
          const r = await collect(w, src, { days: values.days ? Number(values.days) : undefined, dryRun, llm: llm ?? false });
          return out({ ...r, errors: [...r.errors, ...src.problems] });
        }
        return out(await collect(w, sourcesFromConfig(w), { days: values.days ? Number(values.days) : undefined, dryRun, llm }));
      }
      if (sub === "file") return out(await fileDecided(w, { dryRun, extractor: values.pulled ? pulledFromDir(w, values.pulled) : undefined }));
      if (sub === "seen") return out(seenList(w).join("\n"));
      if (sub === "show") { need(2, "ingest show <n>"); return out(routingBrief(w, Number(rest[1]))); }
      if (sub === "route") { need(4, "ingest route <n> <target|skip> <reason>"); return out(setRoute(w, Number(rest[1]), rest[2], rest.slice(3).join(" "), { corpus: values.corpus, confidence: values.confidence })); }
      if (sub === "transcript") { need(2, "ingest transcript <n>"); return out(transcriptOf(w, Number(rest[1]))); }
      if (sub === "daily") return out(await daily(w, sourcesFromConfig(w), { llm }));
      throw new Error(`unknown: hq ingest ${sub}`);
    }
    default: throw new Error(`Unknown command "${cmd}". Try hq --help.`);
  }
}

main(process.argv.slice(2)).catch((e) => {
  console.error((e as Error).message);
  process.exit(1);
});
