import { createFileRoute } from "@tanstack/react-router";

import { handle, HttpError, json, readJson } from "@/server/api/http";
import { approveCast, castDetail, redrawPet } from "@/server/api/studio";

export const Route = createFileRoute("/api/movies/$id/cast")({
  server: {
    handlers: {
      GET: handle(async ({ params }) => json(await castDetail(params.id))),
      POST: handle(async ({ request, params }) => {
        const body = await readJson<{ action?: string; characterId?: string; note?: string }>(
          request,
        );
        if (body.action === "approve") return json(await approveCast(params.id));
        if (body.action === "redraw" && typeof body.characterId === "string")
          return json(await redrawPet(params.id, body.characterId, { note: body.note ?? "" }));
        throw new HttpError(400, "Unknown action (approve | redraw)");
      }),
    },
  },
});
