import ical, { type VEvent } from "node-ical";
import type { CalEvent } from "./types.js";

/**
 * Google Calendar events, read with an OAuth refresh token for Shaun's account
 * (GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET, GOOGLE_REFRESH_TOKEN; scope calendar.readonly).
 */
export class GoogleCalendar {
  constructor(
    private calendarId = "primary",
    private env = process.env,
    private fetchImpl: typeof fetch = fetch,
  ) {}

  static configured(env = process.env): boolean {
    return Boolean(env.GOOGLE_CLIENT_ID && env.GOOGLE_CLIENT_SECRET && env.GOOGLE_REFRESH_TOKEN);
  }

  private async token(): Promise<string> {
    const r = await this.fetchImpl("https://oauth2.googleapis.com/token", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        client_id: this.env.GOOGLE_CLIENT_ID!,
        client_secret: this.env.GOOGLE_CLIENT_SECRET!,
        refresh_token: this.env.GOOGLE_REFRESH_TOKEN!,
        grant_type: "refresh_token",
      }),
    });
    if (!r.ok) throw new Error(`Google token: HTTP ${r.status}`);
    return ((await r.json()) as { access_token: string }).access_token;
  }

  async list(fromIso: string, toIso: string): Promise<CalEvent[]> {
    const tok = await this.token();
    const out: CalEvent[] = [];
    let pageToken = "";
    do {
      const q = new URLSearchParams({ timeMin: fromIso, timeMax: toIso, singleEvents: "true", orderBy: "startTime", maxResults: "250" });
      if (pageToken) q.set("pageToken", pageToken);
      const r = await this.fetchImpl(`https://www.googleapis.com/calendar/v3/calendars/${encodeURIComponent(this.calendarId)}/events?${q}`, { headers: { Authorization: `Bearer ${tok}` } });
      if (!r.ok) throw new Error(`Google Calendar: HTTP ${r.status}`);
      const j = (await r.json()) as GList;
      for (const e of j.items ?? []) {
        if (!e.start?.dateTime || !e.end?.dateTime || e.status === "cancelled") continue; // skip all-day
        out.push({
          id: e.id,
          title: e.summary ?? "(no title)",
          start: new Date(e.start.dateTime).toISOString(),
          end: new Date(e.end.dateTime).toISOString(),
          attendees: (e.attendees ?? []).map((a) => a.email.toLowerCase()),
          organizer: e.organizer?.email?.toLowerCase(),
          description: e.description,
        });
      }
      pageToken = j.nextPageToken ?? "";
    } while (pageToken);
    return out;
  }
}

interface GList {
  nextPageToken?: string;
  items?: {
    id: string;
    status?: string;
    summary?: string;
    description?: string;
    start?: { dateTime?: string };
    end?: { dateTime?: string };
    attendees?: { email: string }[];
    organizer?: { email?: string };
  }[];
}

/**
 * Google Calendar through its secret iCal address (Settings > your calendar > Integrate calendar >
 * "Secret address in iCal format"), in GOOGLE_CALENDAR_ICS. No Google Cloud project needed.
 * Recurring events are expanded, so each weekly meeting gets its own instance.
 */
export class IcsCalendar {
  constructor(
    private url: string,
    private fetchImpl: typeof fetch = fetch,
  ) {}

  static configured(env = process.env): boolean {
    return Boolean(env.GOOGLE_CALENDAR_ICS);
  }

  async list(fromIso: string, toIso: string): Promise<CalEvent[]> {
    const r = await this.fetchImpl(this.url);
    if (!r.ok) throw new Error(`calendar feed: HTTP ${r.status}`);
    return eventsFromIcs(await r.text(), fromIso, toIso);
  }
}

function pv(v: unknown): string | undefined {
  if (v === undefined || v === null) return undefined;
  if (typeof v === "string") return v;
  if (typeof v === "object" && "val" in (v as object)) return String((v as { val: unknown }).val);
  return String(v);
}

function emails(v: unknown): string[] {
  const list = Array.isArray(v) ? v : v ? [v] : [];
  return list.map((a) => (pv(a) ?? "").replace(/^mailto:/i, "").toLowerCase()).filter((e) => e.includes("@"));
}

/** Timed events (and instances of recurring ones) that overlap [from, to]. All-day and cancelled events are dropped. */
export function eventsFromIcs(text: string, fromIso: string, toIso: string): CalEvent[] {
  const from = new Date(fromIso);
  const to = new Date(toIso);
  const parsed = ical.sync.parseICS(text);
  const out: CalEvent[] = [];
  for (const c of Object.values(parsed)) {
    if (!c || (c as { type?: string }).type !== "VEVENT") continue;
    const ev = c as VEvent;
    const instances = ev.rrule
      ? ical.expandRecurringEvent(ev, { from, to, expandOngoing: true })
      : [{ start: ev.start, end: ev.end ?? ev.start, isFullDay: ev.datetype === "date", event: ev }];
    for (const inst of instances) {
      const e = inst.event;
      if (inst.isFullDay || e.status === "CANCELLED") continue;
      const s = new Date(inst.start as unknown as Date);
      const en = new Date(inst.end as unknown as Date);
      if (en < from || s > to) continue;
      out.push({
        id: ev.rrule ? `${ev.uid}_${s.toISOString()}` : ev.uid,
        title: pv(e.summary) ?? "(no title)",
        start: s.toISOString(),
        end: en.toISOString(),
        attendees: emails((e as { attendee?: unknown }).attendee),
        organizer: emails((e as { organizer?: unknown }).organizer)[0],
        description: pv((e as { description?: unknown }).description),
      });
    }
  }
  return out.sort((a, b) => a.start.localeCompare(b.start));
}
