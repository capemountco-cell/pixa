import { createFileRoute } from "@tanstack/react-router";

import { handle, json } from "@/server/api/http";
import { usage } from "@/server/api/studio";

export const Route = createFileRoute("/api/usage")({
  server: { handlers: { GET: handle(async ({ owner }) => json(await usage(owner))) } },
});
