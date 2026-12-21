/**
 * Background worker entrypoint:  npm run worker
 *
 * PROVIDER_MODE=mock (default without REPLICATE_API_TOKEN) also starts the local
 * fake Replicate API so the whole pipeline runs without spending credits.
 */
import { getConfig } from "./server/config";
import { closeDb, ensureMigrated } from "./server/db/client";
import { startWorker } from "./server/worker";

async function main() {
  const cfg = getConfig();
  await ensureMigrated();
  let mock: { close: () => Promise<void> } | undefined;
  if (cfg.providerMode === "mock") {
    const { startFakeReplicate } = await import("./server/mock/fake-replicate");
    mock = await startFakeReplicate({
      port: cfg.mockReplicatePort,
      dataDir: cfg.dataDir,
      ...(process.env["MOCK_WEBHOOK_SECRET"]
        ? { webhookSecret: process.env["MOCK_WEBHOOK_SECRET"] }
        : {}),
    });
    console.log(`[worker] MOCK provider at ${cfg.replicateApiBase} — no credits are used`);
  } else {
    if (!cfg.replicateApiToken)
      throw new Error("REPLICATE_API_TOKEN is required when PROVIDER_MODE=replicate");
    console.log(
      `[worker] Replicate provider (${cfg.replicateApiBase})${cfg.publicBaseUrl ? `, webhooks → ${cfg.publicBaseUrl}` : ", polling only (set PUBLIC_BASE_URL for webhooks)"}`,
    );
  }
  const worker = await startWorker();
  console.log(`[worker] ${cfg.workerId} started, data dir ${cfg.dataDir}`);
  const shutdown = async (sig: string) => {
    console.log(`[worker] ${sig} — stopping; in-flight jobs resume on next start`);
    await worker.stop();
    await mock?.close();
    await closeDb();
    process.exit(0);
  };
  process.on("SIGINT", () => void shutdown("SIGINT"));
  process.on("SIGTERM", () => void shutdown("SIGTERM"));
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
