import { DmozClient } from "./dmoz-client.ts";

export const BACKEND_HEALTH_BUDGET_MS = 2_000;

export async function backendAnswers(
  host?: string,
  port?: number,
  budgetMs: number = BACKEND_HEALTH_BUDGET_MS,
): Promise<boolean> {
  const client = new DmozClient(host, port, budgetMs);

  try {
    await client.listRootCategories(0, 1);
    return true;
  } catch {
    return false;
  } finally {
    client.close();
  }
}
