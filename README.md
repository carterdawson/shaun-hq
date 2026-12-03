# shaun-hq

The root of Shaun's project tree. Every area, project, practice and person is a folder with an `index.md`
(OKF v0.2: `type` required, relative markdown links). NFlight and BTT keep their own repos and hang under
`work`; raising-men hangs under `raising-men` as a read-only corpus. `mounts.yaml` lists them.

The tool is [hq](https://github.com/carterdawson/hq), installed separately. This tree needs hq 0.4.0 or later
(`hq:` in mounts.yaml). Its README has the node format, commands and how meetings are filed; its DESIGN.md
has the why.

```
npm i -g github:carterdawson/hq#v0.4.0
cd shaun-hq && hq tree
```

Opening Claude Code here starts the hq MCP server (`.mcp.json`); `CLAUDE.md` tells it how to use it.

## What's where

- `mounts.yaml`: the repos in the tree, which account each runs in, and the BTT guard.
- `ingest/rules.yaml`: routing rules for meeting transcripts.
- `inbox/triage/queue.yaml`, `inbox/ledger.jsonl`: recordings waiting for a decision, and every source id seen.
  Titles, times and ids only; no transcript text.
- `<node>/meetings/`: filed meetings (raw transcript plus approved decisions and action items).

## Accounts

This tree runs in Shaun's own Claude account (`account: shaun`). btt-hq runs in BTT's account: here it's a
name in the tree and nothing more. Its guard keeps BTT meetings out of this account before any transcript is
read: anything in Plaud's BTT folder, with BTT in the title, or recorded during an event with someone at
BTT's domain. **Fill in BTT's email domain** under `attendee_domains` in mounts.yaml, and file BTT recordings
in Plaud's BTT folder: a BTT recording that matches none of these would get through.
