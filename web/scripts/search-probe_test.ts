import { assertEquals, assertStringIncludes } from "jsr:@std/assert@^1";

const PROBE = new URL("./search-probe.ts", import.meta.url).pathname;

interface Run {
  code: number;
  stdout: string;
  stderr: string;
  requests: string[];
}

async function runProbeAgainst(
  respond: (path: string) => Response,
): Promise<Run> {
  const requests: string[] = [];
  const server = Deno.serve(
    { hostname: "127.0.0.1", onListen() {}, port: 0 },
    (request) => {
      const url = new URL(request.url);
      requests.push(url.pathname + url.search);
      return respond(url.pathname);
    },
  );

  try {
    const output = await new Deno.Command(Deno.execPath(), {
      args: ["run", "--allow-net", "--allow-env", "--no-config", PROBE],
      env: { BASE: `http://127.0.0.1:${server.addr.port}`, PROBE_ROUNDS: "1" },
    }).output();

    return {
      code: output.code,
      stdout: new TextDecoder().decode(output.stdout),
      stderr: new TextDecoder().decode(output.stderr),
      requests,
    };
  } finally {
    await server.shutdown();
  }
}

Deno.test("the probe passes when every route answers 2xx, after one discarded warm-up per path", async () => {
  const run = await runProbeAgainst(() => new Response("ok"));

  assertEquals(run.code, 0, run.stderr);
  assertEquals(run.requests.length, 5 + 14 + 1);
  assertEquals(run.requests.filter((path) => path === "/").length, 2);
  assertEquals(
    run.requests.filter((path) => path === "/category/arts").length,
    2,
  );
  assertEquals(run.requests.at(-1), "/healthz/backend");
  assertStringIncludes(run.stdout, '"path":"home_page","samples":1');
  assertStringIncludes(run.stdout, '"check":"/healthz/backend","status":200');
});

Deno.test("the probe fails when the backend health check is not 2xx", async () => {
  const run = await runProbeAgainst((path) =>
    new Response("x", { status: path === "/healthz/backend" ? 503 : 200 })
  );

  assertEquals(run.code, 1);
  assertStringIncludes(run.stderr, '"failed":"/healthz/backend","status":503');
});

Deno.test("the probe fails when a page answers 500", async () => {
  const run = await runProbeAgainst((path) =>
    new Response("x", { status: path === "/category/arts" ? 500 : 200 })
  );

  assertEquals(run.code, 1);
  assertStringIncludes(run.stderr, '"failed":"/category/arts","status":500');
});
