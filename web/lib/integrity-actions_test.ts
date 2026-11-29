import { assertEquals, assertStringIncludes } from "jsr:@std/assert@^1";
import { Op } from "./dmoz-protocol.gen.ts";
import { responseFrame, startFakeBackend } from "./dmoz-fake-backend.ts";
import {
  applyIntegrityAction,
  CONFIRM_FIELD,
  rebuildPhrase,
  RUN_VERIFIER_PHRASE,
} from "./integrity-actions.ts";

const VERIFIED_AT_SECONDS = 1_800_000_000n;

function snapshotPayload(): Uint8Array {
  const payload = new Uint8Array(8 + 1);
  new DataView(payload.buffer).setBigInt64(0, VERIFIED_AT_SECONDS, true);

  return payload;
}

function rebuiltPayload(): Uint8Array {
  const payload = new Uint8Array(8 + 4);
  const view = new DataView(payload.buffer);
  view.setBigUint64(0, 42n, true);
  view.setUint32(8, 900, true);

  return payload;
}

function formWith(fields: Record<string, string>): FormData {
  const form = new FormData();
  for (const [name, value] of Object.entries(fields)) form.set(name, value);

  return form;
}

Deno.env.set("KV_PATH", ":memory:");

Deno.test({
  sanitizeResources: false,
  name:
    "integrity actions need their typed phrase and run on a client of their own",
  async fn(t) {
    let release = () => {};
    let held: Promise<void> | null = null;
    const backend = startFakeBackend(async (frame) => {
      await held;

      return responseFrame(
        frame.op,
        frame.op === Op.RunVerifier ? snapshotPayload() : rebuiltPayload(),
      );
    });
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
          assertEquals(backend.connectionCount(), 0);
        },
      );

      await t.step(
        "the verifier runs on one new connection",
        async () => {
          const outcome = await applyIntegrityAction(formWith({
            action: "run_verifier",
            [CONFIRM_FIELD]: RUN_VERIFIER_PHRASE,
          }));

          assertEquals(outcome, {
            message: "Verifier completed at 2027-01-15T08:00:00.000Z.",
          });
          assertEquals(backend.frames.map((frame) => frame.op), [
            Op.RunVerifier,
          ]);
          assertEquals(backend.connectionCount(), 1);
        },
      );

      await t.step("a rebuild opens its own connection too", async () => {
        const outcome = await applyIntegrityAction(formWith({
          action: "rebuild_index",
          name: "link_by_category",
          [CONFIRM_FIELD]: rebuildPhrase("link_by_category"),
        }));

        assertEquals(outcome, {
          message: "Rebuilt link_by_category: 42 entries inserted in 900 ms.",
        });
        assertEquals(backend.connectionCount(), 2);
      });

      await t.step(
        "a second action is refused while one is running",
        async () => {
          held = new Promise((resolve) => release = resolve);
          const verify = formWith({
            action: "run_verifier",
            [CONFIRM_FIELD]: RUN_VERIFIER_PHRASE,
          });

          const first = applyIntegrityAction(verify);
          await new Promise((resolve) => setTimeout(resolve, 50));
          const second = await applyIntegrityAction(verify);

          assertStringIncludes(second.error ?? "", "is still running");
          assertEquals(backend.connectionCount(), 3);

          release();
          held = null;
          assertStringIncludes(
            (await first).message ?? "",
            "Verifier completed",
          );
          assertStringIncludes(
            (await applyIntegrityAction(verify)).message ?? "",
            "Verifier completed",
          );
        },
      );

      await t.step("an unknown action is refused", async () => {
        assertEquals(await applyIntegrityAction(formWith({ action: "drop" })), {
          error: "Unknown action.",
        });
      });
    } finally {
      await backend.close();
    }
  },
});
