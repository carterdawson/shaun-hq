# Running the daily transcript job as a Claude routine

No machine of Shaun's runs anything. Each morning a Claude routine reads Zoom, Plaud and Google Calendar
through Claude's connectors, hands what it found to hq, proposes a home for each recording, and posts the
triage list. Filing happens when Shaun answers, in a Claude session he's part of.

hq does the bookkeeping either way: merging Zoom and Plaud copies, matching calendar events, rules,
the queue, the ledger (so nothing is filed twice), meeting folders, and checking every pulled decision
against the transcript. Claude does the reading and the judgement, through hq's commands.

## Once

1. Shaun connects the **Zoom for Claude** and **Plaud** connectors. Google Calendar is already connected.
2. The routine's sessions have carterdawson/shaun-hq attached, so they can push.
3. hq's home for the routine is `/mnt/project-files/.hq` (this chat's private files, kept between runs).
   It holds `config.yaml` and `pending/`, the transcripts waiting for Shaun's answer. They never go into git.
   `config.yaml`:

   ```yaml
   push: true
   timezone: America/Los_Angeles
   ingest:
     lookbackDays: 3
     llm:
       enabled: false   # Claude routes in the session; hq makes no API calls of its own
   ```

## Every session: set up

```
git clone https://github.com/carterdawson/shaun-hq.git   # or git pull if it's there
cd shaun-hq/tool && npm ci
export HQ_ROOT="$PWD/.." HQ_HOME=/mnt/project-files/.hq
alias hq="npx tsx $PWD/src/cli.ts"
```

## The morning routine (6 AM Pacific, daily)

1. `hq ingest seen` lists the recordings hq already has (`zoom:<uuid>`, `plaud:<id>`). Don't fetch those again.
2. Read the last 3 days through the connectors:
   - **Zoom**: recordings that have a transcript, and the transcript text (WebVTT).
   - **Plaud**: `list_files` for the window, then `get_transcript` (and `get_note` if there is one) for each new file.
     A file with no transcript yet is left for a later run.
   - **Google Calendar**: timed events in the window, with attendees' emails.
3. Write them into a new empty folder outside the repo (e.g. `mktemp -d`), one JSON file per recording plus one
   for the events. Copy fields as the connector gave them; hq understands the usual names:

   ```json
   { "source": "zoom", "uuid": "...", "topic": "NFlight Weekly", "start_time": "2026-12-02T19:01:00Z", "duration": 57, "vtt": "WEBVTT\n\n1\n00:00:01.000 --> ..." }
   { "source": "plaud", "file": { "file_id": "...", "name": "...", "start_time": 1764701880000, "duration": 3780000 }, "transcript": { "segments": [ ... ] }, "note": "..." }
   { "events": [ { "id": "...", "summary": "...", "start": { "dateTime": "..." }, "end": { "dateTime": "..." }, "attendees": [ { "email": "..." } ] } ] }
   ```

   hq also takes its own shape (`sourceId`, `title`, `start`, `end`, `lines: [{t, speaker, text}]`).
   Zoom `duration` is minutes; Plaud `duration` is milliseconds.
4. `hq ingest collect --from <folder>`. It prints what was queued and merged, and any file it couldn't read.
   Fix and rerun for those; the ledger keeps reruns from duplicating anything.
5. For each item in `hq triage` that shows `→ ?`: `hq ingest show <n>`, pick the most specific node it's mainly about,
   then `hq ingest route <n> <target> "<one short reason naming the evidence>" --confidence high|medium|low`.
   A Raising Men episode recording (guest interview, solo episode, Q&A recorded for the show) is
   `hq ingest route <n> skip "<reason>" --corpus raising-men`: that corpus's own ingest owns those.
   Leave items a rule already routed alone.
6. Delete the folder from step 3.
7. Post what `hq triage` prints, as it prints it. If it says "Nothing to file or review.", post nothing.

The routine files nothing and keeps nothing it pulled: both wait for Shaun. It never writes into the
raising-men repo, and never puts transcript text in the repo, the post or memory.

## When Shaun answers the triage

In a session started from his answer, with his message attached:

1. `hq triage answer "<his words, as he wrote them>"`.
2. For each recording item that now has a home in shaun-hq or nflight-hq: `hq ingest transcript <n>`, then write
   `<pulled>/<n>.json` (a new folder outside the repo) with the decisions the people in it made and the action items
   someone committed to. Leave out ideas and options that weren't settled. Each item cites one line:

   ```json
   { "decisions": [ { "text": "Rev B layout is frozen.", "at": "00:01:02", "quote": "going with the Rev B layout" } ],
     "actions":   [ { "text": "Order the DSP test boards.", "at": "00:02:05", "quote": "order the DSP test boards", "owner": "Shaun", "due": "2026-12-04" } ] }
   ```

   `quote` is 4 to 20 words copied from that line; anything whose quote isn't in the transcript is thrown away.
   An empty list means "looked, found nothing". No file means "didn't look". btt-hq has extraction off,
   and `hq ingest transcript` refuses those items.
3. `hq ingest file --pulled <pulled>`, then delete that folder.
4. Tell Shaun what was filed, and show `hq triage` if it now lists pulled items for him to keep or drop.
   His answers to those ("4 yes", "4b skip") go through step 1 alone.
