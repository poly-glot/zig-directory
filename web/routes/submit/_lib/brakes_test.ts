import { assertEquals } from "jsr:@std/assert@^1";
import type { Link, LinkPage } from "../../../lib/dmoz-client.ts";
import type { User, UserRole } from "../../../lib/kv-users.ts";
import {
  PENDING_RETRY_AFTER_SECONDS,
  PENDING_SUBMISSIONS_MAX,
  submissionGate,
} from "./brakes.ts";
import { refundAttempt } from "../../../lib/rate-limit.ts";

async function submissionRefusal(
  ...args: Parameters<typeof submissionGate>
) {
  return (await submissionGate(...args)).refusal ?? null;
}

Deno.env.set("KV_PATH", ":memory:");

const kvTest = { sanitizeResources: false };
const HOUR_MS = 60 * 60 * 1000;
const HOUR_START = 500_000 * HOUR_MS;

function userWith(id: string, role: UserRole = "user"): User {
  return { id, role } as User;
}

function listerWith(pendingCount: number) {
  const calls: unknown[] = [];

  return {
    calls,
    listMySubmissions(_submitterId: number, options: unknown) {
      calls.push(options);

      return Promise.resolve<LinkPage>({
        links: Array.from({ length: pendingCount }, () => ({} as Link)),
        nextAfterId: 0,
      });
    },
  };
}

Deno.test({
  ...kvTest,
  name: "the sixth submission in an hour is refused until the hour ends",
  async fn() {
    const user = userWith("hourly-user");
    const lister = listerWith(0);

    for (let attempt = 0; attempt < 5; attempt++) {
      assertEquals(await submissionRefusal(lister, user, HOUR_START), null);
    }

    const refusal = await submissionRefusal(lister, user, HOUR_START);
    assertEquals(refusal?.retryAfterSeconds, 3600);
    assertEquals(
      await submissionRefusal(lister, userWith("someone-else"), HOUR_START),
      null,
    );
    assertEquals(
      await submissionRefusal(lister, user, HOUR_START + HOUR_MS),
      null,
    );
  },
});

Deno.test({
  ...kvTest,
  name: "ten pending submissions refuse an eleventh without spending the limit",
  async fn() {
    const user = userWith("queued-user");
    const full = listerWith(PENDING_SUBMISSIONS_MAX);
    const now = HOUR_START + 48 * HOUR_MS;

    for (let attempt = 0; attempt < 6; attempt++) {
      const refusal = await submissionRefusal(full, user, now);
      assertEquals(refusal?.retryAfterSeconds, PENDING_RETRY_AFTER_SECONDS);
    }

    assertEquals(full.calls[0], {
      status: "pending",
      limit: PENDING_SUBMISSIONS_MAX,
    });
    assertEquals(
      await submissionRefusal(
        listerWith(PENDING_SUBMISSIONS_MAX - 1),
        user,
        now,
      ),
      null,
    );
  },
});

Deno.test({
  ...kvTest,
  name: "a submission that failed to save does not count",
  async fn() {
    const user = userWith("unlucky-user");
    const lister = listerWith(0);

    for (let attempt = 0; attempt < 8; attempt++) {
      const gate = await submissionGate(lister, user);
      assertEquals(gate.refusal, undefined);
      await refundAttempt(gate.spent!);
    }
  },
});

Deno.test("an admin, who can create links directly, is not braked", async () => {
  const admin = userWith("admin-user", "admin");
  const lister = listerWith(PENDING_SUBMISSIONS_MAX);

  for (let attempt = 0; attempt < 8; attempt++) {
    assertEquals(await submissionRefusal(lister, admin), null);
  }
  assertEquals(lister.calls.length, 0);
});
