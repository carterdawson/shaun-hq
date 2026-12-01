# shaun-hq

Shaun's project tree. Read README.md for the node format. Use the `hq` MCP tools (or the `hq` CLI) rather
than editing node.md files by hand, so commits and log formats stay consistent.

- "Log this", "update hq", "where are we on X": call `status` first, then `log` with one or two plain
  sentences on what changed and what's next. Update `## Next` items when they're done or new ones appear.
- "What's on my plate": `plate`. "What have I let slip": `overdue`.
- Practiced piano or flash cards, or talked to Patrick: `done <id>`.
- New project: `add` under the most specific parent. Ids are kebab-case and never reused.
- A subproject becoming its own thing: `graduate`, never copy-and-delete.
- Meeting transcripts: never file by hand. Show `triage_list`, and pass Shaun's own answer to `triage_answer`.
- BTT material stays in btt-hq (BTT's GitLab). NFlight material stays in nflight-hq. Don't copy either into
  this repo; link by node id instead.
- Code for the tool is in `tool/` (TypeScript). `npm test` there before committing changes to it.
