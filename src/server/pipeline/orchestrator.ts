import type { ProductionBible } from "@/domain/schemas";
import { MovieParamsSchema, type MovieParams, type StudioSettings } from "@/domain/settings";

import { db, json } from "../db/client";
import { logEvent } from "../events";
import { BudgetExceededError, CanceledError, movieCommittedCost } from "../predictions";
import { cancelMovieJobs, enqueue } from "../queue";
import {
  getMovie,
  getOrCreateDefaultUniverse,
  getUniverse,
  listShots,
  setStage,
  updateMovie,
  type MovieRow,
  type UniverseRow,
} from "../repo";
import { getSettings } from "../settings";
import { replicate } from "../replicate/client";
import { runAnalysis } from "./analyze";
import { prepareCharacters, prepareSetElements } from "./casting";
import { estimateMovieCost } from "./cost-estimate";
import { editAndExport, produceAudio } from "./postproduction";
import { makePreviews, previewEnabled } from "./preview";
import { interleavedPhotoIds, linkPetPhotos, petBrief, photoFilenames } from "./pets";
import { renderShot, WaitForDependencyError } from "./render";
import { createStoryboard, StoryboardInvalidError, writeScreenplay } from "./writing";

export const JOB_ADVANCE = "movie.advance";
export const JOB_RENDER = "shot.render";
export const JOB_EXPORT = "movie.export";

export interface JobContext {
  onWait: () => Promise<boolean | void>;
}

export async function createMovie(
  input: unknown,
  opts: { ownerId?: string | null } = {},
): Promise<MovieRow> {
  const params: MovieParams = MovieParamsSchema.parse(input);
  const settings = await getSettings();
  const sql = await db();
  let universe;
  if (params.cast?.length) {
    // A pet movie gets a universe of its own, so its characters start from these
    // pets' photos alone and never mix with another production's cast.
    const cast = params.cast;
    params.mode = "story";
    params.concept = params.concept ?? params.storyline;
    params.storyline = petBrief(
      { ...params, storyline: params.concept },
      cast,
      await photoFilenames(cast),
    );
    params.referenceAssetIds = interleavedPhotoIds(cast);
    params.castApproved = false;
    const names = cast.map((p) => p.name);
    const label =
      names.length > 1 ? `${names.slice(0, -1).join(", ")} & ${names.at(-1)}` : names[0];
    [universe] = await sql<
      UniverseRow[]
    >`insert into universes (name, private) values (${`${label}'s movie`}, true) returning *`;
  } else {
    universe = await getOrCreateDefaultUniverse();
  }
  if (!universe) throw new Error("Could not create the universe");
  if (params.budgetUsd === undefined) params.budgetUsd = settings.production.defaultBudgetUsd;
  if (!params.subtitleLanguages.length) params.subtitleLanguages = params.languages;
  const est = await estimateMovieCost(params, settings);
  if (est.total > params.budgetUsd) {
    throw new Error(
      `Estimated cost $${est.total.toFixed(2)} exceeds the $${params.budgetUsd.toFixed(2)} budget. Raise the budget or choose Draft quality / a shorter duration.`,
    );
  }
  const [movie] = await sql<MovieRow[]>`
    insert into movies (owner_id, universe_id, mode, params, estimated_cost, title)
    values (${opts.ownerId ?? null}, ${universe.id}, ${params.mode}, ${json(params)}, ${est.total}, ${params.mode === "storyboard" ? "Storyboard execution" : "New episode"})
    returning *`;
  // Uploaded references belong to the universe library for reuse.
  if (params.cast?.length) {
    await sql`update assets set universe_id = ${universe.id} where id = any(${params.referenceAssetIds}::uuid[])`;
  } else if (params.referenceAssetIds.length) {
    await sql`update assets set universe_id = ${universe.id} where id = any(${params.referenceAssetIds}::uuid[]) and universe_id is null`;
  }
  await logEvent(
    movie!.id,
    "queued",
    `Production queued — estimated $${est.total.toFixed(2)} of $${params.budgetUsd.toFixed(2)} budget`,
    { data: est },
  );
  await enqueue(JOB_ADVANCE, { movieId: movie!.id, dedupeKey: `advance:${movie!.id}` });
  return movie!;
}

