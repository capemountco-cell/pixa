import { createFileRoute } from "@tanstack/react-router";

import { handle, json, readJson } from "@/server/api/http";
import { readSettings, writeSettings } from "@/server/api/studio";

export const Route = createFileRoute("/api/settings/")({
  server: {
    handlers: {
      GET: handle(async () => json(await readSettings())),
      PUT: handle(async ({ request }) => json(await writeSettings(await readJson(request)))),
    },
  },
});
