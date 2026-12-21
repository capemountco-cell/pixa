import { createFileRoute } from "@tanstack/react-router";

import { handle, json, readJson } from "@/server/api/http";
import { listMovies, startMovie } from "@/server/api/studio";

export const Route = createFileRoute("/api/movies/")({
  server: {
    handlers: {
      GET: handle(async ({ owner }) => json({ movies: await listMovies(owner) })),
      POST: handle(async ({ request, owner }) =>
        json(await startMovie(await readJson(request), owner), 201),
      ),
    },
  },
});
