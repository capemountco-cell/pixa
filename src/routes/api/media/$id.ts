import { createFileRoute } from "@tanstack/react-router";

import { handle } from "@/server/api/http";
import { serveMedia } from "@/server/api/studio";

export const Route = createFileRoute("/api/media/$id")({
  server: {
    handlers: {
      GET: handle(async ({ request, params, owner }) => serveMedia(params.id, request, owner)),
    },
  },
});
