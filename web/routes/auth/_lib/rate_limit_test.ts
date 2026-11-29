import { assertEquals } from "jsr:@std/assert@^1";
import { assert } from "jsr:@std/assert@^1";
import { exportJWK, exportPKCS8, generateKeyPair } from "jose";
import { issueFormStamp } from "../../../lib/form-stamp.ts";
import { issueRefreshToken, registerClient } from "../../../lib/oauth.ts";
import { createUser, getKv, getUserByEmail } from "../../../lib/kv-users.ts";
import {
  type LimitScope,
  RATE_LIMITS,
  type RateLimitedAction,
} from "../../../lib/rate-limit.ts";
import { handler as apiAuth } from "../../api/auth.ts";
import { handler as token } from "../oauth/token.ts";
import { handler as clientRegistration } from "../oauth/register.ts";
import { DECOY_FIELD, type FormAnswer, signUp, STAMP_FIELD } from "./signUp.ts";
import { callHandler, contextFor } from "./test_context.ts";

Deno.env.set("KV_PATH", ":memory:");

const kvTest = { sanitizeResources: false };

const NAT_GATEWAY = "10.244.0.1";
const FORM_FILL_MS = 5000;

function attemptsMax(action: RateLimitedAction, scope: LimitScope): number {
  return RATE_LIMITS[action].find((rule) => rule.scope === scope)!.attemptsMax;
}

function loginRequest(
  password: string,
  email = "limited@example.com",
): Request {
  return new Request("http://directory.example/api/auth", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      action: "login",
      email,
      password,
    }),
  });
}

async function statusOf(
  handler: unknown,
  request: () => Request,
  address = NAT_GATEWAY,
): Promise<number> {
  const response = await callHandler(
    handler,
    "POST",
    contextFor(request(), null, address),
  ) as Response;
  await response.body?.cancel();
  return response.status;
}

Deno.test({
  ...kvTest,
  name:
    "failed sign-ins lock that account only, for every visitor behind the gateway",
  async fn() {
    await createUser("limited@example.com", "limited", "right-password");
    await createUser("bystander@example.com", "bystander", "right-password");
    const failuresMax = attemptsMax("login", "subject");

    for (let attempt = 0; attempt < failuresMax + 2; attempt++) {
      assertEquals(
        await statusOf(apiAuth, () => loginRequest("right-password")),
        200,
      );
    }

    for (let attempt = 0; attempt < failuresMax; attempt++) {
      assertEquals(
        await statusOf(apiAuth, () => loginRequest("wrong-password")),
        401,
      );
    }

    assertEquals(
      await statusOf(apiAuth, () => loginRequest("right-password")),
      429,
    );
    assertEquals(
      await statusOf(
        apiAuth,
        () => loginRequest("right-password", " Limited@Example.com"),
      ),
      429,
    );
    assertEquals(
      await statusOf(
        apiAuth,
        () => loginRequest("right-password", "bystander@example.com"),
      ),
      200,
    );
  },
});

Deno.test({
  ...kvTest,
  name: "a public address is limited on its own as well",
  async fn() {
    const failuresMax = attemptsMax("login", "address");
    const guess = (attempt: number) => () =>
      loginRequest("wrong-password", `guess-${attempt}@example.com`);

    for (let attempt = 0; attempt < failuresMax; attempt++) {
      assertEquals(
        await statusOf(apiAuth, guess(attempt), "9.9.9.20"),
        401,
      );
    }

    assertEquals(await statusOf(apiAuth, guess(99), "9.9.9.20"), 429);
    assertEquals(await statusOf(apiAuth, guess(99), "9.9.9.21"), 401);
  },
});

function tokenRequest(fields: Record<string, string>): () => Request {
  return () =>
    new Request("http://directory.example/auth/oauth/token", {
      method: "POST",
      body: new URLSearchParams(fields),
    });
}

