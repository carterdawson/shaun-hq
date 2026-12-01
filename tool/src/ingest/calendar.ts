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
