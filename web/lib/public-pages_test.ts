import { assertEquals } from "jsr:@std/assert@^1";
import { getClient } from "./dmoz-client.ts";
import { CATEGORY_SIZE, Op } from "./dmoz-protocol.gen.ts";
import {
  type FakeFrame,
  responseFrame,
  startFakeBackend,
} from "./dmoz-fake-backend.ts";
import { homePage } from "./home-data.ts";
import type { Rendered } from "./page-status.ts";
import { categoryPage } from "../routes/category/_lib/categoryPage.ts";
import { searchPage } from "../routes/search/_lib/searchPage.ts";

const NOT_FOUND = 1;
const INVALID = 3;
const ERR = 4;
const TOO_BROAD = 12;
const SUB_STATUS_OFFSET = 6;
const CATEGORY_ID = 7n;
const STATS_BYTES = 48;
const PAST_TTL_MS = 5 * 60_000;
const PAST_STALE_MS = 7 * 3_600_000;

type Mode = "up" | "down" | "missing" | "broad";

function browsePayload(): Uint8Array {
  const payload = new Uint8Array(CATEGORY_SIZE + 2 + 2 + 8);
  new DataView(payload.buffer).setBigUint64(0, CATEGORY_ID, true);
  return payload;
}

const UP_PAYLOADS: Partial<Record<number, Uint8Array>> = {
  [Op.BrowsePath]: browsePayload(),
  [Op.ListSubtreeLinks]: new Uint8Array(4 + 8 + 8),
  [Op.Neighbours]: Uint8Array.of(1, 0, 0),
  [Op.Search]: new Uint8Array(2 + 2 + 1),
  [Op.Stats]: new Uint8Array(STATS_BYTES),
};

function tooBroad(op: number): Uint8Array {
  const frame = responseFrame(op, new Uint8Array(0), INVALID);
  frame[SUB_STATUS_OFFSET] = TOO_BROAD;
  return frame;
}

function reply(mode: Mode, frame: FakeFrame): Uint8Array {
  if (mode === "broad") return tooBroad(frame.op);
  if (mode === "down") return responseFrame(frame.op, new Uint8Array(0), ERR);
  if (mode === "missing") {
    return responseFrame(frame.op, new Uint8Array(0), NOT_FOUND);
  }
  return responseFrame(frame.op, UP_PAYLOADS[frame.op]);
}

async function settled(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 50));
}

function ask(query: string): URLSearchParams {
  return new URLSearchParams(query);
}

function assertUnavailable(rendered: Rendered<{ error?: string }>): void {
  assertEquals(rendered.init?.status, 503);
  assertEquals(rendered.init?.headers?.["Retry-After"], "30");
  assertEquals(rendered.init?.headers?.["Cache-Control"], "no-store");
  assertEquals(typeof rendered.data.error, "string");
}

function assertServed(rendered: Rendered<{ error?: string }>): void {
  assertEquals(rendered.init?.status ?? 200, 200);
  assertEquals(rendered.data.error, undefined);
}

Deno.test("public pages answer honestly as the backend comes and goes", async (t) => {
  let mode: Mode = "down";
  const backend = startFakeBackend((frame) => reply(mode, frame));
  Deno.env.set("DMOZDB_HOST", "127.0.0.1");
  Deno.env.set("DMOZDB_PORT", String(backend.port));
  const client = getClient();

  const realNow = Date.now;
  let skewMs = 0;
  Date.now = () => realNow() + skewMs;

  const pages = {
    home: () => homePage(),
    category: () => categoryPage("arts", ask("")),
    search: () => searchPage(ask("q=lighthouses&plain=1")),
  };

  try {
    for (const [name, load] of Object.entries(pages)) {
      await t.step(
        `${name}: 503 with Retry-After when nothing is cached`,
        async () => {
          mode = "down";

          assertUnavailable(await load());
        },
      );

      await t.step(
        `${name}: 200 from the backend, then from the cache`,
        async () => {
          mode = "up";
          assertServed(await load());

          const requests = backend.frames.length;
          assertServed(await load());
          assertEquals(backend.frames.length, requests);
        },
      );

      await t.step(
        `${name}: stale data with 200 after the backend goes down`,
        async () => {
          mode = "down";
          skewMs += PAST_TTL_MS;

          const requests = backend.frames.length;
          assertServed(await load());
          await settled();
          assertEquals(backend.frames.length > requests, true);
          assertServed(await load());
        },
      );

      await t.step(
        `${name}: 503 once the stale copy is too old to serve`,
        async () => {
          skewMs += PAST_STALE_MS;

          assertUnavailable(await load());
        },
      );
    }

    await t.step(
      "a category the backend does not have is a 404, never cached",
      async () => {
        mode = "missing";
        const missing = await categoryPage("no/such/place", ask(""));

        assertEquals(missing.init?.status, 404);
        assertEquals(missing.data.error, "Category not found");

        mode = "up";
        assertServed(await categoryPage("no/such/place", ask("")));
      },
    );

    await t.step(
      "sort and tag reuse the cached listing for a path and page",
      async () => {
        mode = "up";
        await categoryPage("science", ask("page=2"));

        const requests = backend.frames.length;
        const sorted = await categoryPage(
          "science",
          ask("page=2&sort=az&tag=x"),
        );

        assertServed(sorted);
        assertEquals(sorted.data.sort, "az");
        assertEquals(backend.frames.length, requests);
      },
    );

    await t.step(
      "a search the backend calls too broad stays a 200 and is not cached",
      async () => {
        mode = "broad";
        const refused = await searchPage(ask("q=the&plain=1"));

        assertEquals(refused.init, undefined);
        assertEquals(typeof refused.data.error, "string");

        mode = "up";
        assertServed(await searchPage(ask("q=the&plain=1")));
      },
    );
  } finally {
    Date.now = realNow;
    client.close();
    await backend.close();
  }
});
