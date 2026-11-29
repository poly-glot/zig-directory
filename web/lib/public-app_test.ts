import { assert, assertEquals } from "jsr:@std/assert@^1";
import type { State } from "../utils.ts";
import { PublicApp } from "./public-app.ts";
import { withSecurityHeaders } from "./security-headers.ts";

Deno.test("malformed percent-encoding in a dynamic path is a 400, not a 500", async () => {
  const app = new PublicApp<State>()
    .get("/category/:path*", (ctx) => new Response(ctx.params.path));

  const bad = await app.handler()(
    new Request("http://dmoz.test/category/%FF"),
  );
  assertEquals(bad.status, 400);
  assertEquals(bad.headers.get("x-content-type-options"), "nosniff");
  await bad.body?.cancel();

  const good = await app.handler()(
    new Request("http://dmoz.test/category/arts/caf%C3%A9"),
  );
  assertEquals(await good.text(), "arts/café");
});

const SILENT = () => {};

async function headersOf(
  app: PublicApp<State>,
  path: string,
): Promise<{ status: number; headers: Headers }> {
  const originalError = console.error;
  console.error = SILENT;
  try {
    const response = await app.handler()(
      new Request(`http://dmoz.test${path}`),
    );
    await response.body?.cancel();

    return response;
  } finally {
    console.error = originalError;
  }
}

function assertSecured(headers: Headers): void {
  assertEquals(headers.get("x-content-type-options"), "nosniff");
  assertEquals(headers.get("x-frame-options"), "DENY");
  assertEquals(
    headers.get("strict-transport-security"),
    "max-age=31536000; includeSubDomains",
  );
  assertEquals(
    headers.get("referrer-policy"),
    "strict-origin-when-cross-origin",
  );
}

Deno.test("a 404 carries the security headers, with or without a not-found page", async () => {
  const bare = await headersOf(new PublicApp<State>(), "/nothing-here");
  assertEquals(bare.status, 404);
  assertSecured(bare.headers);

  const app = new PublicApp<State>().notFound(() =>
    new Response("no such page", { status: 404 })
  );
  const custom = await headersOf(app, "/nothing-here");
  assertEquals(custom.status, 404);
  assertSecured(custom.headers);
});

Deno.test("a 500 carries the security headers, with or without an error page", async () => {
  const crash = () => {
    throw new Error("boom");
  };

  const bare = await headersOf(
    new PublicApp<State>().get("/boom", crash),
    "/boom",
  );
  assertEquals(bare.status, 500);
  assertSecured(bare.headers);

  const app = new PublicApp<State>()
    .onError("*", () => new Response("failed", { status: 500 }))
    .get("/boom", crash);
  const custom = await headersOf(app, "/boom");
  assertEquals(custom.status, 500);
  assertSecured(custom.headers);
});

Deno.test("a page secured by the middleware keeps the policy that names its nonce", () => {
  const page = new Response("<html></html>");
  Object.assign(page, { [Symbol.for("__freshNonce")]: "abc" });

  const secured = withSecurityHeaders(page, true);
  const rebuiltByOuterMiddleware = new Response(secured.body, {
    headers: secured.headers,
  });
  const final = withSecurityHeaders(rebuiltByOuterMiddleware, true);

  assertEquals(final, rebuiltByOuterMiddleware);
  assert(final.headers.get("content-security-policy")?.includes("'nonce-abc'"));
});
