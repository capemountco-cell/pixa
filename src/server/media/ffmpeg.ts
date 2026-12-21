import { spawn } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";

export interface RunResult {
  stdout: string;
  stderr: string;
}

export class FfmpegError extends Error {
  constructor(
    message: string,
    public stderr: string,
  ) {
    super(message);
  }
}

export function run(
  cmd: string,
  args: string[],
  opts: { timeoutMs?: number } = {},
): Promise<RunResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d) => (stdout += d));
    child.stderr.on("data", (d) => {
      stderr += d;
      if (stderr.length > 2_000_000) stderr = stderr.slice(-1_000_000);
    });
    const timer = opts.timeoutMs
      ? setTimeout(() => child.kill("SIGKILL"), opts.timeoutMs)
      : undefined;
    child.on("error", reject);
    child.on("close", (code) => {
      if (timer) clearTimeout(timer);
      if (code === 0) resolve({ stdout, stderr });
      else {
        if (process.env["PIXA_FFMPEG_DEBUG"] === "1")
          console.error(`[ffmpeg failed] ${cmd} ${args.map((a) => JSON.stringify(a)).join(" ")}`);
        reject(
          new FfmpegError(
            `${cmd} exited with ${code}: ${stderr.split("\n").slice(-6).join(" | ")}`,
            stderr,
          ),
        );
      }
    });
  });
}

export const ffmpeg = (args: string[], timeoutMs = 15 * 60_000) =>
  run("ffmpeg", ["-hide_banner", "-nostdin", "-y", ...args], { timeoutMs });

export interface ProbeResult {
  duration: number;
  width?: number;
  height?: number;
  fps?: number;
  hasVideo: boolean;
  hasAudio: boolean;
  videoCodec?: string;
  audioCodec?: string;
  sampleRate?: number;
  formatName: string;
  bitRate?: number;
  tags: Record<string, string>;
}

export async function probe(file: string): Promise<ProbeResult> {
  const { stdout } = await run("ffprobe", [
    "-v",
    "error",
    "-print_format",
    "json",
    "-show_format",
    "-show_streams",
    file,
  ]);
  const j = JSON.parse(stdout) as {
    format?: {
      duration?: string;
      format_name?: string;
      bit_rate?: string;
      tags?: Record<string, string>;
    };
    streams?: {
      codec_type: string;
      codec_name?: string;
      width?: number;
      height?: number;
      r_frame_rate?: string;
      avg_frame_rate?: string;
      duration?: string;
      sample_rate?: string;
      tags?: Record<string, string>;
      disposition?: { attached_pic?: number };
    }[];
  };
  const streams = j.streams ?? [];
  const v = streams.find((s) => s.codec_type === "video" && !s.disposition?.attached_pic);
  const a = streams.find((s) => s.codec_type === "audio");
  const rate = v?.avg_frame_rate && v.avg_frame_rate !== "0/0" ? v.avg_frame_rate : v?.r_frame_rate;
  let fps: number | undefined;
  if (rate) {
    const [n, d] = rate.split("/").map(Number);
    if (n && d) fps = n / d;
  }
  const duration = Number(j.format?.duration ?? v?.duration ?? a?.duration ?? 0) || 0;
  const tags: Record<string, string> = {};
  for (const [k, val] of Object.entries(j.format?.tags ?? {})) tags[k.toLowerCase()] = val;
  return {
    duration,
    ...(v?.width ? { width: v.width } : {}),
    ...(v?.height ? { height: v.height } : {}),
    ...(fps ? { fps } : {}),
    hasVideo: !!v,
    hasAudio: !!a,
    ...(v?.codec_name ? { videoCodec: v.codec_name } : {}),
    ...(a?.codec_name ? { audioCodec: a.codec_name } : {}),
    ...(a?.sample_rate ? { sampleRate: Number(a.sample_rate) } : {}),
    formatName: j.format?.format_name ?? "unknown",
    ...(j.format?.bit_rate ? { bitRate: Number(j.format.bit_rate) } : {}),
    tags,
  };
}

/** Detect hard cuts. Returns cut timestamps in seconds (excluding 0). */
export async function detectShotBoundaries(file: string, threshold = 0.3): Promise<number[]> {
  const { stderr } = await ffmpeg([
    "-i",
    file,
    "-filter:v",
    `select='gt(scene,${threshold})',showinfo`,
    "-an",
    "-f",
    "null",
    "-",
  ]);
  const cuts: number[] = [];
  for (const m of stderr.matchAll(/pts_time:([0-9.]+)/g)) cuts.push(Number(m[1]));
  return cuts.filter((t, i, arr) => i === 0 || t - (arr[i - 1] ?? 0) > 0.25);
}

