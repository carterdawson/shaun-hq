import type { TranscriptLine } from "./types.js";

function toSeconds(ts: string): number {
  const parts = ts.trim().replace(",", ".").split(":").map(Number);
  return parts.reduce((acc, p) => acc * 60 + p, 0);
}

/** Parse a WebVTT transcript (Zoom's format: "Speaker Name: text" in each cue). */
export function parseVtt(vtt: string): TranscriptLine[] {
  const out: TranscriptLine[] = [];
  const blocks = vtt.replace(/\r/g, "").split(/\n\n+/);
  for (const b of blocks) {
    const lines = b.split("\n").filter((l) => l.trim());
    const i = lines.findIndex((l) => l.includes("-->"));
    if (i < 0) continue;
    const t = toSeconds(lines[i].split("-->")[0]);
    const text = lines.slice(i + 1).join(" ").trim();
    if (!text) continue;
    const m = /^([^:]{1,60}):\s+(.*)$/.exec(text);
    const line: TranscriptLine = m ? { t, speaker: m[1].trim(), text: m[2].trim() } : { t, text };
    const prev = out[out.length - 1];
    // Zoom splits one turn into many short cues; join consecutive cues from the same speaker
    if (prev && prev.speaker === line.speaker && line.t - prev.t < 60) prev.text += ` ${line.text}`;
    else out.push(line);
  }
  return out;
}

export function fmtTime(sec: number): string {
  const h = Math.floor(sec / 3600);
  const m = Math.floor((sec % 3600) / 60);
  const s = Math.floor(sec % 60);
  return [h, m, s].map((x) => String(x).padStart(2, "0")).join(":");
}
