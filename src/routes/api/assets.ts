import { createFileRoute } from "@tanstack/react-router";

import { handle, json } from "@/server/api/http";
import { listAssets } from "@/server/api/studio";

export const Route = createFileRoute("/api/assets")({
  server: {
    handlers: {
      GET: handle(async ({ request, owner }) => {
        const u = new URL(request.url);
        return json({
          assets: await listAssets(
            {
              ...(u.searchParams.get("kind") ? { kind: u.searchParams.get("kind")! } : {}),
              ...(u.searchParams.get("role") ? { role: u.searchParams.get("role")! } : {}),
            },
            owner,
          ),
        });
      }),
    },
  },
});
