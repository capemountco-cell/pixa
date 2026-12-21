import { createFileRoute } from "@tanstack/react-router";

import { handle, json, readJson } from "@/server/api/http";
import { movieAction, movieDetail } from "@/server/api/studio";
import { requireMovieOwner } from "@/server/ownership";

export const Route = createFileRoute("/api/movies/$id/")({
  server: {
    handlers: {
      GET: handle(async ({ params, owner }) => {
        await requireMovieOwner(params.id, owner);
        return json(await movieDetail(params.id));
      }),
      POST: handle(async ({ request, params, owner }) => {
        await requireMovieOwner(params.id, owner);
        return json(await movieAction(params.id, await readJson(request)));
      }),
    },
  },
});
