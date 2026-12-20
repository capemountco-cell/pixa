import { createFileRoute } from "@tanstack/react-router";

import { handle, json, readJson } from "@/server/api/http";
import { listMovies, startMovie } from "@/server/api/studio";

export const Route = createFileRoute("/api/movies/")({
  server: {
    handlers: {
      GET: handle(async () => json({ movies: await listMovies() })),
      POST: handle(async ({ request }) => json(await startMovie(await readJson(request)), 201)),
    },
  },
});
