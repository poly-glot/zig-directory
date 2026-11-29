import { HttpError } from "fresh";
import { define } from "../utils.ts";
import { type BackendTiming, backendTiming } from "./backend-timing.ts";

const PATH_MAX_CHARS = 200;
const USER_AGENT_MAX_CHARS = 120;
const FORWARDED_FOR_MAX_CHARS = 120;
const UNLOGGED_PATH =
  /^\/(healthz$|_fresh\/|assets\/)|\.(css|js|map|ico|svg|png|jpe?g|webp|avif|woff2?)$/;

interface AccessEntry {
  request: Request;
  info: Deno.ServeHandlerInfo;
  status: number;
  ms: number;
  timing: BackendTiming;
}

function oneDecimal(ms: number): number {
  return Math.round(ms * 10) / 10;
}

function remoteAddress(info: Deno.ServeHandlerInfo): string {
  const remote = info?.remoteAddr;
  return remote && "hostname" in remote ? remote.hostname : "unknown";
}

function logAccess(entry: AccessEntry): void {
  const { request, info, status, ms, timing } = entry;
  const url = new URL(request.url);
  const forwardedFor = request.headers.get("x-forwarded-for");
  const firstForwarded = forwardedFor?.split(",")[0].trim();

  console.log(JSON.stringify({
    access: true,
    method: request.method,
    path: (url.pathname + url.search).slice(0, PATH_MAX_CHARS),
    status,
    ms: Math.round(ms),
    dbMs: Math.round(timing.dbMs),
    dbCalls: timing.dbCalls,
    dbWaitMs: oneDecimal(timing.dbWaitMs),
    ua: (request.headers.get("user-agent") ?? "").slice(
      0,
      USER_AGENT_MAX_CHARS,
    ),
    ip: firstForwarded || remoteAddress(info),
    xff: forwardedFor?.slice(0, FORWARDED_FOR_MAX_CHARS) ?? null,
  }));
}

export function withServerTiming(
  response: Response,
  dbMs: number,
  totalMs: number,
): Response {
  const existing = response.headers.get("server-timing");
  const existingNames = new Set(
    (existing ?? "").split(",").map((metric) => metric.split(";")[0].trim()),
  );
  const added = [["db", dbMs], ["total", totalMs]] as const;
  const metrics = added
    .filter(([name]) => !existingNames.has(name))
    .map(([name, ms]) => `${name};dur=${ms.toFixed(1)}`);

  const headers = new Headers(response.headers);
  headers.set(
    "server-timing",
    [existing, ...metrics].filter(Boolean).join(", "),
  );

  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

export const accessLog = define.middleware((ctx) => {
  if (UNLOGGED_PATH.test(ctx.url.pathname)) return ctx.next();

  const timing: BackendTiming = { dbCalls: 0, dbMs: 0, dbWaitMs: 0 };
  const startedAt = performance.now();
  const entry = (status: number): AccessEntry => ({
    request: ctx.req,
    info: ctx.info,
    status,
    ms: performance.now() - startedAt,
    timing,
  });

  return backendTiming.run(timing, async () => {
    try {
      const response = await ctx.next();
      const logged = entry(response.status);

      logAccess(logged);
      return withServerTiming(response, timing.dbMs, logged.ms);
    } catch (e) {
      logAccess(entry(e instanceof HttpError ? e.status : 500));
      throw e;
    }
  });
});
