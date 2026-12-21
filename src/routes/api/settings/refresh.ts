import { createFileRoute } from "@tanstack/react-router";

import { handle, json } from "@/server/api/http";
import { refreshModels } from "@/server/api/studio";

export const Route = createFileRoute("/api/settings/refresh")({
  server: { handlers: { POST: handle(async () => json(await refreshModels())) } },
});
