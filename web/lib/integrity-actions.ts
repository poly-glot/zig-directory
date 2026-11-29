import { DmozClient } from "./dmoz-client.ts";

export const MAINTENANCE_TIMEOUT_MS = 30 * 60_000;
export const CONFIRM_FIELD = "confirm";
export const RUN_VERIFIER_PHRASE = "run verifier";

const MAINTENANCE_POOL_SIZE = 1;

export const MAINTENANCE_COST =
  "This runs on one of the database's request threads and holds it until " +
  "it finishes: about fifteen minutes on the production store. Public " +
  "pages served by that thread wait or fail for that long. Run it only " +
  "in a quiet period, and one at a time.";

export interface ActionOutcome {
  message?: string;
  error?: string;
}

export function rebuildPhrase(name: string): string {
  return `rebuild ${name}`;
}

async function withMaintenanceClient<T>(
  work: (client: DmozClient) => Promise<T>,
): Promise<T> {
  const client = new DmozClient(undefined, undefined, MAINTENANCE_TIMEOUT_MS, {
    poolSize: MAINTENANCE_POOL_SIZE,
  });

  try {
    return await work(client);
  } finally {
    client.close();
  }
}

async function runVerifier(): Promise<ActionOutcome> {
  const snapshot = await withMaintenanceClient((client) =>
    client.runVerifier()
  );
  const finishedAt = new Date(snapshot.lastRunAt * 1000).toISOString();

  return { message: `Verifier completed at ${finishedAt}.` };
}

async function rebuildIndex(name: string): Promise<ActionOutcome> {
  const result = await withMaintenanceClient((client) =>
    client.rebuildIndex(name)
  );

  return {
    message:
      `Rebuilt ${name}: ${result.entriesInserted} entries inserted in ${result.elapsedMs} ms.`,
  };
}

function unconfirmed(phrase: string): ActionOutcome {
  return { error: `Type "${phrase}" to confirm. Nothing was run.` };
}

export async function applyIntegrityAction(
  form: FormData,
): Promise<ActionOutcome> {
  const action = form.get("action");
  const typed = String(form.get(CONFIRM_FIELD) ?? "");
  const name = String(form.get("name") ?? "");

  try {
    if (action === "run_verifier") {
      if (typed !== RUN_VERIFIER_PHRASE) {
        return unconfirmed(RUN_VERIFIER_PHRASE);
      }

      return await runVerifier();
    }

    if (action === "rebuild_index") {
      if (typed !== rebuildPhrase(name)) {
        return unconfirmed(rebuildPhrase(name));
      }

      return await rebuildIndex(name);
    }

    return { error: "Unknown action." };
  } catch (e) {
    return { error: String(e) };
  }
}
