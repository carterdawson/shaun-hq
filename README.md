# shaun-hq

The root of Shaun's project tree. Every area, project, practice and person is a folder with a `node.md`.
NFlight and BTT keep their own repos (`nflight-hq` on GitHub, `btt-hq` on BTT's GitLab) and hang under
`work` here; `mounts.yaml` lists them. The `hq` tool in `tool/` reads all of them as one tree, and Claude
uses it through MCP.

## A node

```markdown
---
id: bt-streaming          # stable, unique across all repos; links and moves use it
type: project             # area | project | practice | person
title: BT streaming
status: active            # active | blocked | waiting | paused | done
owner: shaun
cadence: 5d               # practices and people: daily, weekly, 3d, 2w
last_done: 2026-12-01     # set by `hq done`
---

## Now
## Next
- [ ] unchecked items show up in `hq plate`
## Waiting on
## Decisions
## Log
- 2026-12-01: dated lines, newest last
```

The parent is the folder above, unless `parent:` names another id (used across repos).
Meeting transcripts go in a `meetings/` folder inside the node they belong to.

## Using it

```
cd tool && npm install && npm run build && npm link     # puts `hq` on your PATH
hq tree                      # everything
hq plate                     # open projects with next steps, and what's overdue
hq log ascent "Rev B at the fab"
hq add ascent "Enclosure tooling"
hq done piano                # practiced today
hq graduate bt-streaming nflight "Becoming BT Audio Streamer"
hq triage                    # recordings waiting for a decision
hq triage answer "1 yes, 2 btt, 3 skip"
```

Every write commits to the repo it touches and pushes (set `push: false` in `~/.hq/config.yaml` to stop that).
Run `hq --help` for the full list.

### Claude Code / Claude Desktop

```
claude mcp add hq -- node /path/to/shaun-hq/tool/dist/mcp.js
```

Tools: `tree`, `status`, `plate`, `overdue`, `log`, `add`, `set_status`, `done`, `move`, `graduate`,
`triage_list`, `triage_answer`, `sync`. `CLAUDE.md` tells Claude Code when to use them.

## Meeting transcripts

`hq ingest daily` runs once a day on an always-on machine:

1. **Files** anything you've already decided (from the queue in `inbox/triage/queue.yaml`).
2. **Collects** new recordings from the last 3 days: Zoom cloud transcripts and Plaud transcripts.
3. **Matches** each to your Google Calendar event, and **merges** Zoom and Plaud copies of the same meeting
   (same event, or overlapping by more than half). Zoom becomes the main transcript (real speaker names);
   the Plaud copy is filed beside it as `...-plaud.md`.
4. **Proposes** a home: rules in `ingest/rules.yaml` first, then Claude picks from the tree with a one-line reason.
5. **Queues** it for you. The queue holds titles, times and proposals only; transcripts wait on the job
   machine in `~/.hq/pending/` until you decide, so nothing from BTT lands in this repo.

You answer like `1 yes, 2 btt, 3 skip`. Add `always` (`3 btt always`) to make it a rule.
Filing into shaun-hq is a direct commit; filing into nflight-hq or btt-hq opens a PR/MR.
A copy that arrives after its meeting was filed goes straight to the same place.
`inbox/ledger.jsonl` records every source id seen, so nothing is filed twice.

### Setting up the job machine

Keys go in `~/.hq/env` (one `KEY=value` per line; hq reads it itself, so the scheduled task sees them too).
Settings go in `~/.hq/config.yaml` (see `tool/config.example.yaml`; everything is optional).

| What | Keys |
|---|---|
| Calendar (your Google Calendar's secret iCal address) | `GOOGLE_CALENDAR_ICS` |
| Zoom (Server-to-Server OAuth app on the account that hosts the meetings) | `ZOOM_ACCOUNT_ID`, `ZOOM_CLIENT_ID`, `ZOOM_CLIENT_SECRET` |
| Claude's proposals | `ANTHROPIC_API_KEY` |
| Opening PRs/MRs in nflight-hq and btt-hq (later) | `GITHUB_TOKEN`, `GITLAB_TOKEN` |

Plaud comes through Plaud's own MCP server (`npx -y @plaud-ai/mcp@latest`), which hq starts by itself.
Sign in once with `npx -y @plaud-ai/mcp@latest install`; it keeps its token in `~/.plaud`.

Zoom only has transcripts for meetings recorded to the cloud with "Create audio transcript" on,
and only on the host's account. Its app needs the scopes `cloud_recording:read:list_user_recordings:admin`
and `cloud_recording:read:recording:admin`.

`hq doctor` checks each source and prints counts (never transcript text). `hq ingest collect --dry-run`
shows what the job would queue without changing anything. Then schedule it with
`tool/scripts/schedule-windows.ps1` (Task Scheduler, 6 AM daily) or the cron line in `tool/scripts/crontab.txt`.
