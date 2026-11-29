import { assert, assertEquals } from "jsr:@std/assert@^1";
import { getKv } from "./kv-users.ts";
import {
  accountSubject,
  clientAddress,
  consumeAttempt,
  isInformativeAddress,
  limiterKeys,
  RATE_LIMITS,
  type RateLimitedAction,
  refundAttempt,
} from "./rate-limit.ts";

Deno.env.set("KV_PATH", ":memory:");

const kvTest = { sanitizeResources: false };
const NAT_GATEWAY = "10.244.0.1";
const PUBLIC_ADDRESS = "8.8.4.4";
const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;
const DAY_START = 20_000 * DAY_MS;
const TOKEN_SITE_MAX = RATE_LIMITS.token[0].attemptsMax;

function keysOf(action: RateLimitedAction, address: string): string[] {
  return limiterKeys(action, { address, subject: "s" }).map(({ rule, id }) =>
    `${rule.scope}:${id}:${rule.attemptsMax}/${rule.windowMs / 60_000}m`
  );
}

Deno.test("only a public address is informative", () => {
  const informative = ["9.9.9.9", "8.8.8.8", "2001:4860:4860::8888"];
  const shared = [
    "10.244.0.1",
    "172.16.0.1",
    "172.31.255.254",
    "192.168.1.1",
    "127.0.0.1",
    "169.254.10.10",
    "100.64.0.1",
    "0.0.0.0",
    "::1",
    "fe80::1",
    "fd00::1",
    "::ffff:10.0.0.1",
    "203.0.113.9",
    "unknown",
    "not-an-address:1",
    "",
  ];

  for (const address of informative) {
    assert(isInformativeAddress(address), address);
  }
  for (const address of shared) {
    assertEquals(isInformativeAddress(address), false, address);
  }
});

Deno.test("behind the shared gateway each action is keyed on the site and its subject", () => {
  assertEquals(keysOf("login", NAT_GATEWAY), [
    "site:all:600/10m",
    "subject:s:10/10m",
  ]);
  assertEquals(keysOf("register", NAT_GATEWAY), ["site:all:2000/60m"]);
  assertEquals(keysOf("clientRegistration", NAT_GATEWAY), [
    "site:all:300/60m",
  ]);
  assertEquals(keysOf("token", NAT_GATEWAY), [
    "site:all:3000/1m",
    "subject:s:60/1m",
  ]);
  assertEquals(keysOf("authorize", NAT_GATEWAY), [
    "site:all:1500/1m",
    "subject:s:60/1m",
  ]);
  assertEquals(keysOf("submission", NAT_GATEWAY), [
    "subject:s:5/60m",
    "subject:s:20/1440m",
  ]);
});

Deno.test("a public address adds its own key to every auth action", () => {
  assertEquals(keysOf("login", PUBLIC_ADDRESS), [
    "site:all:600/10m",
    "subject:s:10/10m",
    `address:${PUBLIC_ADDRESS}:10/10m`,
  ]);
  assertEquals(keysOf("register", PUBLIC_ADDRESS), [
    "site:all:2000/60m",
    `address:${PUBLIC_ADDRESS}:10/60m`,
  ]);
  assertEquals(keysOf("clientRegistration", PUBLIC_ADDRESS), [
    "site:all:300/60m",
    `address:${PUBLIC_ADDRESS}:30/60m`,
  ]);
  assertEquals(keysOf("token", PUBLIC_ADDRESS), [
    "site:all:3000/1m",
    "subject:s:60/1m",
    `address:${PUBLIC_ADDRESS}:120/1m`,
  ]);
  assertEquals(keysOf("authorize", PUBLIC_ADDRESS), [
    "site:all:1500/1m",
    "subject:s:60/1m",
    `address:${PUBLIC_ADDRESS}:60/1m`,
  ]);
});

Deno.test("a missing subject drops the subject key and a long one is bounded", () => {
  assertEquals(
    limiterKeys("authorize", { address: NAT_GATEWAY, subject: "" }).length,
    1,
  );

  const [, subject] = limiterKeys("token", { subject: "c".repeat(5000) });
  assertEquals(subject.id.length, 256);
});

Deno.test("an account is keyed on its trimmed, lower-cased email", () => {
  assertEquals(accountSubject("  Ada@Example.COM "), "ada@example.com");
});

Deno.test({
  ...kvTest,
  name: "one locked account leaves another behind the same address usable",
  async fn() {
    const now = DAY_START;
    const victim = { address: NAT_GATEWAY, subject: "victim@example.com" };
    const other = { address: NAT_GATEWAY, subject: "other@example.com" };

    for (let attempt = 0; attempt < 10; attempt++) {
      assert((await consumeAttempt("login", victim, now)).allowed);
    }

    const refused = await consumeAttempt("login", victim, now);
    assertEquals(refused, {
      allowed: false,
      retryAfterSeconds: 600,
      consumed: [],
    });
    assert((await consumeAttempt("login", other, now)).allowed);
  },
});

Deno.test({
  ...kvTest,
  name: "a refused attempt gives back what it took from the earlier keys",
  async fn() {
    const now = DAY_START + DAY_MS;
    const client = { address: NAT_GATEWAY, subject: "one-client" };

    for (let attempt = 0; attempt < 60; attempt++) {
      assert((await consumeAttempt("token", client, now)).allowed);
    }
    for (let attempt = 0; attempt < TOKEN_SITE_MAX; attempt++) {
      assertEquals((await consumeAttempt("token", client, now)).allowed, false);
    }

    const another = { address: NAT_GATEWAY, subject: "another-client" };
    assert((await consumeAttempt("token", another, now)).allowed);
  },
});

