import { createFileRoute } from "@tanstack/react-router";

import { handle, json, readJson } from "@/server/api/http";
import { estimate } from "@/server/api/studio";

export const Route = createFileRoute("/api/estimate")({
  server: {
    handlers: {
      POST: handle(async ({ request }) => json(await estimate(await readJson(request)))),
    },
  },
});