export async function cancelMovie(movieId: string): Promise<void> {
  const sql = await db();
  await sql`update movies set cancel_requested = true, updated_at = now() where id = ${movieId}`;
  await cancelMovieJobs(movieId);
  // Cancel in-flight provider work immediately.
  const live = await sql<
    { id: string; replicate_id: string | null }[]
  >`select id, replicate_id from predictions where movie_id = ${movieId} and status in ('reserved','starting','processing')`;
  for (const p of live) {
    if (p.replicate_id)
      await replicate()
        .cancelPrediction(p.replicate_id)
        .catch(() => undefined);
    await sql`update predictions set status = 'canceled', updated_at = now() where id = ${p.id} and status in ('reserved','starting','processing')`;
  }
  await sql`update movies set status = 'canceled', updated_at = now() where id = ${movieId} and status <> 'completed'`;
  await sql`update shots set status = 'canceled' where movie_id = ${movieId} and status in ('pending','rendering','reviewing','retrying')`;
  await logEvent(movieId, null, "Production canceled by user", { level: "warn" });
}

/** Resume a paused (budget / error) production, optionally with a new budget. */
export async function resumeMovie(
  movieId: string,
  patch: { budgetUsd?: number } = {},
): Promise<void> {
  const movie = await getMovie(movieId);
  if (!movie) throw new Error("Movie not found");
  if (movie.status === "canceled") throw new Error("A canceled production cannot be resumed");
  const params = { ...movie.params, ...(patch.budgetUsd ? { budgetUsd: patch.budgetUsd } : {}) };
  await updateMovie(movieId, { params, status: "running", pause_reason: null, error: null });
  const sql = await db();
  await sql`update shots set status = 'pending' where movie_id = ${movieId} and status in ('failed') and best_take_id is null`;
  await enqueue(JOB_ADVANCE, { movieId, dedupeKey: `advance:${movieId}` });
  await logEvent(
    movieId,
    null,
    `Production resumed${patch.budgetUsd ? ` with a $${patch.budgetUsd} budget` : ""}`,
  );
}

async function pause(movie: MovieRow, reason: string): Promise<void> {
  await updateMovie(movie.id, { status: "paused", pause_reason: reason });
  await logEvent(movie.id, movie.stage, `Paused: ${reason}`, { level: "warn" });
}

async function fail(movie: MovieRow, error: string): Promise<void> {
  await updateMovie(movie.id, { status: "failed", error });
  await logEvent(movie.id, movie.stage, `Failed: ${error}`, { level: "error" });
}

async function stageProgress(movieId: string, stage: string, p: number): Promise<void> {
  await setStage(movieId, stage, p);
}

/**
 * Advance a movie through every production stage. Each stage persists its output,
 * so re-running after a crash continues where it stopped.
 */
