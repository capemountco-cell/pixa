import { createFileRoute } from "@tanstack/react-router";

import { handle, json } from "@/server/api/http";
import { listLibrary } from "@/server/api/studio";

export const Route = createFileRoute("/api/locations/")({
  server: {
    handlers: {
      GET: handle(async () => json({ elements: await listLibrary("set_elements") })),
    },
  },
});
