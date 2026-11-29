import { AsyncLocalStorage } from "node:async_hooks";

export interface BackendTiming {
  dbCalls: number;
  dbMs: number;
  dbWaitMs: number;
}

export const backendTiming = new AsyncLocalStorage<BackendTiming>();
