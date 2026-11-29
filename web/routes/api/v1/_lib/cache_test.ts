import { assertEquals } from "jsr:@std/assert@^1";
import { getClient } from "../../../../lib/dmoz-client.ts";
import { CATEGORY_SIZE, Op } from "../../../../lib/dmoz-protocol.gen.ts";
import {
  type FakeFrame,
  responseFrame,
  startFakeBackend,
} from "../../../../lib/dmoz-fake-backend.ts";
import { categoryPage } from "../../../category/_lib/categoryPage.ts";
import { handler as browse } from "../browse.ts";
import { handler as categoryLinks } from "../categories/[id]/links.ts";
import { handler as linkStatus } from "../links/[id]/status.ts";
import { handler as linkFacts } from "../links/query.ts";
import { handler as neighbours } from "../neighbours.ts";
import { handler as search } from "../search.ts";
import { call } from "./route_call.ts";

const NOT_FOUND = 1;
const ERR = 4;
const CATEGORY_ID = 7n;
const FACTS_READY_BYTES = 1 + 4 * 8 + 2 + 2 + 8;

function browsePayload(): Uint8Array {
  const payload = new Uint8Array(CATEGORY_SIZE + 2 + 2 + 8);
  new DataView(payload.buffer).setBigUint64(0, CATEGORY_ID, true);

  return payload;
}

const PAYLOADS: Partial<Record<number, Uint8Array>> = {
  [Op.BrowsePath]: browsePayload(),
  [Op.ListSubtreeLinks]: new Uint8Array(4 + 8 + 8),
  [Op.Neighbours]: Uint8Array.of(1, 0, 0),
  [Op.QueryLinks]: Uint8Array.of(1, ...new Uint8Array(FACTS_READY_BYTES - 1)),
  [Op.Search]: new Uint8Array(2 + 2 + 1),
};

type Mode = "up" | "down" | "missing";

function reply(mode: Mode, frame: FakeFrame): Uint8Array {
  if (mode === "down") return responseFrame(frame.op, new Uint8Array(0), ERR);
  if (mode === "missing") {
    return responseFrame(frame.op, new Uint8Array(0), NOT_FOUND);
  }

  return responseFrame(frame.op, PAYLOADS[frame.op]);
}

Deno.test("public read API answers come from the cache the second time", async (t) => {
  let mode: Mode = "up";
  const backend = startFakeBackend((frame) => reply(mode, frame));
  Deno.env.set("DMOZDB_HOST", "127.0.0.1");
  Deno.env.set("DMOZDB_PORT", String(backend.port));
  const client = getClient();
  const originalLog = console.log;
  const originalError = console.error;
  console.log = () => {};
  console.error = () => {};

  const reads = {
    "browse of the root": () => call(browse, "/b"),
    "browse of a category": () => call(browse, "/b?path=arts"),
    "search": () => call(search, "/s?q=lighthouses&scope=categories"),
    "category links": () => call(categoryLinks, "/c?limit=5", { id: "7" }),
    "category neighbours": () => call(neighbours, "/n?kind=category&of=arts"),
    "site neighbours": () => call(neighbours, "/n?kind=site&of=Example.com"),
    "link facts": () => call(linkFacts, "/q?words=music&category=arts"),
  };

  try {
    for (const [name, read] of Object.entries(reads)) {
      await t.step(
        `${name}: the second identical call asks nothing`,
        async () => {
          const first = await read();
          const requests = backend.frames.length;
          const second = await read();

          assertEquals(first.status, 200);
          assertEquals(second, first);
          assertEquals(backend.frames.length, requests);
        },
      );
    }

    await t.step(
      "the category page and the API share one browse entry",
      async () => {
        await categoryPage("science", new URLSearchParams());
        const requests = backend.frames.length;

        assertEquals((await call(browse, "/b?path=science")).status, 200);
        assertEquals(backend.frames.length, requests);
      },
    );

    await t.step(
      "a different limit or cursor is a different answer",
      async () => {
        const requests = backend.frames.length;
        await call(categoryLinks, "/c?limit=6", { id: "7" });
        await call(categoryLinks, "/c?limit=5&after_id=9", { id: "7" });

        assertEquals(backend.frames.length, requests + 2);
      },
    );

    await t.step(
      "an unknown category is a 404 with the same body and is not cached",
      async () => {
        mode = "missing";
        const missing = await call(browse, "/b?path=no/such/place");

        assertEquals(missing.status, 404);
        assertEquals(missing.body, { error: 'No category at "no/such/place"' });

        mode = "up";
        assertEquals((await call(browse, "/b?path=no/such/place")).status, 200);
      },
    );

    await t.step("a failure is not cached either", async () => {
      mode = "down";
      const failed = await call(categoryLinks, "/c", { id: "8" });
      assertEquals(failed.status, 502);

      mode = "up";
      assertEquals((await call(categoryLinks, "/c", { id: "8" })).status, 200);
    });

    await t.step(
      "the authenticated status write is refused before any cache or backend",
      async () => {
        const requests = backend.frames.length;
        const post = linkStatus.POST as (ctx: unknown) => Promise<Response>;

        for (let attempt = 0; attempt < 2; attempt++) {
          const response = await post({
            params: { id: "7" },
            req: new Request("http://dmoz.test/api/v1/links/7/status", {
              method: "POST",
              body: JSON.stringify({ status: "approved" }),
            }),
          });
          await response.body?.cancel();

          assertEquals(response.status, 401);
        }
        assertEquals(backend.frames.length, requests);
      },
    );
  } finally {
    console.log = originalLog;
    console.error = originalError;
    client.close();
    await backend.close();
  }
});
