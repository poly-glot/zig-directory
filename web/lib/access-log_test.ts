import { App, HttpError } from "fresh";
import { assertEquals, assertRejects } from "jsr:@std/assert@^1";
import type { State } from "../utils.ts";
import { accessLog, withServerTiming } from "./access-log.ts";
import { backendTiming } from "./backend-timing.ts";
import { DmozClient } from "./dmoz-client.ts";
import { Op } from "./dmoz-protocol.gen.ts";
import { responseFrame, startFakeBackend } from "./dmoz-fake-backend.ts";

const REMOTE: Deno.ServeHandlerInfo = {
  remoteAddr: { transport: "tcp", hostname: "10.0.0.5", port: 1 },
  completed: Promise.resolve(),
};

type LogLine = Record<string, unknown>;

async function captured(
  app: App<State>,
  request: Request,
): Promise<{ response: Response; lines: LogLine[] }> {
  const lines: LogLine[] = [];
  const originalLog = console.log;
  console.log = (line: string) => lines.push(JSON.parse(line));
  try {
    const response = await app.handler()(request, REMOTE);
    return { response, lines };
  } finally {
    console.log = originalLog;
  }
}

Deno.test("a request logs one JSON line with its backend calls and gets a Server-Timing header", async () => {
  const backend = startFakeBackend(() => responseFrame(Op.Ping));
  const client = new DmozClient("127.0.0.1", backend.port, 2_000, {
    poolSize: 2,
  });
  const app = new App<State>().use(accessLog).get(
    "/category/arts",
    async () => {
      await Promise.all([client.ping(), client.ping()]);
      await client.ping();
      return new Response("ok", { status: 201 });
    },
  );
  try {
    const { response, lines } = await captured(
      app,
      new Request(`http://dmoz.test/category/arts?q=${"x".repeat(300)}`, {
        headers: {
          "user-agent": "u".repeat(200),
          "x-forwarded-for": "198.51.100.7, 10.0.0.1",
        },
      }),
    );
    const [line] = lines;

    assertEquals(lines.length, 1);
    assertEquals(Object.keys(line), [
      "access",
      "method",
      "path",
      "status",
      "ms",
      "dbMs",
      "dbCalls",
      "dbWaitMs",
      "ua",
      "ip",
      "xff",
    ]);
    assertEquals(line.access, true);
    assertEquals(line.method, "GET");
    assertEquals((line.path as string).length, 200);
    assertEquals((line.path as string).startsWith("/category/arts?q=x"), true);
    assertEquals(line.status, 201);
    assertEquals(line.dbCalls, 3);
    assertEquals(typeof line.dbMs, "number");
    assertEquals(typeof line.dbWaitMs, "number");
    assertEquals(line.ua, "u".repeat(120));
    assertEquals(line.ip, "198.51.100.7");
    assertEquals(line.xff, "198.51.100.7, 10.0.0.1");

    assertEquals(response.status, 201);
    assertEquals(
      /^db;dur=\d+\.\d, total;dur=\d+\.\d$/.test(
        response.headers.get("server-timing") ?? "",
      ),
      true,
    );
  } finally {
    client.close();
    await backend.close();
  }
});

Deno.test("without X-Forwarded-For the logged address is the connection's", async () => {
  const app = new App<State>().use(accessLog).get(
    "/",
    () => new Response("ok"),
  );

  const { lines } = await captured(app, new Request("http://dmoz.test/"));

  assertEquals(lines[0].ip, "10.0.0.5");
  assertEquals(lines[0].xff, null);
  assertEquals(lines[0].dbCalls, 0);
});

Deno.test("a route's own Server-Timing stages are kept and only missing ones are added", () => {
  const routed = new Response("ok", {
    headers: { "Server-Timing": "embed;dur=4.0, total;dur=30.0" },
  });

  const merged = withServerTiming(routed, 12.34, 45.6);

  assertEquals(
    merged.headers.get("server-timing"),
    "embed;dur=4.0, total;dur=30.0, db;dur=12.3",
  );
});

Deno.test("an immutable redirect still gets the timing header", () => {
  const redirect = Response.redirect("http://dmoz.test/admin", 303);

  const timed = withServerTiming(redirect, 1, 2);

  assertEquals(timed.status, 303);
  assertEquals(timed.headers.get("location"), "http://dmoz.test/admin");
  assertEquals(timed.headers.get("server-timing"), "db;dur=1.0, total;dur=2.0");
});

Deno.test("health checks and static assets are not logged or timed", async () => {
  const app = new App<State>().use(accessLog)
    .get("/healthz", () => new Response("ok"))
    .get("/assets/app.js", () => new Response("js"))
    .get("/logo.svg", () => new Response("svg"));

  for (const path of ["/healthz", "/assets/app.js", "/logo.svg"]) {
    const { response, lines } = await captured(
      app,
      new Request(`http://dmoz.test${path}`),
    );

    assertEquals(lines, []);
    assertEquals(response.headers.get("server-timing"), null);
  }
});

Deno.test("only the exact health path is unlogged, so /healthz/backend is logged", async () => {
  const app = new App<State>().use(accessLog)
    .get("/healthz/backend", () => new Response("ok"));

  const { lines } = await captured(
    app,
    new Request("http://dmoz.test/healthz/backend"),
  );

  assertEquals(lines.map((line) => line.path), ["/healthz/backend"]);
});

Deno.test("a throwing route is logged as a 500 and the error is rethrown", async () => {
  const boom = new Error("boom");
  const lines: LogLine[] = [];
  const originalLog = console.log;
  console.log = (line: string) => lines.push(JSON.parse(line));
  try {
    const thrown = await assertRejects(() =>
      backendTiming.run(
        { dbCalls: 0, dbMs: 0, dbWaitMs: 0 },
        async () =>
          await accessLog(
            {
              req: new Request("http://dmoz.test/boom"),
              url: new URL("http://dmoz.test/boom"),
              info: REMOTE,
              next: () => Promise.reject(boom),
            } as unknown as Parameters<typeof accessLog>[0],
          ),
      )
    );

    assertEquals(thrown, boom);
    assertEquals(lines.length, 1);
    assertEquals(lines[0].status, 500);
    assertEquals(lines[0].path, "/boom");
  } finally {
    console.log = originalLog;
  }
});

Deno.test("a thrown HttpError is logged with its own status", async () => {
  const app = new App<State>().use(accessLog).get("/gone", () => {
    throw new HttpError(404);
  });

  const { response, lines } = await captured(
    app,
    new Request("http://dmoz.test/gone"),
  );

  assertEquals(response.status, 404);
  assertEquals(lines.map((line) => line.status), [404]);
});
