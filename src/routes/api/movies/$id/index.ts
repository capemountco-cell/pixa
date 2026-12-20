import { createFileRoute } from "@tanstack/react-router";

import { handle, json, readJson } from "@/server/api/http";
import { movieAction, movieDetail } from "@/server/api/studio";

export const Route = createFileRoute("/api/movies/$id/")({
  server: {
    handlers: {
      GET: handle(async ({ params }) => json(await movieDetail(params.id))),
      POST: handle(async ({ request, params }) =>
        json(await movieAction(params.id, await readJson(request))),
      ),
    },
  },
});
