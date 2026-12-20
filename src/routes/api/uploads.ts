import { createFileRoute } from "@tanstack/react-router";

import { handle, json } from "@/server/api/http";
import { publicAsset, uploadFiles } from "@/server/api/studio";

export const Route = createFileRoute("/api/uploads")({
  server: {
    handlers: {
      POST: handle(async ({ request }) =>
        json({ assets: (await uploadFiles(request)).map(publicAsset) }, 201),
      ),
    },
  },
});
