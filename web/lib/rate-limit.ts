import { isPublicIpAddress } from "./cimd.ts";
import { getKv } from "./kv-users.ts";

const MINUTE_MS = 60 * 1000;
const HOUR_MS = 60 * MINUTE_MS;
const DAY_MS = 24 * HOUR_MS;
const SECOND_MS = 1000;
const COMMIT_ATTEMPTS_MAX = 5;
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

async function adjustAttempts(
  action: RateLimitedAction,
  { rule, id }: LimiterKey,
  delta: 1 | -1,
  now: number,
): Promise<boolean> {
  const { scope, attemptsMax, windowMs } = rule;
  const window = Math.floor(now / windowMs);
  const key = ["rate_limit", action, scope, id, windowMs, window];
  const kv = await getKv();

  for (let commit = 0; commit < COMMIT_ATTEMPTS_MAX; commit++) {
    const entry = await kv.get<number>(key);
    const attempts = (entry.value ?? 0) + delta;
    if (attempts > attemptsMax || attempts < 0) return false;

    const result = await kv.atomic().check(entry)
      .set(key, attempts, { expireIn: windowMs }).commit();
    if (result.ok) return true;
  }
  return false;
}

function secondsUntilWindowEnds(windowMs: number, now: number): number {
  const windowEndsAt = (Math.floor(now / windowMs) + 1) * windowMs;

  return Math.ceil((windowEndsAt - now) / SECOND_MS);
}

export async function consumeAttempt(
  action: RateLimitedAction,
  source: AttemptSource,
  now: number = Date.now(),
): Promise<AttemptVerdict> {
  const consumed: LimiterKey[] = [];

  for (const key of limiterKeys(action, source)) {
    if (await adjustAttempts(action, key, 1, now)) {
      consumed.push(key);
      continue;
    }

    for (const taken of consumed) await adjustAttempts(action, taken, -1, now);

    return {
      allowed: false,
      retryAfterSeconds: secondsUntilWindowEnds(key.rule.windowMs, now),
    };
  }

  return ALLOWED;
}

export async function refundAttempt(
  action: RateLimitedAction,
  source: AttemptSource,
  now: number = Date.now(),
): Promise<void> {
  for (const key of limiterKeys(action, source)) {
    await adjustAttempts(action, key, -1, now);
  }
}

export function retryAfterHeader(verdict: AttemptVerdict): HeadersInit {
  return { "Retry-After": String(verdict.retryAfterSeconds) };
}
