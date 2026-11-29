import { getClient } from "./dmoz-client.ts";

export const BACKEND_HEALTH_BUDGET_MS = 2_000;
export const BACKEND_HEALTH_SHARE_MS = 2_000;

interface SharedAnswer {
  answer: Promise<boolean>;
  startedAt: number;
}

async function answersWithin(
  read: () => Promise<unknown>,
  budgetMs: number,
): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const budget = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(new Error("over budget")), budgetMs);
  });

  try {
    await Promise.race([read(), budget]);
    return true;
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
  }
}

export function sharedBackendHealth(
  read: () => Promise<unknown>,
  budgetMs: number = BACKEND_HEALTH_BUDGET_MS,
  shareMs: number = BACKEND_HEALTH_SHARE_MS,
): () => Promise<boolean> {
  let shared: SharedAnswer | undefined;

  return () => {
    const now = Date.now();
    if (shared && now - shared.startedAt < shareMs) return shared.answer;

    shared = { answer: answersWithin(read, budgetMs), startedAt: now };
    return shared.answer;
  };
}

export const backendAnswers = sharedBackendHealth(() =>
  getClient().listRootCategories(0, 1)
);
