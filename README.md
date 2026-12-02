# shaun-hq

The root of Shaun's project tree. Every area, project, practice and person is a folder with an `index.md`.
NFlight and BTT keep their own repos (`nflight-hq` on GitHub, `btt-hq` on BTT's GitLab) and hang under
`work` here; `mounts.yaml` lists them. The `hq` tool in `tool/` reads all of them as one tree, and Claude
uses it through MCP.

The files follow OKF v0.2, the same format as the raising-men corpus: each concept is a markdown file with
YAML frontmatter, `type` is required, a folder's entry file is `index.md`, and links are relative markdown
links (`[Ascent](../ascent/index.md)`), never wikilinks.

## A node

```markdown
---
type: project             # area | project | practice | person (other OKF types are ignored)
id: bt-streaming          # stable, unique across all repos; links and moves use it
title: BT streaming
description: One line on what this is.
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
A moved node leaves a `type: moved` stub at its old path that links to where it went.

## Corpus mounts

A mount with `kind: corpus` is a knowledge repo with its own pipeline, like raising-men. hq attaches it
under a node (`attach: raising-men`), shows what's waiting in it in `tree`, `status` and `plate`
(episodes recorded but not published, Principles that need review, guests), and never writes into it.
Its own `corpus.yaml` says which folders hold what and when an item is ready; `track:` picks which
folders hq shows. `recordings:` describes the recordings that belong to that corpus (podcast tapings),
so the daily job proposes skipping them instead of filing them here: the corpus's own ingest owns those.

## Using it

```
cd tool && npm install && npm run build && npm link     # puts `hq` on your PATH
hq tree                      # everything
hq plate                     # open projects with next steps, and what's overdue
hq log ascent "Rev B at the fab"
hq add ascent "Enclosure tooling"
hq done piano                # practiced today
hq graduate bt-streaming nflight "Becoming BT Audio Streamer"
hq triage                    # recordings and pulled items waiting for a decision
hq triage answer "1 yes, 2 btt, 3 skip, 4 yes, 5b skip"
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
   the Plaud copy is filed beside it as `transcript-plaud.md`.
4. **Proposes** a home: rules in `ingest/rules.yaml` first, then Claude picks from the tree with a one-line reason.
5. **Queues** it for you. The queue holds titles, times and proposals only; transcripts wait on the job
   machine in `~/.hq/pending/` until you decide, so nothing from BTT lands in this repo.

You answer like `1 yes, 2 btt, 3 skip`. Add `always` (`3 btt always`) to make it a rule; `3 skip always`
makes a skip rule (`to: skip` in `ingest/rules.yaml`). A podcast taping is proposed as `→ skip`, so `yes` skips it.
Filing into shaun-hq is a direct commit; filing into nflight-hq or btt-hq opens a PR/MR.

### What a filed meeting looks like

```
<node>/meetings/2026-12-02-1100-nflight-weekly/
  index.md            type: meeting. When, who, links to the transcripts, Decisions, Action items
  transcript.md       type: transcript. The main recording, [HH:MM:SS] Speaker: text, never edited
  transcript-plaud.md the other copy, if both recorded it
```

The transcript is raw and stays as it was recorded. What's taken from it is derived: Claude lists the
decisions made and the action items someone committed to, each with the timestamp and a verbatim quote
from its line. Any item whose quote isn't in the transcript is thrown out. Nothing derived lands until
you approve it:

- **shaun-hq**: the items come back in the next triage as one numbered entry with lettered items.
  `4 yes` keeps them all, `4 skip` drops them all, `4b skip` drops one, `4a yes` keeps one. Once every
  item has an answer, kept decisions go in the node's `## Decisions` and actions in `## Next`, each
  linking to its line in the transcript, and the meeting's `index.md` is marked `extracted: true`.
- **nflight-hq**: the items are written into the PR that files the meeting, so merging the PR approves them.
- **btt-hq**: no extraction (`extract: false` in `mounts.yaml`), so BTT transcripts never go to Claude for it.

Turn extraction off for this machine with `ingest: { extract: false }` in `~/.hq/config.yaml`.
A copy that arrives after its meeting was filed goes straight to the same place.
`inbox/ledger.jsonl` records every source id seen, so nothing is filed twice.

### Setting up the job machine

Keys go in `~/.hq/env` (one `KEY=value` per line; hq reads it itself, so the scheduled task sees them too).
Settings go in `~/.hq/config.yaml` (see `tool/config.example.yaml`; everything is optional).

| What | Keys |
|---|---|
| Calendar (your Google Calendar's secret iCal address) | `GOOGLE_CALENDAR_ICS` |
| Zoom (Server-to-Server OAuth app on the account that hosts the meetings) | `ZOOM_ACCOUNT_ID`, `ZOOM_CLIENT_ID`, `ZOOM_CLIENT_SECRET` |
| Claude's proposals and pulled decisions | `ANTHROPIC_API_KEY` |
| Opening PRs/MRs in nflight-hq and btt-hq (later) | `GITHUB_TOKEN`, `GITLAB_TOKEN` |

Plaud comes through Plaud's own MCP server (`npx -y @plaud-ai/mcp@latest`), which hq starts by itself.
Sign in once with `npx -y @plaud-ai/mcp@latest install`; it keeps its token in `~/.plaud`.

Zoom only has transcripts for meetings recorded to the cloud with "Create audio transcript" on,
and only on the host's account. Its app needs the scopes `cloud_recording:read:list_user_recordings:admin`
and `cloud_recording:read:recording:admin`.

`hq doctor` checks each source and prints counts (never transcript text). `hq ingest collect --dry-run`
shows what the job would queue without changing anything. Then schedule it with
`tool/scripts/schedule-windows.ps1` (Task Scheduler, 6 AM daily) or the cron line in `tool/scripts/crontab.txt`.
