// @vitest-environment node
/**
 * LIVE smoke test against the real Replicate API. Spends real credits.
 * Runs only when explicitly enabled:
 *
 *   PIXA_LIVE_SMOKE=1 REPLICATE_API_TOKEN=r8_... PIXA_LIVE_BUDGET=6 npm run smoke:live
 *
 * It (1) fetches the live schemas of every configured Replicate model and checks the
 * adapter still produces valid inputs, then (2) produces a 10-second draft movie end
 * to end within PIXA_LIVE_BUDGET dollars (default $6): it stops at the preview, approves
 * it and renders. With ELEVENLABS_API_KEY set, voices come from ElevenLabs.
 *
 * Optional: PIXA_LIVE_RATING=general|pg13 (default general), PIXA_LIVE_STORYLINE,
 * PIXA_LIVE_STOP_AT_PREVIEW=1 (stop after the preview frames; nothing is rendered).
 * The data directory is kept so the output can be inspected.
 */
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import postgres from "postgres";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { setConfigForTests } from "@/server/config";
import { closeDb, db, sql } from "@/server/db/client";
import { resetReplicateForTests } from "@/server/replicate/client";
import { clearSchemaMemo, getModelSchema, validateInput } from "@/server/replicate/schema-registry";
import { clearPricingMemo } from "@/server/replicate/pricing";
import { resetStorageForTests } from "@/server/storage";
import { getSettings } from "@/server/settings";
import { createMovie } from "@/server/pipeline/orchestrator";
import { getMovie } from "@/server/repo";
import { approvePreview } from "@/server/api/studio";
import { assetPath, getAsset } from "@/server/assets";
import { probe } from "@/server/media/ffmpeg";
import { makeReferences, movieStatus, runUntil, TEST_DB_ADMIN } from "@/test/server-harness";

const enabled = process.env["PIXA_LIVE_SMOKE"] === "1" && !!process.env["REPLICATE_API_TOKEN"];
const budget = Number(process.env["PIXA_LIVE_BUDGET"] ?? 6);
const dbName = "pixa_live_smoke";
let dataDir = "";

describe.skipIf(!enabled)("LIVE Replicate smoke test", () => {
  beforeAll(async () => {
    const admin = postgres(TEST_DB_ADMIN, { max: 1, onnotice: () => {} });
    await admin.unsafe(`drop database if exists ${dbName} with (force)`);
    await admin.unsafe(`create database ${dbName}`);
    await admin.end();
    dataDir = await fs.mkdtemp(path.join(os.tmpdir(), "pixa-live-"));
    await closeDb();
    setConfigForTests({
      databaseUrl: TEST_DB_ADMIN.replace(/\/[^/]+$/, `/${dbName}`),
      dataDir,
      providerMode: "replicate",
      replicateApiBase: process.env["REPLICATE_API_BASE"] ?? "https://api.replicate.com",
      replicateApiToken: process.env["REPLICATE_API_TOKEN"],
      publicBaseUrl: process.env["PUBLIC_BASE_URL"],
    });
    resetReplicateForTests();
    resetStorageForTests();
    clearSchemaMemo();
    clearPricingMemo();
    process.env["PIXA_X264_PRESET"] = "veryfast";
    await db();
  }, 60_000);
  afterAll(async () => {
    await closeDb();
  });

  it("reads live model schemas", async () => {
    const s = await getSettings();
    for (const model of new Set(Object.values(s.models))) {
      if (model.startsWith("elevenlabs/")) continue; // not a Replicate model
      const info = await getModelSchema(model, { forceRefresh: true });
      expect(info.source, model).toBe("api");
      expect(Object.keys(info.input.properties ?? {}).length, model).toBeGreaterThan(0);
    }
    const video = await getModelSchema(s.models.videoDraft);
    const v = validateInput(video.input, {
      prompt: "A test shot of a candlelit room, slow push-in.",
      duration: 5,
      aspect_ratio: "9:16",
    });
    expect(v.errors).toEqual([]);
  }, 120_000);

  it(
    `produces a 10-second draft movie within the budget`,
    async () => {
      const refs = await makeReferences(dataDir);
      const movie = await createMovie({
        mode: "story",
        storyline:
          process.env["PIXA_LIVE_STORYLINE"] ??
          "A tiny test scene: Elena lights a candle and smiles at the camera.",
        contentRating: process.env["PIXA_LIVE_RATING"] === "pg13" ? "pg13" : "general",
        previewBeforeRender: true,
        durationSeconds: 10,
        quality: "draft",
        languages: ["en"],
        subtitleLanguages: ["en", "it"],
        referenceAssetIds: refs.slice(0, 1),
        budgetUsd: budget,
        maxRetriesPerShot: 0,
      });
      const ended = ["completed", "failed", "paused", "canceled"];
      const w = await runUntil(
        async () => [...ended, "awaiting_approval"].includes(await movieStatus(movie.id)),
        { timeoutMs: 20 * 60_000, workerId: "live-smoke" },
      );
      if ((await movieStatus(movie.id)) === "awaiting_approval") {
        const frames = await sql()<{ shot_key: string; preview_asset_id: string }[]>`
          select shot_key, preview_asset_id from shots where movie_id = ${movie.id} order by order_index`;
        for (const f of frames)
          console.log(
            `preview ${f.shot_key}: ${await assetPath((await getAsset(f.preview_asset_id))!)}`,
          );
        if (process.env["PIXA_LIVE_STOP_AT_PREVIEW"] === "1") {
          await w.stop();
          expect(frames.every((f) => f.preview_asset_id)).toBe(true);
          return;
        }
        await approvePreview(movie.id);
        await runUntil(async () => ended.includes(await movieStatus(movie.id)), {
          timeoutMs: 40 * 60_000,
          worker: w,
        });
      }
      await w.stop();
      const m = (await getMovie(movie.id))!;
      const log =
        await sql()`select level, message from events where movie_id = ${movie.id} order by id`;
      console.log(log.map((e) => `${e["level"]}: ${e["message"]}`).join("\n"));
      const [cost] = await sql()<{ c: number }[]>`
      select coalesce(sum(confirmed_cost),0)::float8 c from predictions where movie_id = ${movie.id}`;
      console.log(
        `Confirmed spend: $${cost!.c.toFixed(3)} (budget $${budget}) · output kept in ${dataDir}`,
      );
      expect(m.status).toBe("completed");
      const p = await probe(await assetPath((await getAsset(m.final_asset_id!))!));
      expect(p.width).toBe(1080);
      expect(p.height).toBe(1920);
      expect(cost!.c).toBeLessThanOrEqual(budget);
    },
    45 * 60_000,
  );
});
