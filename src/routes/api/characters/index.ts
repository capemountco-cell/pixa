import { createFileRoute } from "@tanstack/react-router";

import { handle, json, readJson } from "@/server/api/http";
import { createCharacter, listLibrary } from "@/server/api/studio";

export const Route = createFileRoute("/api/characters/")({
  server: {
    handlers: {
      GET: handle(async () => json({ characters: await listLibrary("characters") })),
      POST: handle(async ({ request }) =>
        json(await createCharacter(await readJson(request)), 201),
      ),
    },
  },
});
