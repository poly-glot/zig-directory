import { assertEquals, assertStringIncludes } from "jsr:@std/assert@^1";
import { Op, SubStatus } from "./dmoz-protocol.gen.ts";
import { responseFrame, startFakeBackend } from "./dmoz-fake-backend.ts";
import { getClient, type MaintenancePhase } from "./dmoz-client.ts";
import {
  applyIntegrityAction,
  CONFIRM_FIELD,
  driftLabel,
  maintenanceLines,
  rebuildPhrase,
  RUN_VERIFIER_PHRASE,
} from "./integrity-actions.ts";

const VERIFIED_AT_SECONDS = 1_800_000_000n;
const HEAD_BYTES = 8 + 1;
const REPAIR_QUEUE_BYTES = 32;
const JOB_BYTES = 19;
const PHASE_BYTE: Record<MaintenancePhase, number> = {
  idle: 0,
  pending: 1,
  running: 2,
};

interface FakeJob {
  phase: MaintenancePhase;
  finishedAt?: bigint;
  status?: number;
  subStatus?: number;
}

function writeJob(view: DataView, offset: number, job: FakeJob): void {
  view.setUint8(offset, PHASE_BYTE[job.phase]);
  view.setBigInt64(offset + 1, VERIFIED_AT_SECONDS, true);
  view.setBigInt64(offset + 9, job.finishedAt ?? 0n, true);
  view.setUint8(offset + 17, job.status ?? 0);
  view.setUint8(offset + 18, job.subStatus ?? 0);
}

function snapshotPayload(verifier: FakeJob, rebuild: FakeJob): Uint8Array {
  const jobsOffset = HEAD_BYTES + REPAIR_QUEUE_BYTES;
  const countsOffset = jobsOffset + 2 * JOB_BYTES;
  const payload = new Uint8Array(countsOffset + 3 * 8);
  const view = new DataView(payload.buffer);
  view.setBigInt64(0, VERIFIED_AT_SECONDS, true);
  writeJob(view, jobsOffset, verifier);
  writeJob(view, jobsOffset + JOB_BYTES, rebuild);
  view.setBigUint64(countsOffset, 7n, true);
  view.setBigUint64(countsOffset + 8, 42n, true);

  return payload;
}

function formWith(fields: Record<string, string>): FormData {
  const form = new FormData();
  for (const [name, value] of Object.entries(fields)) form.set(name, value);

  return form;
}

Deno.test("drift reads clean at zero and as a percentage above it", () => {
  assertEquals(driftLabel(0), "clean");
  assertEquals(driftLabel(196), "1.96%");
  assertEquals(driftLabel(10000), "100.00%");
  assertEquals(driftLabel(4294967295), "over 100%");
});

Deno.test({
  sanitizeResources: false,
  sanitizeOps: false,
  name: "integrity actions need their typed phrase and only ask for a run",
  async fn(t) {
    let verifier: FakeJob = { phase: "pending" };
    let rebuild: FakeJob = { phase: "idle" };
    let payload: (() => Uint8Array) | null = null;
    const backend = startFakeBackend((frame) =>
      responseFrame(
        frame.op,
        frame.op === Op.RebuildIndex
          ? new Uint8Array(24)
          : (payload ?? (() => snapshotPayload(verifier, rebuild)))(),
      )
    );
    Deno.env.set("DMOZDB_HOST", "127.0.0.1");
    Deno.env.set("DMOZDB_PORT", String(backend.port));

    try {
      await t.step(
        "without the phrase nothing reaches the backend",
        async () => {
          const refusals = [
            await applyIntegrityAction(formWith({ action: "run_verifier" })),
            await applyIntegrityAction(
              formWith({ action: "run_verifier", [CONFIRM_FIELD]: "yes" }),
            ),
            await applyIntegrityAction(formWith({
              action: "rebuild_index",
              name: "link_by_category",
              [CONFIRM_FIELD]: rebuildPhrase("another_index"),
            })),
          ];

          for (const refusal of refusals) {
            assertStringIncludes(refusal.error ?? "", "Nothing was run");
          }
          assertEquals(backend.frames.length, 0);
        },
      );

      await t.step("the verifier is requested, not waited for", async () => {
        const outcome = await applyIntegrityAction(formWith({
          action: "run_verifier",
          [CONFIRM_FIELD]: RUN_VERIFIER_PHRASE,
        }));

        assertStringIncludes(outcome.message ?? "", "Verifier run requested");
        assertEquals(backend.frames.map((frame) => frame.op), [
          Op.RunVerifier,
        ]);
      });

      await t.step(
        "a request that joins a run in progress says so",
        async () => {
          verifier = { phase: "running" };
          const outcome = await applyIntegrityAction(formWith({
            action: "run_verifier",
            [CONFIRM_FIELD]: RUN_VERIFIER_PHRASE,
          }));

          assertStringIncludes(outcome.message ?? "", "already running");
        },
      );

      await t.step("a rebuild is requested and read back", async () => {
        rebuild = { phase: "pending" };
        const outcome = await applyIntegrityAction(formWith({
          action: "rebuild_index",
          name: "link_by_category",
          [CONFIRM_FIELD]: rebuildPhrase("link_by_category"),
        }));

        assertStringIncludes(outcome.message ?? "", "Index rebuild requested");
        assertEquals(backend.frames.slice(-2).map((frame) => frame.op), [
          Op.RebuildIndex,
          Op.IndexHealth,
        ]);
      });

      await t.step("the health frame says where each run stands", async () => {
        verifier = {
          phase: "idle",
          finishedAt: VERIFIED_AT_SECONDS,
          status: 4,
          subStatus: SubStatus.WritesDuringPass,
        };
        rebuild = { phase: "idle", finishedAt: VERIFIED_AT_SECONDS };
        const [verifierLine, rebuildLine] = maintenanceLines(
          await getClient().indexHealth(),
        );

        assertStringIncludes(verifierLine, "last run failed");
        assertStringIncludes(verifierLine, "writes during pass");
        assertStringIncludes(rebuildLine, "last run finished");
        assertStringIncludes(
          rebuildLine,
          "7 category entries and 42 link entries",
        );
      });

      await t.step(
        "a backend without the tail shows no run lines",
        async () => {
          payload = () =>
            snapshotPayload(verifier, rebuild).slice(0, HEAD_BYTES);
          const snapshot = await getClient().indexHealth();

          assertEquals(snapshot.maintenance, undefined);
          assertEquals(maintenanceLines(snapshot), []);
        },
      );

      await t.step("an unknown action is refused", async () => {
        assertEquals(await applyIntegrityAction(formWith({ action: "drop" })), {
          error: "Unknown action.",
        });
      });
    } finally {
      getClient().close();
      await backend.close();
    }
  },
});