export async function advanceMovie(movieId: string, ctx: JobContext): Promise<void> {
  let movie = await getMovie(movieId);
  if (!movie) return;
  if (movie.cancel_requested || movie.status === "canceled" || movie.status === "failed") return;
  if (movie.status === "paused" || movie.status === "awaiting_approval") return;
  const settings = await getSettings();
  try {
    if (movie.status === "queued") movie = await updateMovie(movieId, { status: "running" });

    // 1. Reference analysis → production bible
    let universe = (await getUniverse(movie.universe_id))!;
    let bible: ProductionBible | null = universe.bible;
    if (!movie.screenplay) {
      await stageProgress(movieId, "analyzing", 0.1);
      bible = await runAnalysis({
        universeId: movie.universe_id,
        referenceAssetIds: movie.params.referenceAssetIds,
        settings,
        movieId,
        onWait: ctx.onWait,
        ...(movie.params.storyline ? { brief: movie.params.storyline } : {}),
      });
      if (movie.params.cast?.length) {
        const missing = await linkPetPhotos(movie.universe_id, movie.params.cast);
        if (missing.length)
          await logEvent(
            movieId,
            "analyzing",
            `Could not match ${missing.join(", ")} to a character; their extra photos were not linked`,
            { level: "warn" },
          );
      }
      universe = (await getUniverse(movie.universe_id))!;
      // 2. Screenplay
      await stageProgress(movieId, "writing", 0.1);
      const screenplay = await writeScreenplay(movie, bible, settings, ctx.onWait);
      movie = await updateMovie(movieId, { screenplay, title: screenplay.title });
    }
    bible = bible ?? universe.bible;
    if (!bible) throw new Error("Production bible missing");

    // 3. Storyboard (validated before any paid video request)
    if (!movie.storyboard) {
      await stageProgress(movieId, "storyboarding", 0.1);
      const storyboard = await createStoryboard(
        movie,
        movie.screenplay!,
        bible,
        settings,
        ctx.onWait,
      );
      const sql = await db();
      await sql.begin(async (tx) => {
        await tx`delete from shots where movie_id = ${movieId}`;
        for (const [i, s] of storyboard.shots.entries()) {
          await tx`insert into shots (movie_id, shot_key, order_index, spec) values (${movieId}, ${s.shot_id}, ${i}, ${json(s)})`;
        }
        await tx`update movies set storyboard = ${json(storyboard)}, storyboard_version = storyboard_version + 1, updated_at = now() where id = ${movieId}`;
      });
      movie = (await getMovie(movieId))!;
      await updateMovie(movieId, {
        edit: {
          ...movie.edit,
          timeline: (await listShots(movieId)).map((s) => ({ shotId: s.id, enabled: true })),
        },
      });
      movie = (await getMovie(movieId))!;
    }
    const storyboard = movie.storyboard!;

    // 4–5. Character, location and prop assets
    if (
      ["queued", "analyzing", "writing", "storyboarding", "characters", "locations"].includes(
        movie.stage,
      )
    ) {
      await stageProgress(movieId, "characters", 0.05);
      await prepareCharacters(movie, storyboard, bible, settings, ctx.onWait, (p) =>
        stageProgress(movieId, "characters", p),
      );
      await stageProgress(movieId, "locations", 0.1);
      await prepareSetElements(movie, storyboard, bible, settings, ctx.onWait);
      await stageProgress(movieId, "previewing", 0);
      movie = (await getMovie(movieId))!;
    }

    // 5b. Preview: one cheap frame per shot, approved before any paid video render.
    if (movie.stage === "previewing") {
      // Pet movies: the owner checks every pet's character sheet before any frame is drawn.
      if (movie.params.cast?.length && movie.params.castApproved === false) {
        await updateMovie(movieId, { status: "awaiting_approval" });
        await logEvent(
          movieId,
          "characters",
          "Your pets' character sheets are ready. Check each one against your photos, then approve to draw the storyboard.",
        );
        return;
      }
      if (previewEnabled(movie, settings) && !movie.preview_approved_at) {
        // A shot edited during preview may bring in a character or place with no sheet yet.
        await prepareCharacters(movie, movie.storyboard!, bible, settings, ctx.onWait);
        await prepareSetElements(movie, movie.storyboard!, bible, settings, ctx.onWait);
        // Shots edited while frames were drawing are picked up by another pass before
        // handing back for approval (a rerun would otherwise find the movie awaiting it).
        let made = 0;
        for (let pass = 0; pass < 5; pass++) {
          const n = await makePreviews((await getMovie(movieId))!, settings, ctx.onWait, (p) =>
            stageProgress(movieId, "previewing", p),
          );
          made += n;
          if (!n) break;
        }
        const spent = await movieCommittedCost(movieId);
        const est = await estimateMovieCost(movie.params, settings);
        await stageProgress(movieId, "previewing", 1);
        await updateMovie(movieId, { status: "awaiting_approval" });
        await logEvent(
          movieId,
          "previewing",
          `Preview ready (${made} new frame${made === 1 ? "" : "s"}). Spent so far $${spent.toFixed(2)}; finishing the movie is estimated at ~$${est.toFinish.toFixed(2)} more. Review the frames, then approve to render.`,
        );
        return;
      }
      await stageProgress(movieId, "rendering", 0);
      movie = (await getMovie(movieId))!;
    }

    // 6–8. Rendering / QC / regeneration happen in per-shot jobs.
    if (
      movie.stage === "rendering" ||
      movie.stage === "reviewing" ||
      movie.stage === "regenerating"
    ) {
      const shots = await listShots(movieId);
      const open = shots.filter(
        (s) =>
          s.status === "pending" ||
          s.status === "rendering" ||
          s.status === "reviewing" ||
          s.status === "retrying",
      );
      if (open.length) {
        for (const s of open) {
          await enqueue(JOB_RENDER, {
            movieId,
            payload: { shotId: s.id },
            dedupeKey: `render:${s.id}`,
            priority: -s.order_index,
          });
        }
        const done = shots.length - open.length;
        await stageProgress(
          movieId,
          shots.some((s) => s.status === "retrying") ? "regenerating" : "rendering",
          done / shots.length,
        );
        return; // render jobs re-trigger advance when they finish
      }
      const usable = shots.filter((s) => s.best_take_id);
      if (!usable.length) throw new Error("No shot produced a usable take");
      await stageProgress(movieId, "audio", 0.1);
      movie = (await getMovie(movieId))!;
    }

    // 9. Audio
    if (movie.stage === "audio") {
      const audio = await produceAudio(movie, bible, settings, ctx.onWait);
      movie = await updateMovie(movieId, { edit: { ...movie.edit, ...(audio ? { audio } : {}) } });
      await stageProgress(movieId, "editing", 0);
      movie = (await getMovie(movieId))!;
    }

    // 10–11. Edit + export
    if (movie.stage === "editing" || movie.stage === "exporting") {
      await editAndExport(
        movieId,
        settings,
        (stage, p) => stageProgress(movieId, stage, p),
        ctx.onWait,
      );
      const sql = await db();
      await sql`update movies set status = 'completed', stage = 'completed', stage_progress = 1, completed_at = now(), updated_at = now() where id = ${movieId}`;
      const cost = await movieCommittedCost(movieId);
      await logEvent(movieId, "completed", `Movie complete. Spend: $${cost.toFixed(2)}`);
    }
  } catch (e) {
    movie = (await getMovie(movieId))!;
    if (e instanceof CanceledError) return;
    if (e instanceof BudgetExceededError) return pause(movie, e.message);
    if (e instanceof StoryboardInvalidError) return fail(movie, e.message);
    throw e;
  }
}

