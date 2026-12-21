import { createFileRoute } from "@tanstack/react-router";

import { handle, json, readJson } from "@/server/api/http";
import { patchLibrary } from "@/server/api/studio";

export const Route = createFileRoute("/api/locations/$id")({
  server: {
    handlers: {
      PATCH: handle(async ({ request, params }) =>
        json(await patchLibrary("set_elements", params.id, await readJson(request))),
      ),
    },
  },
});
