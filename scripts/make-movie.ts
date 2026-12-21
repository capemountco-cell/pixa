/**
 * Command-line movie helper, for running Pixa without the web UI.
 * Run a worker alongside it (npm run worker) with the same environment.
 *
 *   tsx scripts/make-movie.ts create --duration 15 --rating general --quality standard \
 *       --budget 12 [--retries 0] [--reuse <movieId>] --storyline "..." ref1.jpg ref2.jpg ...
 *   tsx scripts/make-movie.ts status <movieId>     # status, stage, spend, preview / output files
 *   tsx scripts/make-movie.ts approve <movieId>    # approve the preview frames and render
 *   tsx scripts/make-movie.ts resume <movieId>     # resume a paused or failed movie
 *   tsx scripts/make-movie.ts claim-link           # one-time link: open it in your browser to
 *                                                  # own every movie made here or before devices
 */
import path from "node:path";

import { assetPath, createAssetFromFile, getAsset } from "../src/server/assets";
import { closeDb, ensureMigrated, sql } from "../src/server/db/client";
import { approvePreview, movieAction } from "../src/server/api/studio";
import { createMovie } from "../src/server/pipeline/orchestrator";
import { createClaimToken } from "../src/server/ownership";
import { getMovie } from "../src/server/repo";

function flag(args: string[], name: string): string | undefined {
  const i = args.indexOf(`--${name}`);
  if (i < 0) return undefined;
  const v = args[i + 1];
  args.splice(i, 2);
  return v;
}

async function status(id: string) {
  const m = await getMovie(id);
  if (!m) throw new Error(`No movie ${id}`);
  const [cost] = await sql()<{ c: number }[]>`
    select coalesce(sum(confirmed_cost),0)::float8 c from predictions where movie_id = ${id}`;
  console.log(`status ${m.status} · stage ${m.stage} · confirmed spend $${cost!.c.toFixed(2)}`);
  if (m.error) console.log(`error: ${m.error}`);
  const shots = await sql()<{ shot_key: string; preview_asset_id: string | null }[]>`
    select shot_key, preview_asset_id from shots where movie_id = ${id} order by order_index`;
  for (const s of shots)
    if (s.preview_asset_id)
      console.log(
        `preview ${s.shot_key}: ${await assetPath((await getAsset(s.preview_asset_id))!)}`,
      );
  if (m.final_asset_id)
    console.log(`movie: ${await assetPath((await getAsset(m.final_asset_id))!)}`);
  const events = await sql()<{ level: string; message: string }[]>`
    select level, message from events where movie_id = ${id} order by id desc limit 6`;
  for (const e of events.reverse()) console.log(`  ${e.level}: ${e.message}`);
}

async function main() {
  const [cmd, ...args] = process.argv.slice(2);
  await ensureMigrated();
  if (cmd === "create") {
    const storyline = flag(args, "storyline");
    const duration = Number(flag(args, "duration") ?? 30);
    const rating = flag(args, "rating") === "pg13" ? "pg13" : "general";
    const quality = flag(args, "quality") ?? "standard";
    const budget = flag(args, "budget");
    const retries = flag(args, "retries");
    const refs: string[] = [];
    // --reuse <movieId>: use that movie's reference assets instead of uploading files,
    // so the universe's cached analysis and character sheets are reused.
    const reuse = flag(args, "reuse");
    if (reuse) {
      const [m] = await sql()<
        { params: { referenceAssetIds: string[] } }[]
      >`select params from movies where id = ${reuse}`;
      if (!m) throw new Error(`movie ${reuse} not found`);
      refs.push(...m.params.referenceAssetIds);
    }
    for (const f of args)
      refs.push(
        (await createAssetFromFile({ filePath: f, filename: path.basename(f), role: "reference" }))
          .id,
      );
    const movie = await createMovie({
      mode: storyline ? "story" : "automatic",
      ...(storyline ? { storyline } : {}),
      contentRating: rating,
      previewBeforeRender: true,
      durationSeconds: duration,
      quality,
      languages: ["en"],
      subtitleLanguages: ["en", "it"],
      referenceAssetIds: refs,
      ...(budget ? { budgetUsd: Number(budget) } : {}),
      ...(retries !== undefined ? { maxRetriesPerShot: Number(retries) } : {}),
    });
    console.log(`movie ${movie.id} created with ${refs.length} references`);
  } else if (cmd === "status" && args[0]) {
    await status(args[0]);
  } else if (cmd === "approve" && args[0]) {
    await approvePreview(args[0]);
    console.log("approved; rendering");
  } else if (cmd === "resume" && args[0]) {
    await movieAction(args[0], { action: "resume" });
    console.log("resumed");
  } else if (cmd === "claim-link") {
    const token = await createClaimToken();
    console.log(
      `Open this once, within 24 hours, in the browser that should own the movies with no owner:\n  ${process.env["PUBLIC_BASE_URL"] ?? "http://localhost:3000"}/api/claim/${token}`,
    );
  } else {
    console.log("usage: make-movie.ts create|status|approve|resume|claim-link …");
  }
  await closeDb();
}

main().catch(async (e) => {
  console.error(e);
  await closeDb();
  process.exit(1);
});