/** Per-shot render job. */
export async function renderShotJob(
  shotId: string,
  ctx: JobContext,
): Promise<{ deferMs?: number }> {
  const settings: StudioSettings = await getSettings();
  const sql = await db();
  const [shot] = await sql<
    { movie_id: string; status: string }[]
  >`select movie_id, status from shots where id = ${shotId}`;
  if (!shot) return {};
  const movie = await getMovie(shot.movie_id);
  if (!movie || movie.cancel_requested || movie.status === "canceled" || movie.status === "paused")
    return {};
  try {
    await renderShot(shotId, settings, ctx.onWait);
  } catch (e) {
    if (e instanceof WaitForDependencyError) return { deferMs: e.delayMs };
    if (e instanceof CanceledError) return {};
    if (e instanceof BudgetExceededError) {
      await pause(movie, e.message);
      return {};
    }
    throw e;
  }
  await enqueue(JOB_ADVANCE, { movieId: shot.movie_id, dedupeKey: `advance:${shot.movie_id}` });
  return {};
}

/** Re-export after editor changes or single-shot regeneration. */
export async function exportJob(movieId: string, ctx: JobContext): Promise<{ deferMs?: number }> {
  const settings = await getSettings();
  const movie = await getMovie(movieId);
  if (!movie || movie.cancel_requested) return {};
  if (movie.status === "paused") return {}; // resumed productions re-enqueue the export
  const shots = await listShots(movieId);
  if (shots.some((s) => ["pending", "rendering", "reviewing", "retrying"].includes(s.status))) {
    for (const s of shots.filter((x) =>
      ["pending", "rendering", "reviewing", "retrying"].includes(x.status),
    )) {
      await enqueue(JOB_RENDER, {
        movieId,
        payload: { shotId: s.id, then: "export" },
        dedupeKey: `render:${s.id}`,
      });
    }
    return { deferMs: 15_000 }; // wait for the regenerated shots, then export
  }
  await updateMovie(movieId, { status: "running" });
  await editAndExport(
    movieId,
    settings,
    (stage, p) => stageProgress(movieId, stage, p),
    ctx.onWait,
  );
  const sql = await db();
  await sql`update movies set status = 'completed', stage = 'completed', stage_progress = 1, completed_at = now(), updated_at = now() where id = ${movieId}`;
  return {};
}

/** Fail a movie whose job permanently failed. */
export async function markMovieFailed(movieId: string, error: string): Promise<void> {
  const movie = await getMovie(movieId);
  if (movie && movie.status !== "canceled" && movie.status !== "completed")
    await fail(movie, error);
}
