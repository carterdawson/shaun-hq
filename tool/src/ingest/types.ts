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
}

export type ItemStatus = "pending" | "approved" | "filed" | "skipped" | "failed";

/** A line in the triage queue. Holds no transcript text: titles, times and proposals only. */
export interface QueueItem {
  n: number;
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
}

export interface LedgerEntry {
  source: SourceKind;
  id: string;
  key: string;
  status: "queued" | "filed" | "skipped";
  target?: string;
  at: string;
}
