import type { Shot } from "@/domain/schemas";

export interface TimelineClip {
  shotId: string;
  shotKey: string;
  spec: Shot;
  clipPath: string;
  start: number; // seconds on the final timeline
  duration: number;
  transitionIn: string;
  xfade: number; // overlap with previous clip (seconds)
}

export interface Cue {
  index: number;
  start: number;
  end: number;
  speaker: string;
  texts: Record<string, string>;
}

export const XFADE_SECONDS: Record<string, number> = {
  dissolve: 0.5,
  whip_pan: 0.25,
  match_cut: 0,
  fade_in: 0,
  fade_out: 0,
  cut: 0,
  continuous: 0,
};

/** Lay the edit out on a timeline, accounting for cross-fade overlaps. */
export function layoutTimeline(items: Omit<TimelineClip, "start" | "xfade">[]): {
  clips: TimelineClip[];
  total: number;
} {
  const clips: TimelineClip[] = [];
  let t = 0;
  items.forEach((it, i) => {
    const x =
      i === 0
        ? 0
        : Math.min(
            XFADE_SECONDS[it.transitionIn] ?? 0,
            it.duration / 3,
            (clips[i - 1]?.duration ?? 1) / 3,
          );
    const start = Math.max(0, t - x);
    clips.push({ ...it, start, xfade: x });
    t = start + it.duration;
  });
  return { clips, total: t };
}

/** Subtitle cues from the storyboard's exact dialogue, mapped onto the final timeline. */
export function cuesFromTimeline(clips: TimelineClip[], language: string): Cue[] {
  const cues: Cue[] = [];
  for (const c of clips) {
    const winStart = c.spec.edit_in;
    const winEnd = c.spec.edit_in + c.duration;
    for (const d of c.spec.dialogue) {
      const s = Math.max(d.start, winStart);
      const e = Math.min(d.end, winEnd);
      if (e - s < 0.3) continue; // trimmed out of the edit
      cues.push({
        index: cues.length,
        start: round(c.start + (s - winStart)),
        end: round(c.start + (e - winStart)),
        speaker: d.speaker,
        texts: { [language]: d.text },
      });
    }
  }
  // Never overlap on screen.
  for (let i = 1; i < cues.length; i++) {
    const prev = cues[i - 1]!;
    if (cues[i]!.start < prev.end) prev.end = Math.max(prev.start + 0.3, cues[i]!.start - 0.04);
  }
  return cues;
}

