import { define } from "../../utils.ts";
import { backendAnswers } from "../../lib/backend-health.ts";

export const handler = define.handlers({
  async GET() {
    const ok = await backendAnswers();

    return new Response(ok ? "ok" : "backend unavailable", {
      status: ok ? 200 : 503,
      headers: { "cache-control": "no-store", "content-type": "text/plain" },
    });
  },
});
