import { createFileRoute } from "@tanstack/react-router";

import { handle, json, readJson } from "@/server/api/http";
import { shotAction } from "@/server/api/studio";
import { requireMovieOwner } from "@/server/ownership";

export const Route = createFileRoute("/api/movies/$id/shots/$shotId")({
  server: {
    handlers: {
      POST: handle(async ({ request, params, owner }) => {
        await requireMovieOwner(params.id, owner);
        return json(await shotAction(params.id, params.shotId, await readJson(request)));
      }),
    },
  },
});
