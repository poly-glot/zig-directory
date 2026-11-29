import { assertEquals, assertRejects } from "jsr:@std/assert@^1";
import { DataCache, NEVER_EXPIRES } from "./data-cache.ts";

const OPTIONS = { ttlMs: 1_000, staleMs: 10_000 };

function fakeClock() {
  let now = 0;
  return {
    now: () => now,
    advance(ms: number) {
      now += ms;
    },
  };
}

function counter(fail: () => boolean = () => false) {
  let calls = 0;
  return {
    calls: () => calls,
    load() {
      calls += 1;
      return fail()
        ? Promise.reject(new Error("backend down"))
        : Promise.resolve(calls);
    },
  };
}

async function settled(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 0));
}

Deno.test("concurrent callers for one key share a single load", async () => {
  const cache = new DataCache<number>(10, fakeClock().now);
  const source = counter();

  const values = await Promise.all([
    cache.cached("k", OPTIONS, source.load),
    cache.cached("k", OPTIONS, source.load),
    cache.cached("k", OPTIONS, source.load),
  ]);

  assertEquals(values, [1, 1, 1]);
  assertEquals(source.calls(), 1);
});

Deno.test("a value is served without loading again until its ttl passes", async () => {
  const clock = fakeClock();
  const cache = new DataCache<number>(10, clock.now);
  const source = counter();

  await cache.cached("k", OPTIONS, source.load);
  clock.advance(OPTIONS.ttlMs - 1);

  assertEquals(await cache.cached("k", OPTIONS, source.load), 1);
  assertEquals(source.calls(), 1);
});

Deno.test("past its ttl the stale value is returned at once while one refresh runs", async () => {
  const clock = fakeClock();
  const cache = new DataCache<number>(10, clock.now);
  const source = counter();

  await cache.cached("k", OPTIONS, source.load);
  clock.advance(OPTIONS.ttlMs);

  const stale = await Promise.all([
    cache.cached("k", OPTIONS, source.load),
    cache.cached("k", OPTIONS, source.load),
  ]);
  await settled();

  assertEquals(stale, [1, 1]);
  assertEquals(source.calls(), 2);
  assertEquals(await cache.cached("k", OPTIONS, source.load), 2);
  assertEquals(source.calls(), 2);
});

Deno.test("a failed refresh keeps the stale value until staleMs, then the failure reaches the caller", async () => {
  const clock = fakeClock();
  const cache = new DataCache<number>(10, clock.now);
  let down = false;
  const source = counter(() => down);

  await cache.cached("k", OPTIONS, source.load);
  down = true;
  clock.advance(OPTIONS.ttlMs);

  assertEquals(await cache.cached("k", OPTIONS, source.load), 1);
  await settled();
  assertEquals(await cache.cached("k", OPTIONS, source.load), 1);
  assertEquals(source.calls(), 2);

  clock.advance(OPTIONS.ttlMs);
  assertEquals(await cache.cached("k", OPTIONS, source.load), 1);
  await settled();
  assertEquals(source.calls(), 3);

  clock.advance(OPTIONS.staleMs);
  await assertRejects(() => cache.cached("k", OPTIONS, source.load));
  assertEquals(cache.size, 0);
});

Deno.test("a first load that fails rejects and is not stored", async () => {
  const cache = new DataCache<number>(10, fakeClock().now);
  let down = true;
  const source = counter(() => down);

  await assertRejects(() => cache.cached("k", OPTIONS, source.load));
  assertEquals(cache.size, 0);

  down = false;
  assertEquals(await cache.cached("k", OPTIONS, source.load), 2);
});

Deno.test("a loader that throws synchronously rejects like any failed load", async () => {
  const cache = new DataCache<number>(10, fakeClock().now);

  await assertRejects(() =>
    cache.cached("k", OPTIONS, () => {
      throw new Error("sync");
    })
  );
  assertEquals(cache.size, 0);
});

Deno.test("the least recently used entry is evicted at the bound", async () => {
  const cache = new DataCache<string>(2, fakeClock().now);
  const loads: string[] = [];
  const load = (key: string) => () => {
    loads.push(key);
    return Promise.resolve(key);
  };

  await cache.cached("a", OPTIONS, load("a"));
  await cache.cached("b", OPTIONS, load("b"));
  await cache.cached("a", OPTIONS, load("a"));
  await cache.cached("c", OPTIONS, load("c"));

  assertEquals(cache.size, 2);
  await cache.cached("a", OPTIONS, load("a"));
  await cache.cached("b", OPTIONS, load("b"));
  assertEquals(loads, ["a", "b", "c", "b"]);
});

Deno.test("an entry without expiry is loaded once however much time passes", async () => {
  const clock = fakeClock();
  const cache = new DataCache<number>(10, clock.now);
  const source = counter();

  await cache.cached("k", NEVER_EXPIRES, source.load);
  clock.advance(Number.MAX_SAFE_INTEGER);

  assertEquals(await cache.cached("k", NEVER_EXPIRES, source.load), 1);
  assertEquals(source.calls(), 1);
});

Deno.test("an authoritative failure drops the stale entry so the next caller sees it", async () => {
  const clock = fakeClock();
  const cache = new DataCache<number>(10, clock.now);
  let gone = false;
  const source = counter(() => gone);
  const options = { ...OPTIONS, isAuthoritative: () => gone };

  await cache.cached("k", options, source.load);
  gone = true;
  clock.advance(OPTIONS.ttlMs);

  assertEquals(await cache.cached("k", options, source.load), 1);
  await settled();

  assertEquals(cache.size, 0);
  await assertRejects(() => cache.cached("k", options, source.load));
});

Deno.test("a value that may not be stored reaches its caller but is loaded again next time", async () => {
  const cache = new DataCache<number>(10, fakeClock().now);
  const source = counter();
  const options = { ...OPTIONS, isStorable: (value: number) => value > 1 };

  assertEquals(await cache.cached("k", options, source.load), 1);
  assertEquals(cache.size, 0);

  assertEquals(await cache.cached("k", options, source.load), 2);
  assertEquals(await cache.cached("k", options, source.load), 2);
  assertEquals(source.calls(), 2);
});

Deno.test("a refresh that may not be stored leaves the stale value in place", async () => {
  const clock = fakeClock();
  const cache = new DataCache<number>(10, clock.now);
  const source = counter();
  const options = { ...OPTIONS, isStorable: (value: number) => value !== 2 };

  await cache.cached("k", options, source.load);
  clock.advance(OPTIONS.ttlMs);

  assertEquals(await cache.cached("k", options, source.load), 1);
  await settled();

  assertEquals(await cache.cached("k", options, source.load), 1);
  assertEquals(source.calls(), 2);
});

Deno.test("a forced refresh loads at once and its value serves later readers", async () => {
  const clock = fakeClock();
  const cache = new DataCache<number>(10, clock.now);
  const source = counter();

  assertEquals(await cache.cached("k", OPTIONS, source.load), 1);
  assertEquals(await cache.refreshed("k", OPTIONS, source.load), 2);
  assertEquals(await cache.cached("k", OPTIONS, source.load), 2);
  assertEquals(source.calls(), 2);
});

Deno.test("a forced refresh that fails rejects and leaves the stored value", async () => {
  const clock = fakeClock();
  const cache = new DataCache<number>(10, clock.now);
  let down = false;
  const source = counter(() => down);

  await cache.cached("k", OPTIONS, source.load);
  down = true;

  await assertRejects(() => cache.refreshed("k", OPTIONS, source.load));
  assertEquals(await cache.cached("k", OPTIONS, source.load), 1);
});
