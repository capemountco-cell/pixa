// @vitest-environment node
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import {
  setupHarness,
  makeReferences,
  runUntil,
  movieStatus,
  type Harness,
} from "@/test/server-harness";
import { createMovie } from "@/server/pipeline/orchestrator";
import { approvePreview, movieDetail, redoPreview } from "@/server/api/studio";
import { getMovie, listShots } from "@/server/repo";
import { sql } from "@/server/db/client";
import { RATING_VISUAL, isContentRejection } from "@/server/pipeline/prompts";

let h: Harness;
beforeAll(async () => {
  process.env["MOCK_QC_FAIL_EVERY"] = "0";
  h = await setupHarness("preview", { latencyScale: 0.3 });
}, 60_000);
afterAll(async () => h?.teardown());

const count = async (movieId: string, purpose: string) =>
  (
    await sql()<
      { n: number }[]
    >`select count(*)::int n from predictions where movie_id = ${movieId} and purpose = ${purpose}`
  )[0]!.n;

describe("preview before rendering", () => {
  it("stops with one frame per shot, redraws on request, renders only after approval", async () => {
    const refs = await makeReferences(h.dataDir);
    const movie = await createMovie({
      mode: "story",
      storyline: "Elena and Marco race to the hotel pool for the last sun lounger.",
      durationSeconds: 30,
      quality: "draft",
      contentRating: "pg13",
      previewBeforeRender: true,
      referenceAssetIds: refs,
      budgetUsd: 30,
    });
    const w = await runUntil(
      async () =>
        ["awaiting_approval", "completed", "failed", "paused"].includes(
          await movieStatus(movie.id),
        ),
      { timeoutMs: 240_000 },
    );
    if ((await movieStatus(movie.id)) !== "awaiting_approval")
      console.error(
        JSON.stringify(
          await sql()`select level, message from events where movie_id = ${movie.id} order by id desc limit 8`,
        ),
      );
    expect(await movieStatus(movie.id)).toBe("awaiting_approval");

    // A frame for every shot; no video has been paid for.
    const shots = await listShots(movie.id);
    expect(shots.length).toBeGreaterThan(1);
    expect(
      shots.every((s) => s.preview_asset_id && s.preview_spec_version === s.spec_version),
    ).toBe(true);
    expect(await count(movie.id, "render")).toBe(0);
    const d = await movieDetail(movie.id);
    expect(d.movie.finishEstimateUsd).toBeGreaterThan(0);
    expect(d.shots.every((s) => s.previewUrl && s.previewCurrent)).toBe(true);

    // The PG-13 rating reached the writers and the frames.
    const [sb] = await sql()<
      { input: Record<string, unknown> }[]
    >`select input from predictions where movie_id = ${movie.id} and purpose_key like '%:storyboard:%' order by created_at limit 1`;
    expect(JSON.stringify(sb!.input)).toContain("PG-13");
    const [pv] = await sql()<
      { input: Record<string, unknown> }[]
    >`select input from predictions where movie_id = ${movie.id} and purpose_key like '%:preview:%' order by created_at limit 1`;
    expect(String(pv!.input["prompt"])).toContain(RATING_VISUAL.pg13);

    // Redraw one frame with a note: only that frame is paid for again.
    const images = await count(movie.id, "image");
    const target = shots[1]!;
    const before = target.preview_asset_id;
    await redoPreview(movie.id, target.id, { note: "wider shot, sunset light" });
    await runUntil(
      async () => {
        const s = (await listShots(movie.id)).find((x) => x.id === target.id)!;
        return (await movieStatus(movie.id)) === "awaiting_approval" && !!s.preview_asset_id;
      },
      { worker: w, timeoutMs: 120_000 },
    );
    const redone = (await listShots(movie.id)).find((x) => x.id === target.id)!;
    expect(redone.preview_rev).toBe(1);
    expect(redone.preview_asset_id).not.toBe(before);
    expect(await count(movie.id, "image")).toBe(images + 1);
    expect(await count(movie.id, "render")).toBe(0);

    // Approve: the movie renders, and each render gets its approved frame as a reference.
    await approvePreview(movie.id);
    await runUntil(
      async () => ["completed", "failed", "paused"].includes(await movieStatus(movie.id)),
      { worker: w, timeoutMs: 300_000 },
    );
    await w.stop();
    expect((await getMovie(movie.id))!.status).toBe("completed");
    const renders = await sql()<
      { input: Record<string, unknown> }[]
    >`select input from predictions where movie_id = ${movie.id} and purpose = 'render'`;
    expect(renders.length).toBeGreaterThan(0);
    const cut = renders.filter((r) => Array.isArray(r.input["reference_images"]));
    expect(cut.length).toBeGreaterThan(0);
    expect(cut.every((r) => String(r.input["prompt"]).includes("approved storyboard frame"))).toBe(
      true,
    );
    expect(renders.every((r) => String(r.input["prompt"]).includes(RATING_VISUAL.pg13))).toBe(true);
  }, 600_000);
});

describe("content filter rejections", () => {
  it("recognises provider rejections", () => {
    expect(isContentRejection("E005: The input or output was flagged as sensitive.")).toBe(true);
    expect(isContentRejection("Prediction failed: NSFW content detected")).toBe(true);
    expect(isContentRejection("CUDA out of memory")).toBe(false);
  });
});
