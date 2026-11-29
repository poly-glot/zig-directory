import { DmozError, Status } from "./dmoz-client.ts";

export interface PageInit {
  status: number;
  headers?: Record<string, string>;
}

export interface Rendered<Data> {
  data: Data;
  init?: PageInit;
}

export const RETRY_AFTER_SECONDS = 30;

export const NOT_FOUND: PageInit = { status: 404 };

export const UNAVAILABLE: PageInit = {
  status: 503,
  headers: {
    "Cache-Control": "no-store",
    "Retry-After": String(RETRY_AFTER_SECONDS),
  },
};

export function isNotFound(e: unknown): boolean {
  return e instanceof DmozError && e.status === Status.NotFound;
}
