import { isPublicIpAddress } from "./cimd.ts";
import { getKv } from "./kv-users.ts";

const MINUTE_MS = 60 * 1000;
const HOUR_MS = 60 * MINUTE_MS;
const DAY_MS = 24 * HOUR_MS;
const SECOND_MS = 1000;
const WINDOW_MS_PART = 4;
const SUBJECT_LENGTH_MAX = 256;
const SITE_ID = "all";

export type LimitScope = "site" | "subject" | "address";

export interface LimitRule {
  scope: LimitScope;
  attemptsMax: number;
  windowMs: number;
}

export const RATE_LIMITS = {
  login: [
    { scope: "site", attemptsMax: 600, windowMs: 10 * MINUTE_MS },
    { scope: "subject", attemptsMax: 10, windowMs: 10 * MINUTE_MS },
    { scope: "address", attemptsMax: 10, windowMs: 10 * MINUTE_MS },
  ],
  register: [
    { scope: "site", attemptsMax: 300, windowMs: HOUR_MS },
    { scope: "address", attemptsMax: 10, windowMs: HOUR_MS },
  ],
  clientRegistration: [
    { scope: "site", attemptsMax: 300, windowMs: HOUR_MS },
    { scope: "address", attemptsMax: 30, windowMs: HOUR_MS },
  ],
  token: [
    { scope: "site", attemptsMax: 600, windowMs: MINUTE_MS },
    { scope: "subject", attemptsMax: 60, windowMs: MINUTE_MS },
    { scope: "address", attemptsMax: 120, windowMs: MINUTE_MS },
  ],
  authorize: [
    { scope: "site", attemptsMax: 300, windowMs: MINUTE_MS },
    { scope: "subject", attemptsMax: 60, windowMs: MINUTE_MS },
    { scope: "address", attemptsMax: 60, windowMs: MINUTE_MS },
  ],
  submission: [
    { scope: "subject", attemptsMax: 5, windowMs: HOUR_MS },
    { scope: "subject", attemptsMax: 20, windowMs: DAY_MS },
  ],
} as const satisfies Record<string, readonly LimitRule[]>;

export type RateLimitedAction = keyof typeof RATE_LIMITS;

export interface AttemptSource {
  address?: string;
  subject?: string;
}

export interface LimiterKey {
  rule: LimitRule;
  id: string;
}

export interface AttemptVerdict {
  allowed: boolean;
  retryAfterSeconds: number;
}

const ALLOWED: AttemptVerdict = { allowed: true, retryAfterSeconds: 0 };

export function clientAddress(
  req: Request,
  info: Deno.ServeHandlerInfo,
): string {
  const nearestForwardedFor = req.headers.get("x-forwarded-for")?.split(",")
    .at(-1)?.trim();
  if (nearestForwardedFor) return nearestForwardedFor;

  const remote = info.remoteAddr;
  return "hostname" in remote ? remote.hostname : "unknown";
}

export function isInformativeAddress(address: string): boolean {
  return isPublicIpAddress(address);
}

export function accountSubject(email: string): string {
  return email.trim().toLowerCase();
}

function scopeId(scope: LimitScope, source: AttemptSource): string | null {
  if (scope === "site") return SITE_ID;

  if (scope === "subject") {
    return source.subject ? source.subject.slice(0, SUBJECT_LENGTH_MAX) : null;
  }

  const address = source.address ?? "";
  return isInformativeAddress(address) ? address : null;
}

export function limiterKeys(
  action: RateLimitedAction,
  source: AttemptSource,
): LimiterKey[] {
  const keys: LimiterKey[] = [];

  for (const rule of RATE_LIMITS[action]) {
    const id = scopeId(rule.scope, source);
    if (id !== null) keys.push({ rule, id });
  }

  return keys;
}

type Tally = "taken" | "returned";

function counterKey(
  action: RateLimitedAction,
  { rule, id }: LimiterKey,
  now: number,
): Deno.KvKey {
  const window = Math.floor(now / rule.windowMs);

  return ["rate_limit", action, rule.scope, id, rule.windowMs, window];
}

function windowMsOf(counter: Deno.KvKey): number {
  return counter[WINDOW_MS_PART] as number;
}

function tallied(value: Deno.KvU64 | null): bigint {
  return value?.value ?? 0n;
}

async function keepExpiry(
  kv: Deno.Kv,
  entry: Deno.KvEntryMaybe<Deno.KvU64>,
  expireIn: number,
): Promise<void> {
  if (entry.value === null) return;

  await kv.atomic().check(entry).set(entry.key, entry.value, { expireIn })
    .commit();
}

async function tally(
  kv: Deno.Kv,
  counter: Deno.KvKey,
  which: Tally,
): Promise<bigint> {
  const taken = [...counter, "taken"];
  const returned = [...counter, "returned"];
  await kv.atomic().sum(which === "taken" ? taken : returned, 1n).commit();

  const entries = await kv.getMany<[Deno.KvU64, Deno.KvU64]>([taken, returned]);
  await keepExpiry(
    kv,
    entries[which === "taken" ? 0 : 1],
    windowMsOf(counter),
  );

  return tallied(entries[0].value) - tallied(entries[1].value);
}

async function giveBack(
  kv: Deno.Kv,
  counters: readonly Deno.KvKey[],
): Promise<void> {
  for (const counter of counters) await tally(kv, counter, "returned");
}

function secondsUntilWindowEnds(windowMs: number, now: number): number {
  const windowEndsAt = (Math.floor(now / windowMs) + 1) * windowMs;

  return Math.ceil((windowEndsAt - now) / SECOND_MS);
}

async function consumeKeys(
  action: RateLimitedAction,
  source: AttemptSource,
  now: number,
): Promise<AttemptVerdict> {
  const kv = await getKv();
  const consumed: Deno.KvKey[] = [];

  for (const key of limiterKeys(action, source)) {
    const counter = counterKey(action, key, now);
    const attempts = await tally(kv, counter, "taken");
    if (attempts <= BigInt(key.rule.attemptsMax)) {
      consumed.push(counter);
      continue;
    }

    await giveBack(kv, consumed);

    return {
      allowed: false,
      retryAfterSeconds: secondsUntilWindowEnds(key.rule.windowMs, now),
    };
  }

  return ALLOWED;
}

export async function consumeAttempt(
  action: RateLimitedAction,
  source: AttemptSource,
  now: number = Date.now(),
): Promise<AttemptVerdict> {
  try {
    return await consumeKeys(action, source, now);
  } catch (e) {
    console.error(JSON.stringify({ rateLimitFailedOpen: action }), e);

    return ALLOWED;
  }
}

export async function refundAttempt(
  action: RateLimitedAction,
  source: AttemptSource,
  now: number = Date.now(),
): Promise<void> {
  const counters = limiterKeys(action, source).map((key) =>
    counterKey(action, key, now)
  );

  try {
    await giveBack(await getKv(), counters);
  } catch (e) {
    console.error(JSON.stringify({ rateLimitRefundLost: true }), e);
  }
}

export function retryAfterHeader(verdict: AttemptVerdict): HeadersInit {
  return { "Retry-After": String(verdict.retryAfterSeconds) };
}
