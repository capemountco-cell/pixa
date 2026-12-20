import path from "node:path";

/**
 * Server-side configuration. Every secret is read from the environment and is
 * never serialised to the client. Nothing in this module may be imported by
 * browser code.
 */
export type ProviderMode = "replicate" | "mock";

function env(name: string): string | undefined {
  const v = process.env[name];
  return v === undefined || v === "" ? undefined : v;
}

export interface ServerConfig {
  databaseUrl: string;
  dataDir: string;
  providerMode: ProviderMode;
  replicateApiToken: string | undefined;
  replicateApiBase: string;
  /** Public base URL of this web app, used to build Replicate webhook URLs. */
  publicBaseUrl: string | undefined;
  /** Optional override for the webhook signing secret (otherwise fetched from Replicate). */
  replicateWebhookSecret: string | undefined;
  workerId: string;
  mockReplicatePort: number;
}

let cached: ServerConfig | undefined;

export function getConfig(): ServerConfig {
  if (cached) return cached;
  const providerMode: ProviderMode =
    (env("PROVIDER_MODE") as ProviderMode | undefined) ??
    (env("REPLICATE_API_TOKEN") ? "replicate" : "mock");
  const mockPort = Number(env("MOCK_REPLICATE_PORT") ?? 8788);
  cached = {
    databaseUrl: env("DATABASE_URL") ?? "postgres://postgres@127.0.0.1:5433/pixa",
    dataDir: path.resolve(env("PIXA_DATA_DIR") ?? path.join(process.cwd(), ".pixa-data")),
    providerMode,
    replicateApiToken: env("REPLICATE_API_TOKEN"),
    replicateApiBase:
      providerMode === "mock"
        ? (env("MOCK_REPLICATE_BASE") ?? `http://127.0.0.1:${mockPort}`)
        : (env("REPLICATE_API_BASE") ?? "https://api.replicate.com"),
    publicBaseUrl: env("PUBLIC_BASE_URL"),
    replicateWebhookSecret: env("REPLICATE_WEBHOOK_SECRET"),
    workerId: env("WORKER_ID") ?? `worker-${process.pid}`,
    mockReplicatePort: mockPort,
  };
  return cached;
}

/** For tests: replace configuration. */
export function setConfigForTests(patch: Partial<ServerConfig>): ServerConfig {
  cached = { ...getConfig(), ...patch };
  return cached;
}
