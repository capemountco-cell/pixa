import { createFileRoute } from "@tanstack/react-router";

import { handle, json, readJson } from "@/server/api/http";
import { patchLibrary } from "@/server/api/studio";

export const Route = createFileRoute("/api/characters/$id")({
  server: {
    handlers: {
      PATCH: handle(async ({ request, params }) =>
        json(await patchLibrary("characters", params.id, await readJson(request))),
      ),
    },
  },
});
