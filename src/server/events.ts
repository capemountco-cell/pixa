import { db, json } from "./db/client";

export type EventLevel = "debug" | "info" | "warn" | "error";

export async function logEvent(
  movieId: string | null,
  stage: string | null,
  message: string,
  opts: { level?: EventLevel; data?: unknown } = {},
): Promise<void> {
  const sql = await db();
  await sql`insert into events (movie_id, level, stage, message, data)
            values (${movieId}, ${opts.level ?? "info"}, ${stage}, ${message.slice(0, 2000)}, ${json(opts.data ?? null)})`;
  if (process.env["PIXA_LOG_STDOUT"] !== "0") {
    const tag = movieId ? movieId.slice(0, 8) : "-";
    console.log(
      `[${new Date().toISOString()}] ${opts.level ?? "info"} ${tag} ${stage ?? ""} ${message}`,
    );
  }
}
