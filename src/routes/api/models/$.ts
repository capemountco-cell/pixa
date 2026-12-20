import { createFileRoute } from "@tanstack/react-router";

import { handle, json } from "@/server/api/http";
import { modelInfo } from "@/server/api/studio";

export const Route = createFileRoute("/api/models/$")({
  server: {
    handlers: { GET: handle(async ({ params }) => json(await modelInfo(params._splat ?? ""))) },
  },
});
