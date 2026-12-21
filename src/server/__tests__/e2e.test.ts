// @vitest-environment node
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import {
  setupHarness,
  makeReferences,
  runUntil,
  movieStatus,
  type Harness,
} from "@/test/server-harness";
import { createMovie } from "@/server/pipeline/orchestrator";
import { getMovie, listShots, listTakes } from "@/server/repo";
import { sql } from "@/server/db/client";
import { assetPath, getAsset } from "@/server/assets";
import { ffmpeg, probe } from "@/server/media/ffmpeg";
import { editShot, movieDetail, reexport } from "@/server/api/studio";
import type { WorkerHandle } from "@/server/worker";

const execFileP = promisify(execFile);
let h: Harness;
let worker: WorkerHandle | undefined;
beforeAll(async () => {
  process.env["MOCK_QC_FAIL_EVERY"] = "0";
  h = await setupHarness("e2e");
}, 60_000);
afterAll(async () => {
  await worker?.stop();
  await h?.teardown();
});

async function events(movieId: string) {
  return sql()`select stage, level, message from events where movie_id = ${movieId} order by id desc limit 20`;
}

describe("full upload → export pipeline (mock provider)", () => {
  let movieId = "";

  it("produces a verified 1080x1920 H.264/AAC movie with bilingual subtitles", async () => {
    const refs = await makeReferences(h.dataDir);
    const movie = await createMovie({
      mode: "automatic",
      durationSeconds: 30,
      languages: ["en"],
      subtitleLanguages: ["en", "it"],
      quality: "draft",
      referenceAssetIds: refs,
      budgetUsd: 40,
    });
    movieId = movie.id;
    worker = await runUntil(
      async () => ["completed", "failed", "paused"].includes(await movieStatus(movie.id)),
      { timeoutMs: 300_000 },
    );
    const done = await getMovie(movie.id);
    if (done?.status !== "completed") console.error(await events(movie.id));
    expect(done?.status).toBe("completed");

    // Final playback check: probe + a full decode with no errors.
    const asset = await getAsset(done!.final_asset_id!);
    const file = await assetPath(asset!);
    const p = await probe(file);
    expect(p.width).toBe(1080);
    expect(p.height).toBe(1920);
    expect(p.videoCodec).toBe("h264");
    expect(p.audioCodec).toBe("aac");
    expect(Math.abs(p.duration - 30)).toBeLessThan(3.5);
    const decode = await ffmpeg(["-v", "error", "-i", file, "-f", "null", "-"]);
    expect(decode.stderr.trim()).toBe("");

    // Captions are optional: nothing embedded in the MP4 (players can auto-show embedded
    // tracks); EN and IT ship as separate SRT/VTT files that viewers switch on.
    const subs = await execFileP("ffprobe", [
      "-v",
      "error",
      "-select_streams",
      "s",
      "-show_entries",
      "stream=codec_name",
      "-of",
      "json",
      file,
    ]);
    expect((JSON.parse(subs.stdout) as { streams: unknown[] }).streams.length).toBe(0);
    const sidecars = (asset!.meta["subtitles"] ?? {}) as Record<
      string,
      { srt: string; vtt: string }
    >;
    expect(Object.keys(sidecars).sort()).toEqual(["en", "it"]);

    // Screenplay + validated storyboard exist; every shot has a chosen take.
    expect(done!.screenplay?.scenes.length).toBeGreaterThan(0);
    const shots = await listShots(movie.id);
    expect(shots.length).toBeGreaterThanOrEqual(3);
    expect(shots.every((s) => s.best_take_id)).toBe(true);

    // The provider adapter mapped @CODE references to [ImageN] labels in submission order.
    const takes = await listTakes(shots[0]!.id);
    expect(takes[0]!.prompt).toMatch(/\[Image1\]/);
    expect(takes[0]!.prompt).not.toMatch(/@CHAR_/);
    const [render] = await sql()<
      { input: Record<string, unknown> }[]
    >`select input from predictions where purpose = 'render' order by created_at limit 1`;
    expect(Array.isArray(render!.input["reference_images"])).toBe(true);
    expect((render!.input["reference_images"] as string[]).length).toBeGreaterThan(0);
    expect(render!.input["resolution"]).toBe("480p");

    // Every prediction is persisted with its own idempotency key and a confirmed cost.
    const dup =
      await sql()`select purpose_key from predictions group by purpose_key having count(*) > 1`;
    expect(dup.length).toBe(0);
    const [costs] = await sql()<{ unconfirmed: number; total: number }[]>`
      select count(*) filter (where status = 'succeeded' and confirmed_cost is null)::int unconfirmed, coalesce(sum(confirmed_cost),0)::float8 total from predictions`;
    expect(costs!.unconfirmed).toBe(0);
    expect(costs!.total).toBeGreaterThan(0);
    expect(costs!.total).toBeLessThanOrEqual(40);
    expect(h.fake.stats().created).toBe(
      Number(
        (await sql()`select count(*)::int n from predictions where replicate_id is not null`)[0]![
          "n"
        ],
      ),
    );
  }, 320_000);

  it("keeps subtitles in sync with the edit", async () => {
    const d = await movieDetail(movieId);
    const subs = d.movie.edit.subtitles!;
    expect(subs.cues.length).toBeGreaterThan(0);
    expect(
      Object.keys(
        d.movie.subtitleTracks.length
          ? Object.fromEntries(d.movie.subtitleTracks.map((t) => [t.language, 1]))
          : {},
      ),
    ).toEqual(expect.arrayContaining(["en", "it"]));
    // Each cue sits inside the window of the shot whose dialogue it carries, and cues never overlap.
    const timeline = d.movie.edit.timeline
      .filter((t) => t.enabled)
      .map((t) => d.shots.find((s) => s.id === t.shotId)!);
    let t = 0;
    const windows: { start: number; end: number; lines: string[] }[] = [];
    for (const [i, s] of timeline.entries()) {
      const x =
        i === 0
          ? 0
          : s.spec.transition_in === "dissolve"
            ? Math.min(0.5, s.spec.edit_duration / 3)
            : s.spec.transition_in === "whip_pan"
              ? 0.25
              : 0;
      const start = Math.max(0, t - x);
      windows.push({
        start,
        end: start + s.spec.edit_duration,
        lines: s.spec.dialogue.map((l) => l.text),
      });
      t = start + s.spec.edit_duration;
    }
    for (const c of subs.cues) {
      const w = windows.find((win) => win.lines.includes(c.texts["en"]!));
      expect(w, `cue "${c.texts["en"]}" belongs to a shot`).toBeTruthy();
      expect(c.start).toBeGreaterThanOrEqual(w!.start - 0.05);
      expect(c.end).toBeLessThanOrEqual(w!.end + 0.05);
      expect(c.texts["it"]).toBeTruthy();
    }
    const sorted = [...subs.cues].sort((a, b) => a.start - b.start);
    for (let i = 1; i < sorted.length; i++)
      expect(sorted[i]!.start).toBeGreaterThanOrEqual(sorted[i - 1]!.end - 0.01);
  });

  it("regenerates a single edited shot and re-exports without touching the others", async () => {
    const before = await listShots(movieId);
    const target = before.find((s) => s.spec.dialogue.length > 0)!;
    const otherAttempts = before.filter((s) => s.id !== target.id).map((s) => [s.id, s.attempts]);
    const exportVersion = (await getMovie(movieId))!.export_version;
    const speaker = target.spec.dialogue[0]!.speaker;
    await editShot(movieId, target.id, {
      dialogue: [{ ...target.spec.dialogue[0]!, speaker, text: "An entirely new line, darling." }],
      note: "keep the earrings visible",
      regenerate: true,
    });
    await runUntil(
      async () => {
        const m = await getMovie(movieId);
        return !!m && m.export_version > exportVersion && m.status === "completed";
      },
      { worker: worker!, timeoutMs: 180_000 },
    );
    const after = await listShots(movieId);
    const edited = after.find((s) => s.id === target.id)!;
    expect(edited.spec_version).toBe(target.spec_version + 1);
    expect(edited.attempts).toBeGreaterThan(target.attempts);
    for (const [id, attempts] of otherAttempts)
      expect(after.find((s) => s.id === id)!.attempts).toBe(attempts);
    const m = (await getMovie(movieId))!;
    expect(
      m.edit.subtitles!.cues.some((c) => c.texts["en"] === "An entirely new line, darling."),
    ).toBe(true);
    const take = (await listTakes(edited.id)).at(-1)!;
    expect(take.prompt).toMatch(/keep the earrings visible/);
  }, 200_000);

  it("keeps a shot's dialogue when an edit does not mention it", async () => {
    const target = (await listShots(movieId)).find((s) => s.spec.dialogue.length > 0)!;
    await editShot(movieId, target.id, { lighting: "soft candlelight", regenerate: false });
    const edited = (await listShots(movieId)).find((s) => s.id === target.id)!;
    expect(edited.spec.lighting).toBe("soft candlelight");
    expect(edited.spec.dialogue).toEqual(target.spec.dialogue);
  });

  it("re-exports on demand (e.g. after reordering scenes)", async () => {
    const m0 = (await getMovie(movieId))!;
    await reexport(movieId);
    await runUntil(
      async () => ((await getMovie(movieId))?.export_version ?? 0) > m0.export_version,
      { worker: worker!, timeoutMs: 120_000 },
    );
    expect((await getMovie(movieId))!.status).toBe("completed");
  }, 130_000);
});
