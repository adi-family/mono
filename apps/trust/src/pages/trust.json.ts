import type { APIRoute } from "astro";
import { buildTrustManifest } from "../data/trust";

export const GET: APIRoute = () => {
  const manifest = buildTrustManifest();
  return new Response(JSON.stringify(manifest, null, 2) + "\n", {
    headers: {
      "content-type": "application/json; charset=utf-8",
    },
  });
};