Deno.test({
  ...kvTest,
  name: "failed token requests are limited per client and leave others alone",
  async fn() {
    const busy = await registerClient(["https://busy.example/cb"], "Busy");
    const quiet = await registerClient(["https://quiet.example/cb"], "Quiet");
    const failing = (clientId: string) =>
      tokenRequest({ grant_type: "x", client_id: clientId });

    for (
      let attempt = 0;
      attempt < attemptsMax("token", "subject");
      attempt++
    ) {
      assertEquals(await statusOf(token, failing(busy.clientId)), 400);
    }

    const response = await callHandler(
      token,
      "POST",
      contextFor(failing(busy.clientId)(), null, NAT_GATEWAY),
    ) as Response;
    await response.body?.cancel();

    assertEquals(response.status, 429);
    assert(Number(response.headers.get("retry-after")) > 0);
    assertEquals(await statusOf(token, failing(quiet.clientId)), 400);
  },
});

Deno.test({
  ...kvTest,
  name:
    "an unknown metadata client id is refused at the limit and fetched no further",
  async fn() {
    const unknown = tokenRequest({
      grant_type: "refresh_token",
      client_id: "https://nobody.example/client.json",
    });
    const originalFetch = globalThis.fetch;
    const originalResolveDns = Deno.resolveDns;
    let fetches = 0;
    globalThis.fetch = () => {
      fetches++;

      return Promise.resolve(new Response(null, { status: 404 }));
    };
    const publicHost = () => Promise.resolve(["8.8.8.8"]);
    Deno.resolveDns = publicHost as unknown as typeof Deno.resolveDns;

    try {
      const limit = attemptsMax("token", "subject");
      for (let attempt = 0; attempt < limit; attempt++) {
        assertEquals(await statusOf(token, unknown), 400);
      }
      assertEquals(fetches, limit);

      for (let attempt = 0; attempt < 5; attempt++) {
        assertEquals(await statusOf(token, unknown), 429);
      }
      assertEquals(fetches, limit);
    } finally {
      globalThis.fetch = originalFetch;
      Deno.resolveDns = originalResolveDns;
    }
  },
});

Deno.test({
  ...kvTest,
  name: "successful token grants are never limited",
  async fn() {
    const { privateKey, publicKey } = await generateKeyPair("RS256", {
      modulusLength: 2048,
      extractable: true,
    });
    Deno.env.set(
      "MCP_JWT_PRIVATE_KEY_PEM",
      (await exportPKCS8(privateKey)).trim().replaceAll("\n", "\\n"),
    );
    Deno.env.set(
      "MCP_JWT_PUBLIC_KEY_JWK",
      JSON.stringify(await exportJWK(publicKey)),
    );

    try {
      const user = await createUser("grant@example.com", "granted", "pw-12345");
      const client = await registerClient(["https://ok.example/cb"], "Ok");
      let refreshToken = await issueRefreshToken({
        userId: user.id,
        clientId: client.clientId,
        scope: "mcp",
        resource: "https://directory.example/mcp",
      });

      for (
        let grant = 0;
        grant < attemptsMax("token", "subject") + 5;
        grant++
      ) {
        const response = await callHandler(
          token,
          "POST",
          contextFor(
            tokenRequest({
              grant_type: "refresh_token",
              client_id: client.clientId,
              refresh_token: refreshToken,
            })(),
            null,
            NAT_GATEWAY,
          ),
        ) as Response;

        assertEquals(response.status, 200);
        refreshToken = (await response.json()).refresh_token;
      }
    } finally {
      Deno.env.delete("MCP_JWT_PRIVATE_KEY_PEM");
      Deno.env.delete("MCP_JWT_PUBLIC_KEY_JWK");
    }
  },
});

Deno.test({
  ...kvTest,
  name: "dynamic client registration answers 429 past the site ceiling",
  async fn() {
    const registrationRequest = () =>
      new Request("http://directory.example/auth/oauth/register", {
        method: "POST",
        body: JSON.stringify({ redirect_uris: ["https://c.example/cb"] }),
      });

    for (
      let attempt = 0;
      attempt < attemptsMax("clientRegistration", "site");
      attempt++
    ) {
      assertEquals(
        await statusOf(clientRegistration, registrationRequest),
        201,
      );
    }
    assertEquals(await statusOf(clientRegistration, registrationRequest), 429);
  },
});