export async function extractFrame(
  file: string,
  atSeconds: number,
  out: string,
  width = 720,
): Promise<void> {
  await ffmpeg([
    "-ss",
    Math.max(0, atSeconds).toFixed(3),
    "-i",
    file,
    "-frames:v",
    "1",
    "-vf",
    `scale=${width}:-2`,
    "-q:v",
    "3",
    out,
  ]);
}

/** Extract the very last decodable frame of a clip (for continuity chaining). */
export async function extractLastFrame(file: string, out: string): Promise<void> {
  try {
    await ffmpeg(["-sseof", "-0.25", "-i", file, "-update", "1", "-q:v", "2", out]);
    await fs.access(out);
  } catch {
    const p = await probe(file);
    await extractFrame(file, Math.max(0, p.duration - 0.05), out, p.width ?? 720);
  }
}

export async function extractAudio(file: string, out: string): Promise<boolean> {
  const p = await probe(file);
  if (!p.hasAudio) return false;
  await ffmpeg([
    "-i",
    file,
    "-vn",
    "-ac",
    "1",
    "-ar",
    "16000",
    "-c:a",
    "libmp3lame",
    "-b:a",
    "64k",
    out,
  ]);
  return true;
}

/** Build a grid contact sheet from N evenly spaced frames (useful for multimodal review). */
export async function contactSheet(file: string, out: string, frames = 6, cols = 3): Promise<void> {
  const p = await probe(file);
  const step = Math.max(p.duration / frames, 0.04);
  const rows = Math.ceil(frames / cols);
  await ffmpeg([
    "-i",
    file,
    "-vf",
    `fps=1/${step.toFixed(3)},scale=360:-2,tile=${cols}x${rows}`,
    "-frames:v",
    "1",
    "-q:v",
    "3",
    out,
  ]);
}

export interface TechCheck {
  duration: number;
  hasAudio: boolean;
  blackRatio: number;
  frozenRatio: number;
  silenceRatio: number;
  meanVolumeDb: number | null;
}

/** Cheap deterministic checks that complement multimodal QC. */
export async function technicalCheck(file: string): Promise<TechCheck> {
  const p = await probe(file);
  const filters = ["blackdetect=d=0.3:pix_th=0.08", "freezedetect=n=0.002:d=1.5"];
  const args = ["-i", file, "-vf", filters.join(",")];
  if (p.hasAudio) args.push("-af", "silencedetect=n=-45dB:d=0.6,volumedetect");
  args.push("-f", "null", "-");
  const { stderr } = await ffmpeg(args);
  const sumRanges = (re: RegExp) => {
    let total = 0;
    for (const m of stderr.matchAll(re)) total += Number(m[1]);
    return total;
  };
  const black = sumRanges(/black_duration:([0-9.]+)/g);
  const frozen = sumRanges(/freeze_duration: ([0-9.]+)/g);
  const silence = sumRanges(/silence_duration: ([0-9.]+)/g);
  const mv = stderr.match(/mean_volume: (-?[0-9.]+) dB/);
  const d = p.duration || 1;
  return {
    duration: p.duration,
    hasAudio: p.hasAudio,
    blackRatio: Math.min(1, black / d),
    frozenRatio: Math.min(1, frozen / d),
    silenceRatio: p.hasAudio ? Math.min(1, silence / d) : 1,
    meanVolumeDb: mv ? Number(mv[1]) : null,
  };
}

export async function imageSize(file: string): Promise<{ width: number; height: number }> {
  const p = await probe(file);
  return { width: p.width ?? 0, height: p.height ?? 0 };
}

export async function ensureDir(p: string): Promise<string> {
  await fs.mkdir(p, { recursive: true });
  return p;
}

export function escapeFilterPath(p: string): string {
  // Escape for use inside an ffmpeg filter argument (subtitles=..., etc.).
  return p.replace(/\\/g, "/").replace(/:/g, "\\:").replace(/'/g, "\\'");
}

export function tmpName(dir: string, base: string): string {
  return path.join(dir, `${Date.now()}-${Math.random().toString(36).slice(2, 8)}-${base}`);
}
