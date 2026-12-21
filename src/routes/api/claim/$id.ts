import { createFileRoute } from "@tanstack/react-router";

import { handle } from "@/server/api/http";
import { redeemClaimToken } from "@/server/ownership";

/**
 * Opening a claim link (made with `make-movie.ts claim-link`) gives every movie and
 * upload that has no owner yet to this device, then goes to the movie list.
 */
export const Route = createFileRoute("/api/claim/$id")({
  server: {
    handlers: {
      GET: handle(async ({ params, owner }) => {
        const r = await redeemClaimToken(params.id, owner);
        return new Response(null, {
          status: 303,
          headers: { location: `/?claimed=${r.movies}`, "cache-control": "no-store" },
        });
      }),
    },
  },
});
