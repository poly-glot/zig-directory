import {
  getClient,
  type IndexHealthSnapshot,
  type MaintenanceJob,
} from "./dmoz-client.ts";
import { STATUS_MSG, SUB_STATUS_MSG } from "./dmoz-protocol.gen.ts";
import { relativeTime } from "./format.ts";

export const CONFIRM_FIELD = "confirm";
export const RUN_VERIFIER_PHRASE = "run verifier";

export const MAINTENANCE_COST =
  "This starts a scan of the whole store on the database's background " +
  "worker: about fifteen minutes on the production store. Public pages " +
  "keep being answered, but the scan reads the store from disk and slows " +
  "them while it runs, and a rebuild that is not refused also holds back " +
  "writes and category pages until it ends. Run it in a quiet period. " +
  "Asking again while one is waiting or running does not start another.";

const FULL_DRIFT_BP = 10000;

export function driftLabel(driftBp: number): string {
  if (driftBp === 0) return "clean";
  if (driftBp > FULL_DRIFT_BP) return "over 100%";

  return (driftBp / 100).toFixed(2) + "%";
}

const FOLLOW_HINT = "Reload this page to follow it.";

export interface ActionOutcome {
  message?: string;
  error?: string;
}

export function rebuildPhrase(name: string): string {
  return `rebuild ${name}`;
}

function requestedMessage(label: string, job?: MaintenanceJob): string {
  if (job?.phase === "running") {
    return `${label} is already running; no second run was started. ${FOLLOW_HINT}`;
  }

  return `${label} requested; the database runs it in the background. ${FOLLOW_HINT}`;
}

function failureReason(job: MaintenanceJob): string {
  const reason = job.subStatus === 0
    ? STATUS_MSG[job.status]
    : SUB_STATUS_MSG[job.subStatus];

  return reason ?? `status ${job.status}`;
}

function jobLine(label: string, job: MaintenanceJob, detail = ""): string {
  if (job.phase === "running") {
    return `${label}: running, started ${relativeTime(job.startedAt)}.`;
  }
  if (job.phase === "pending") return `${label}: waiting to start.`;
  if (job.finishedAt === 0) {
    return `${label}: not run since the database started.`;
  }

  const finished = relativeTime(job.finishedAt);
  if (job.status !== 0) {
    return `${label}: last run failed ${finished} (${failureReason(job)}).`;
  }

  return `${label}: last run finished ${finished}${detail}.`;
}

export function maintenanceLines(
  snapshot: IndexHealthSnapshot | null,
): string[] {
  const maintenance = snapshot?.maintenance;
  if (!maintenance) return [];

  const rebuilt = `: ${maintenance.categoriesRebuilt} category entries and ` +
    `${maintenance.linksRebuilt} link entries rebuilt`;

  return [
    jobLine("Verifier", maintenance.verifier),
    jobLine("Index rebuild", maintenance.rebuild, rebuilt),
  ];
}

async function runVerifier(): Promise<ActionOutcome> {
  const snapshot = await getClient().runVerifier();

  return {
    message: requestedMessage("Verifier run", snapshot.maintenance?.verifier),
  };
}

async function rebuildIndex(name: string): Promise<ActionOutcome> {
  const client = getClient();
  await client.rebuildIndex(name);
  const snapshot = await client.indexHealth();

  return {
    message: requestedMessage("Index rebuild", snapshot.maintenance?.rebuild),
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
