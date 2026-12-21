import { createFileRoute } from "@tanstack/react-router";

import { handle, json } from "@/server/api/http";
import { status } from "@/server/api/studio";

export const Route = createFileRoute("/api/status")({
  server: { handlers: { GET: handle(async () => json(await status())) } },
});
