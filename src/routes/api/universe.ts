import { createFileRoute } from "@tanstack/react-router";

import { handle, json } from "@/server/api/http";
import { universeBible } from "@/server/api/studio";

export const Route = createFileRoute("/api/universe")({
  server: { handlers: { GET: handle(async () => json(await universeBible())) } },
});
