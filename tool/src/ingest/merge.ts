import type { CalEvent, Meeting, Recording } from "./types.js";

const t = (s: string) => Date.parse(s);

export function overlapMs(aStart: string, aEnd: string, bStart: string, bEnd: string): number {
  return Math.max(0, Math.min(t(aEnd), t(bEnd)) - Math.max(t(aStart), t(bStart)));
}

/** Overlap as a share of the shorter of the two spans (0..1). */
export function overlapShare(aStart: string, aEnd: string, bStart: string, bEnd: string): number {
  const shorter = Math.min(t(aEnd) - t(aStart), t(bEnd) - t(bStart));
  if (shorter <= 0) return 0;
  return overlapMs(aStart, aEnd, bStart, bEnd) / shorter;
}

/** The calendar event a recording belongs to: the one it overlaps most, if that covers at least half the shorter span. */
export function matchEvent(r: Recording, events: CalEvent[], minShare = 0.5): CalEvent | undefined {
  let best: { e: CalEvent; ms: number } | undefined;
  for (const e of events) {
    const ms = overlapMs(r.start, r.end, e.start, e.end);
    if (ms > 0 && (!best || ms > best.ms)) best = { e, ms };
  }
  if (!best) return undefined;
  return overlapShare(r.start, r.end, best.e.start, best.e.end) >= minShare ? best.e : undefined;
}

function primaryFirst(recs: Recording[]): Recording[] {
  // Zoom first (real speaker names), then the longest recording
  return [...recs].sort((a, b) =>
    (a.source === "zoom" ? 0 : 1) - (b.source === "zoom" ? 0 : 1) ||
    (t(b.end) - t(b.start)) - (t(a.end) - t(a.start)));
}

function build(recs: Recording[], event?: CalEvent): Meeting {
  const ordered = primaryFirst(recs);
  const p = ordered[0];
  const start = new Date(Math.min(...recs.map((r) => t(r.start)))).toISOString();
  const end = new Date(Math.max(...recs.map((r) => t(r.end)))).toISOString();
  return {
    key: event ? `cal-${event.id}` : `${p.source}-${p.sourceId}`,
    title: event?.title ?? ordered.find((r) => r.source === "zoom")?.title ?? p.title,
    start,
    end,
    event,
    recordings: ordered,
  };
}

/**
 * Turn recordings from all sources into meetings. Recordings of the same meeting (the same calendar
 * event, or overlapping by more than half of the shorter one) become one meeting with Zoom as primary.
 */
export function mergeRecordings(recs: Recording[], events: CalEvent[]): Meeting[] {
  const byEvent = new Map<string, { e: CalEvent; recs: Recording[] }>();
  const loose: Recording[] = [];
  for (const r of recs) {
    const e = matchEvent(r, events);
    if (e) {
      const g = byEvent.get(e.id) ?? { e, recs: [] };
      g.recs.push(r);
      byEvent.set(e.id, g);
    } else loose.push(r);
  }
  const groups: { e?: CalEvent; recs: Recording[] }[] = [...byEvent.values()];
  for (const r of loose.sort((a, b) => t(a.start) - t(b.start))) {
    const g = groups.find((g) => g.recs.some((x) => x.source !== r.source || x.sourceId !== r.sourceId) && g.recs.some((x) => overlapShare(r.start, r.end, x.start, x.end) > 0.5));
    if (g) g.recs.push(r);
    else groups.push({ recs: [r] });
  }
  return groups.map((g) => build(g.recs, g.e)).sort((a, b) => t(a.start) - t(b.start));
}