Deno.test({
  ...kvTest,
  name: "a refunded attempt can be used again",
  async fn() {
    const now = DAY_START + 2 * DAY_MS;
    const account = { address: NAT_GATEWAY, subject: "refund@example.com" };

    let lastAllowed = await consumeAttempt("login", account, now);
    for (let attempt = 1; attempt < 10; attempt++) {
      lastAllowed = await consumeAttempt("login", account, now);
      assert(lastAllowed.allowed);
    }

    await refundAttempt(lastAllowed);
    assert((await consumeAttempt("login", account, now)).allowed);
    assertEquals((await consumeAttempt("login", account, now)).allowed, false);
  },
});

Deno.test({
  ...kvTest,
  name: "the site ceiling refuses everyone once it is spent",
  async fn() {
    const now = DAY_START + 3 * DAY_MS;
    const [site] = RATE_LIMITS.register;

    for (let attempt = 0; attempt < site.attemptsMax; attempt++) {
      assert(
        (await consumeAttempt("register", { address: NAT_GATEWAY }, now))
          .allowed,
      );
    }

    assertEquals(
      await consumeAttempt("register", { address: NAT_GATEWAY }, now),
      { allowed: false, retryAfterSeconds: 3600, consumed: [] },
    );
  },
});

Deno.test({
  ...kvTest,
  name: "a user gets five submissions an hour and twenty a day",
  async fn() {
    const user = { subject: "user-1" };
    const hourOf = (hour: number) => DAY_START + 4 * DAY_MS + hour * HOUR_MS;

    for (let hour = 0; hour < 4; hour++) {
      for (let attempt = 0; attempt < 5; attempt++) {
        assert(
          (await consumeAttempt("submission", user, hourOf(hour))).allowed,
        );
      }
    }

    assertEquals(await consumeAttempt("submission", user, hourOf(0)), {
      allowed: false,
      retryAfterSeconds: 3600,
      consumed: [],
    });
    assertEquals(await consumeAttempt("submission", user, hourOf(4)), {
      allowed: false,
      retryAfterSeconds: 20 * 3600,
      consumed: [],
    });
    assert(
      (await consumeAttempt("submission", { subject: "user-2" }, hourOf(4)))
        .allowed,
    );
  },
});

function siteCounter(tallyName: string, now: number): Deno.KvKey {
  const { windowMs } = RATE_LIMITS.login[0];

  return [
    "rate_limit",
    "login",
    "site",
    "all",
    windowMs,
    Math.floor(now / windowMs),
    tallyName,
  ];
}

Deno.test({
  ...kvTest,
  name:
    "fifty concurrent sign-ins to different accounts are all counted, none refused",
  async fn() {
    const now = DAY_START + 6 * DAY_MS;
    const kv = await getKv();
    const accounts = Array.from({ length: 50 }, (_, i) => ({
      address: NAT_GATEWAY,
      subject: `user${i}@example.com`,
    }));

    const verdicts = await Promise.all(
      accounts.map((account) => consumeAttempt("login", account, now)),
    );

    assertEquals(verdicts.filter((verdict) => !verdict.allowed), []);
    assertEquals(
      (await kv.get<Deno.KvU64>(siteCounter("taken", now))).value?.value,
      50n,
    );

    await Promise.all(verdicts.map(refundAttempt));

    assertEquals(
      (await kv.get<Deno.KvU64>(siteCounter("returned", now))).value?.value,
      50n,
    );
    for (let attempt = 0; attempt < 600; attempt++) {
      const fresh = { address: NAT_GATEWAY, subject: `later${attempt}@x.com` };
      assert((await consumeAttempt("login", fresh, now)).allowed);
    }
    assertEquals(
      (await consumeAttempt("login", { subject: "one-more@x.com" }, now))
        .allowed,
      false,
    );
  },
});

Deno.test({
  ...kvTest,
  name: "a refund after the window turned goes to the window it was taken in",
  async fn() {
    const { windowMs } = RATE_LIMITS.login[1];
    const windowEnd = DAY_START + 8 * DAY_MS + windowMs - 1;
    const account = { address: NAT_GATEWAY, subject: "boundary@example.com" };

    const beforeTheTurn = await consumeAttempt("login", account, windowEnd);
    const afterTheTurn = windowEnd + 2;
    for (let failure = 0; failure < 10; failure++) {
      assert((await consumeAttempt("login", account, afterTheTurn)).allowed);
    }
    await refundAttempt(beforeTheTurn);

    assertEquals(
      (await consumeAttempt("login", account, afterTheTurn)).allowed,
      false,
    );
  },
});

Deno.test("a store that cannot be reached lets the attempt through", async () => {
  const kv = await getKv();
  const original = kv.atomic.bind(kv);
  const originalError = console.error;
  kv.atomic = () => {
    throw new Error("kv unreachable");
  };
  console.error = () => {};

  try {
    const verdict = await consumeAttempt("login", { subject: "down@x.com" });

    assertEquals(verdict, {
      allowed: true,
      retryAfterSeconds: 0,
      consumed: [],
    });
    await refundAttempt({ ...verdict, consumed: [["rate_limit", "x"]] });
  } finally {
    kv.atomic = original;
    console.error = originalError;
  }
});

Deno.test("the client address is the one the nearest proxy saw", () => {
  const info = {
    remoteAddr: { transport: "tcp", hostname: "10.0.0.5", port: 1 },
  } as Deno.ServeHandlerInfo;
  const request = (headers: Record<string, string>) =>
    new Request("http://directory.example/", { headers });

  assertEquals(clientAddress(request({}), info), "10.0.0.5");
  assertEquals(
    clientAddress(
      request({ "x-forwarded-for": "1.2.3.4, 203.0.113.9" }),
      info,
    ),
    "203.0.113.9",
  );
});
