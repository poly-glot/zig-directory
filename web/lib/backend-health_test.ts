import { assertEquals } from "jsr:@std/assert@^1";
import { sharedBackendHealth } from "./backend-health.ts";
import { DmozClient } from "./dmoz-client.ts";
import { Op } from "./dmoz-protocol.gen.ts";
import { responseFrame, startFakeBackend } from "./dmoz-fake-backend.ts";
import { handler as processHealth } from "../routes/healthz.ts";
import { handler as backendHealth } from "../routes/healthz/backend.ts";

const SHORT_BUDGET_MS = 100;
const SHORT_SHARE_MS = 60;

const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function closedPort(): number {
  const listener = Deno.listen({ hostname: "127.0.0.1", port: 0 });
  const port = (listener.addr as Deno.NetAddr).port;
  listener.close();
  return port;
}

const get = (
  route: { GET: (ctx: never) => Response | Promise<Response> },
): Promise<Response> => Promise.resolve(route.GET(undefined as never));

Deno.test("a backend that answers a root-category read is healthy, over the client it is given", async () => {
  const backend = startFakeBackend((frame) =>
    frame.op === Op.ListRootCategories
      ? responseFrame(Op.ListRootCategories)
      : undefined
  );
  const client = new DmozClient("127.0.0.1", backend.port);
  const healthy = sharedBackendHealth(
    () => client.listRootCategories(0, 1),
    SHORT_BUDGET_MS,
    0,
  );
  try {
    assertEquals(await healthy(), true);
    assertEquals(await healthy(), true);
    assertEquals(backend.connectionCount(), 1);
    assertEquals(backend.frames.length, 2);
  } finally {
    client.close();
    await backend.close();
  }
});

Deno.test("concurrent and closely following requests share one backend read", async () => {
  let reads = 0;
  const healthy = sharedBackendHealth(
    async () => {
      reads++;
      await pause(10);
    },
    SHORT_BUDGET_MS,
    SHORT_SHARE_MS,
  );

  const answers = await Promise.all([healthy(), healthy(), healthy()]);
  assertEquals(answers, [true, true, true]);
  assertEquals(await healthy(), true);
  assertEquals(reads, 1);

  await pause(SHORT_SHARE_MS);
  assertEquals(await healthy(), true);
  assertEquals(reads, 2);
});

Deno.test("a read that outlives the budget is unhealthy at the budget, and the answer is shared too", async () => {
  let reads = 0;
  const healthy = sharedBackendHealth(
    async () => {
      reads++;
      await pause(SHORT_BUDGET_MS * 3);
    },
    SHORT_BUDGET_MS,
    SHORT_BUDGET_MS * 10,
  );

  const started = performance.now();
  assertEquals(await Promise.all([healthy(), healthy()]), [false, false]);
  assertEquals(performance.now() - started < SHORT_BUDGET_MS * 2, true);
  assertEquals(reads, 1);

  await pause(SHORT_BUDGET_MS * 3);
});

Deno.test("a read that fails is unhealthy, and a later read can recover", async () => {
  let failing = true;
  const healthy = sharedBackendHealth(
    () => failing ? Promise.reject(new Error("down")) : Promise.resolve(),
    SHORT_BUDGET_MS,
    0,
  );

  assertEquals(await healthy(), false);
  failing = false;
  assertEquals(await healthy(), true);
});

Deno.test("/healthz is 200 with the backend down, and /healthz/backend is 503", async () => {
  Deno.env.set("DMOZDB_HOST", "127.0.0.1");
  Deno.env.set("DMOZDB_PORT", String(closedPort()));

  const process = await get(processHealth);
  assertEquals(process.status, 200);
  assertEquals(await process.text(), "ok");

  const backend = await get(backendHealth);
  assertEquals(backend.status, 503);
  assertEquals(await backend.text(), "backend unavailable");
});