function tokens(s: string): Set<string> {
  return new Set(
    s
      .toLowerCase()
      .replace(/[^\p{L}\p{N}\s']/gu, " ")
      .split(/\s+/)
      .filter((w) => w.length > 1),
  );
}

export function similarity(a: string, b: string): number {
  const A = tokens(a);
  const B = tokens(b);
  if (!A.size || !B.size) return 0;
  let inter = 0;
  for (const w of A) if (B.has(w)) inter++;
  return inter / Math.min(A.size, B.size);
}

/**
 * Snap cues to the speech actually heard in the final mix (from a transcription of
 * the dialogue stem). Only moves a cue when the transcript clearly matches it.
 */
export function alignCues(
  cues: Cue[],
  segments: { start: number; end: number; text: string }[],
  language: string,
  window = 1.5,
): { cues: Cue[]; aligned: number } {
  let aligned = 0;
  const out = cues.map((c) => ({ ...c, texts: { ...c.texts } }));
  for (const c of out) {
    const near = segments.filter((s) => s.end > c.start - window && s.start < c.end + window);
    const matching = near.filter((s) => similarity(s.text, c.texts[language] ?? "") >= 0.5);
    if (!matching.length) continue;
    const start = Math.min(...matching.map((s) => s.start));
    const end = Math.max(...matching.map((s) => s.end));
    if (end - start < 0.3 || end - start > (c.end - c.start) * 2.5 + 1) continue;
    c.start = round(start);
    c.end = round(end);
    aligned++;
  }
  for (let i = 1; i < out.length; i++) {
    const prev = out[i - 1]!;
    if (out[i]!.start < prev.end) prev.end = Math.max(prev.start + 0.3, out[i]!.start - 0.04);
  }
  return { cues: out, aligned };
}

function ts(sec: number, sep: "," | "."): string {
  const ms = Math.max(0, Math.round(sec * 1000));
  const h = Math.floor(ms / 3600000);
  const m = Math.floor((ms % 3600000) / 60000);
  const s = Math.floor((ms % 60000) / 1000);
  const r = ms % 1000;
  return `${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}${sep}${String(r).padStart(3, "0")}`;
}

export function toSrt(cues: Cue[], lang: string): string {
  return cues
    .filter((c) => c.texts[lang])
    .map((c, i) => `${i + 1}\n${ts(c.start, ",")} --> ${ts(c.end, ",")}\n${wrap(c.texts[lang]!)}\n`)
    .join("\n");
}

export function toVtt(cues: Cue[], lang: string): string {
  return `WEBVTT\n\n${cues
    .filter((c) => c.texts[lang])
    .map((c) => `${ts(c.start, ".")} --> ${ts(c.end, ".")}\n${wrap(c.texts[lang]!)}\n`)
    .join("\n")}`;
}

function assTime(sec: number): string {
  const cs = Math.max(0, Math.round(sec * 100));
  const h = Math.floor(cs / 360000);
  const m = Math.floor((cs % 360000) / 6000);
  const s = Math.floor((cs % 6000) / 100);
  return `${h}:${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}.${String(cs % 100).padStart(2, "0")}`;
}

/** ASS file for burn-in; bilingual when two languages are given (secondary smaller, above). */
export function toAss(cues: Cue[], languages: string[], width: number, height: number): string {
  const [primary, secondary] = languages;
  const base = Math.round(height * 0.034);
  const header = `[Script Info]
ScriptType: v4.00+
PlayResX: ${width}
PlayResY: ${height}
WrapStyle: 0
ScaledBorderAndShadow: yes

[V4+ Styles]
Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding
Style: Primary,Inter,${base},&H00FFFFFF,&H000000FF,&H00101010,&H64000000,1,0,0,0,100,100,0,0,1,${Math.max(2, Math.round(base / 14))},1,2,${Math.round(width * 0.08)},${Math.round(width * 0.08)},${Math.round(height * 0.11)},1
Style: Secondary,Inter,${Math.round(base * 0.78)},&H00C8E6FF,&H000000FF,&H00101010,&H64000000,0,1,0,0,100,100,0,0,1,${Math.max(2, Math.round(base / 16))},1,2,${Math.round(width * 0.08)},${Math.round(width * 0.08)},${Math.round(height * 0.11 + base * 1.35)},1

[Events]
Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text
`;
  const esc = (t: string) => t.replace(/\n/g, "\\N").replace(/[{}]/g, "");
  const lines: string[] = [];
  for (const c of cues) {
    if (primary && c.texts[primary])
      lines.push(
        `Dialogue: 0,${assTime(c.start)},${assTime(c.end)},Primary,,0,0,0,,${esc(wrap(c.texts[primary]))}`,
      );
    if (secondary && c.texts[secondary])
      lines.push(
        `Dialogue: 0,${assTime(c.start)},${assTime(c.end)},Secondary,,0,0,0,,${esc(wrap(c.texts[secondary]))}`,
      );
  }
  return header + lines.join("\n") + "\n";
}

export function wrap(text: string, max = 38): string {
  if (text.length <= max) return text;
  const words = text.split(/\s+/);
  const mid = text.length / 2;
  let best = 0;
  let pos = 0;
  let bestDist = Infinity;
  for (let i = 0; i < words.length - 1; i++) {
    pos += words[i]!.length + 1;
    if (Math.abs(pos - mid) < bestDist) {
      bestDist = Math.abs(pos - mid);
      best = i + 1;
    }
  }
  return `${words.slice(0, best).join(" ")}\n${words.slice(best).join(" ")}`;
}

const ISO3: Record<string, string> = {
  en: "eng",
  it: "ita",
  es: "spa",
  fr: "fra",
  de: "deu",
  pt: "por",
  ja: "jpn",
  zh: "zho",
  ko: "kor",
  ru: "rus",
  ar: "ara",
  nl: "nld",
};
export function iso639_2(code: string): string {
  return ISO3[code] ?? "und";
}

function round(n: number): number {
  return Math.round(n * 1000) / 1000;
}
