import { assertEquals } from "jsr:@std/assert@^1";
import { backendAnswers } from "./backend-health.ts";
import { Op } from "./dmoz-protocol.gen.ts";
import { responseFrame, startFakeBackend } from "./dmoz-fake-backend.ts";
import { handler as processHealth } from "../routes/healthz.ts";
import { handler as backendHealth } from "../routes/healthz/backend.ts";

const SHORT_BUDGET_MS = 150;

function closedPort(): number {
  const listener = Deno.listen({ hostname: "127.0.0.1", port: 0 });
  const port = (listener.addr as Deno.NetAddr).port;
  listener.close();
  return port;
}

function pointBackendAt(port: number): () => void {
  const host = Deno.env.get("DMOZDB_HOST");
  const previous = Deno.env.get("DMOZDB_PORT");
  Deno.env.set("DMOZDB_HOST", "127.0.0.1");
  Deno.env.set("DMOZDB_PORT", String(port));

  return () => {
    if (host === undefined) Deno.env.delete("DMOZDB_HOST");
    else Deno.env.set("DMOZDB_HOST", host);
    if (previous === undefined) Deno.env.delete("DMOZDB_PORT");
    else Deno.env.set("DMOZDB_PORT", previous);
  };
}

const get = (
  route: { GET: (ctx: never) => Response | Promise<Response> },
): Promise<Response> => Promise.resolve(route.GET(undefined as never));

Deno.test("a backend that answers a root-category read is healthy, on a connection of its own", async () => {
  const backend = startFakeBackend((frame) =>
    frame.op === Op.ListRootCategories
      ? responseFrame(Op.ListRootCategories)
      : undefined
  );
  try {
    assertEquals(await backendAnswers("127.0.0.1", backend.port), true);
    assertEquals(await backendAnswers("127.0.0.1", backend.port), true);
    assertEquals(backend.connectionCount(), 2);
    assertEquals(backend.frames.map((frame) => frame.op), [
      Op.ListRootCategories,
      Op.ListRootCategories,
    ]);
  } finally {
    await backend.close();
  }
});

Deno.test("a backend that accepts but never answers is unhealthy once the budget runs out", async () => {
  const backend = startFakeBackend(() => undefined);
  try {
    const started = performance.now();
    const ok = await backendAnswers("127.0.0.1", backend.port, SHORT_BUDGET_MS);

    assertEquals(ok, false);
    assertEquals(performance.now() - started < 1_000, true);
  } finally {
    await backend.close();
  }
});

Deno.test("a backend that answers with an error status is unhealthy", async () => {
  const backend = startFakeBackend((frame) =>
    responseFrame(frame.op, new Uint8Array(0), 1)
  );
  try {
    assertEquals(await backendAnswers("127.0.0.1", backend.port), false);
  } finally {
    await backend.close();
  }
});

Deno.test("/healthz is 200 with the backend down, and /healthz/backend is 503", async () => {
  const restore = pointBackendAt(closedPort());
  try {
    const process = await get(processHealth);
    assertEquals(process.status, 200);
    assertEquals(await process.text(), "ok");

    const backend = await get(backendHealth);
    assertEquals(backend.status, 503);
    assertEquals(await backend.text(), "backend unavailable");
  } finally {
    restore();
  }
});

Deno.test("/healthz/backend is 200 when the backend answers", async () => {
  const backend = startFakeBackend((frame) => responseFrame(frame.op));
  const restore = pointBackendAt(backend.port);
  try {
    const response = await get(backendHealth);
    assertEquals(response.status, 200);
    assertEquals(await response.text(), "ok");
  } finally {
    restore();
    await backend.close();
  }
});
