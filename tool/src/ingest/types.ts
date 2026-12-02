export type SourceKind = "zoom" | "plaud";

export interface TranscriptLine {
  /** Seconds from the start of the recording. */
  t: number;
  speaker?: string;
  text: string;
}

/** One recording from one source, already downloaded. */
export interface Recording {
  source: SourceKind;
  sourceId: string;
  title: string;
  start: string; // ISO
  end: string; // ISO
  host?: string;
  participants?: string[];
  summary?: string; // e.g. Plaud's AI note
  lines: TranscriptLine[];
}

export interface CalEvent {
  id: string;
  title: string;
  start: string;
  end: string;
  attendees: string[]; // emails
  organizer?: string;
  description?: string;
}

/** One real-world meeting: one or more recordings, maybe matched to a calendar event. */
export interface Meeting {
  key: string; // stable: calendar event id + date, or primary recording id
  title: string;
  start: string;
  end: string;
  event?: CalEvent;
  recordings: Recording[]; // primary first
}

/** "<mount>:<node-id>", e.g. "nflight-hq:ascent". */
export type Target = string;

export interface Proposal {
  target?: Target;
  by: "rule" | "claude" | "none";
  reason: string;
  rule?: string;
  /** Proposed answer is "skip" (a rule said so, or it belongs to a corpus's own ingest). */
  skip?: boolean;
  /** The corpus whose own ingest handles this recording, e.g. raising-men. */
  corpus?: string;
}

/**
 * A decision or action item pulled from a transcript. `at` and `quote` point at the transcript line
 * it came from; anything whose quote can't be found in the transcript is dropped, never kept.
 */
export interface Extracted {
  id: string; // a, b, c...
  kind: "decision" | "action";
  text: string;
  owner?: string;
  due?: string;
  at: string; // HH:MM:SS in the transcript
  quote: string; // verbatim words from that line
}

export type ItemStatus = "pending" | "approved" | "filed" | "skipped" | "failed";

/**
 * A line in the triage queue. A "recording" item holds no transcript text: titles, times and proposals only.
 * A "review" item holds the decisions and action items pulled from a meeting already filed in shaun-hq,
 * waiting for Shaun to keep or drop them (meetings in other repos get theirs in the PR/MR instead).
 */
export interface QueueItem {
  n: number;
  kind?: "recording" | "review";
  key: string;
  title: string;
  start: string;
  end: string;
  sources: { source: SourceKind; id: string }[];
  attendees?: number;
  proposal: Proposal;
  /** Filled by Shaun (via Claude or `hq triage answer`): "yes", "skip", or a target. */
  decision?: string;
  status: ItemStatus;
  filed_to?: string;
  link?: string;
  error?: string;
  queued_on: string;
  /** review items: the meeting folder (relative to shaun-hq) and its node. */
  meeting?: string;
  node?: string;
  items?: Extracted[];
  /** review items: letters Shaun said no to. */
  dropped?: string[];
  /** review items: letters Shaun said yes to (when he answers one at a time). */
  kept?: string[];
}

export interface LedgerEntry {
  source: SourceKind;
  id: string;
  key: string;
  status: "queued" | "filed" | "skipped";
  target?: string;
  at: string;
}
