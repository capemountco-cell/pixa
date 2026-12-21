import { createFileRoute } from "@tanstack/react-router";

import { handle, json } from "@/server/api/http";
import { applyWebhook } from "@/server/predictions";
import type { ReplicatePrediction } from "@/server/replicate/client";
import { getWebhookSecret, verifyWebhookSignature } from "@/server/replicate/webhooks";

/** Replicate completion webhooks. Signature-verified; polling remains the fallback. */
export const Route = createFileRoute("/api/webhooks/replicate")({
  server: {
    handlers: {
      POST: handle(async ({ request }) => {
        const body = await request.text();
        const secret = await getWebhookSecret();
        const ok = verifyWebhookSignature({
          secret,
          id: request.headers.get("webhook-id"),
          timestamp: request.headers.get("webhook-timestamp"),
          signatureHeader: request.headers.get("webhook-signature"),
          body,
        });
        if (!ok) return json({ error: "invalid signature" }, 401);
        const prediction = JSON.parse(body) as ReplicatePrediction;
        const known = await applyWebhook(prediction);
        return json({ ok: true, known });
      }),
    },
  },
});
