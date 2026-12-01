import { parseVtt } from "./vtt.js";
import type { Recording } from "./types.js";

/**
 * Zoom cloud-recording transcripts, via a Server-to-Server OAuth app on the Zoom account that hosts the meetings.
 * Needs ZOOM_ACCOUNT_ID, ZOOM_CLIENT_ID, ZOOM_CLIENT_SECRET (scopes: cloud_recording:read:list_user_recordings,
 * cloud_recording:read:recording). Transcripts exist only for meetings recorded to the cloud with
 * "Create audio transcript" on, and only on the host's account.
 */
export class ZoomSource {
  private token?: { value: string; until: number };

  constructor(
    private env = process.env,
    private fetchImpl: typeof fetch = fetch,
  ) {}

  static configured(env = process.env): boolean {
    return Boolean(env.ZOOM_ACCOUNT_ID && env.ZOOM_CLIENT_ID && env.ZOOM_CLIENT_SECRET);
  }

  private async accessToken(): Promise<string> {
    if (this.token && this.token.until > Date.now() + 60_000) return this.token.value;
    const basic = Buffer.from(`${this.env.ZOOM_CLIENT_ID}:${this.env.ZOOM_CLIENT_SECRET}`).toString("base64");
    const url = `https://zoom.us/oauth/token?grant_type=account_credentials&account_id=${encodeURIComponent(this.env.ZOOM_ACCOUNT_ID!)}`;
    const r = await this.fetchImpl(url, { method: "POST", headers: { Authorization: `Basic ${basic}` } });
    if (!r.ok) throw new Error(`Zoom token: HTTP ${r.status}`);
    const j = (await r.json()) as { access_token: string; expires_in: number };
    this.token = { value: j.access_token, until: Date.now() + j.expires_in * 1000 };
    return j.access_token;
  }

  private async api<T>(pathAndQuery: string): Promise<T> {
    const r = await this.fetchImpl(`https://api.zoom.us/v2${pathAndQuery}`, { headers: { Authorization: `Bearer ${await this.accessToken()}` } });
    if (!r.ok) throw new Error(`Zoom ${pathAndQuery}: HTTP ${r.status}`);
    return (await r.json()) as T;
  }

  /** Recordings with a transcript between two dates (YYYY-MM-DD, inclusive). */
  async list(from: string, to: string, skip: (id: string) => boolean = () => false): Promise<Recording[]> {
    const user = this.env.ZOOM_USER ?? "me";
    const out: Recording[] = [];
    let next = "";
    do {
      const q = new URLSearchParams({ from, to, page_size: "300" });
      if (next) q.set("next_page_token", next);
      const page = await this.api<ZoomList>(`/users/${encodeURIComponent(user)}/recordings?${q}`);
      for (const mtg of page.meetings ?? []) {
        const tf = (mtg.recording_files ?? []).find((f) => f.file_type === "TRANSCRIPT" && f.status !== "processing");
        if (!tf) continue;
        const id = `${mtg.uuid}`;
        if (skip(id)) continue;
        const r = await this.fetchImpl(tf.download_url, { headers: { Authorization: `Bearer ${await this.accessToken()}` } });
        if (!r.ok) throw new Error(`Zoom transcript ${mtg.id}: HTTP ${r.status}`);
        const start = tf.recording_start ?? mtg.start_time;
        const end = tf.recording_end ?? new Date(Date.parse(mtg.start_time) + mtg.duration * 60_000).toISOString();
        const lines = parseVtt(await r.text());
        out.push({
          source: "zoom",
          sourceId: id,
          title: mtg.topic,
          start,
          end,
          host: mtg.host_email,
          participants: [...new Set(lines.map((l) => l.speaker).filter((s): s is string => Boolean(s)))],
          lines,
        });
      }
      next = page.next_page_token ?? "";
    } while (next);
    return out;
  }
}

interface ZoomList {
  next_page_token?: string;
  meetings?: {
    uuid: string;
    id: number;
    topic: string;
    start_time: string;
    duration: number;
    host_email?: string;
    recording_files?: { file_type: string; status?: string; download_url: string; recording_start?: string; recording_end?: string }[];
  }[];
}
