import { createFileRoute } from "@tanstack/react-router";

import { handle, json } from "@/server/api/http";
import { queueOverview } from "@/server/api/studio";

export const Route = createFileRoute("/api/queue")({
  server: { handlers: { GET: handle(async ({ owner }) => json(await queueOverview(owner))) } },
});