const SIGNING_SECRET = "MCP_JWT_PRIVATE_KEY_PEM";
const TOO_QUICK = "That was too quick. Please submit the form again.";
const EXPIRED = "The form expired. Please submit it again.";

async function signUpOutcome(
  fields: Record<string, string>,
): Promise<Response | FormAnswer> {
  const form = new FormData();
  const filled = {
    email: "new@example.com",
    username: "newcomer",
    password: "long-enough",
    confirmPassword: "long-enough",
    ...fields,
  };
  for (const [name, value] of Object.entries(filled)) form.set(name, value);

  const ctx = contextFor(
    new Request("http://directory.example/auth/register", { method: "POST" }),
    null,
    NAT_GATEWAY,
  );

  return await signUp(form, ctx.req, ctx.info);
}

async function signUpWith(
  fields: Record<string, string>,
): Promise<Response | number | undefined> {
  const outcome = await signUpOutcome(fields);

  return outcome instanceof Response ? outcome : outcome.init?.status;
}

async function generalError(
  fields: Record<string, string>,
): Promise<string | undefined> {
  const outcome = await signUpOutcome(fields);

  return outcome instanceof Response ? undefined : outcome.errors.general;
}

Deno.test({
  ...kvTest,
  name: "a filled decoy field gets the form back and creates nothing",
  async fn() {
    const fields = {
      email: "bot@example.com",
      username: "bot",
      [DECOY_FIELD]: "https://spam.example",
    };

    assertEquals(await signUpWith(fields), 400);
    assertEquals(
      await generalError(fields),
      "We could not create the account. Please try again.",
    );
    assertEquals(await getUserByEmail("bot@example.com"), null);
  },
});

Deno.test({
  ...kvTest,
  name: "a form submitted faster than a person fills it is refused",
  async fn() {
    Deno.env.set(SIGNING_SECRET, "test-signing-secret");
    try {
      const fresh = (await issueFormStamp())!;
      const filled = (await issueFormStamp(Date.now() - FORM_FILL_MS))!;

      assertEquals(await signUpWith({ [STAMP_FIELD]: fresh }), 400);
      assertEquals(await signUpWith({}), 400);
      assertEquals(await generalError({ [STAMP_FIELD]: fresh }), TOO_QUICK);
      assertEquals(await generalError({}), EXPIRED);
      assertEquals(await generalError({ [STAMP_FIELD]: "1.forged" }), EXPIRED);
      assertEquals(await getUserByEmail("new@example.com"), null);

      const created = await signUpWith({ [STAMP_FIELD]: filled }) as Response;
      assertEquals(created.status, 303);
      assert(created.headers.get("set-cookie"));
      assert(await getUserByEmail("new@example.com"));
    } finally {
      Deno.env.delete(SIGNING_SECRET);
    }
  },
});

Deno.test({
  ...kvTest,
  name: "a sign-up that creates no account does not spend the ceiling",
  async fn() {
    const kv = await getKv();
    const { windowMs } = RATE_LIMITS.register[0];
    const window = Math.floor(Date.now() / windowMs);
    const site = ["rate_limit", "register", "site", "all", windowMs, window];
    const spent = async () => {
      const [taken, returned] = await kv.getMany<[Deno.KvU64, Deno.KvU64]>([
        [...site, "taken"],
        [...site, "returned"],
      ]);

      return (taken.value?.value ?? 0n) - (returned.value?.value ?? 0n);
    };

    const before = await spent();
    const created = await signUpWith({
      email: "first@example.com",
      username: "firstcomer",
    }) as Response;
    assertEquals(created.status, 303);
    assertEquals(await spent(), before + 1n);

    for (let attempt = 0; attempt < 5; attempt++) {
      await signUpWith({ email: "first@example.com", username: "other" });
    }
    assertEquals(await spent(), before + 1n);
  },
});
