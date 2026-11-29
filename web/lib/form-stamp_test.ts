import { assertEquals } from "jsr:@std/assert@^1";
import {
  FORM_FILL_MIN_MS,
  FORM_STAMP_AGE_MAX_MS,
  formPace,
  issueFormStamp,
} from "./form-stamp.ts";

const SECRET = "MCP_JWT_PRIVATE_KEY_PEM";
const RENDERED_AT = 1_800_000_000_000;

Deno.test("without a server secret no stamp is issued and none is required", async () => {
  Deno.env.delete(SECRET);

  assertEquals(await issueFormStamp(RENDERED_AT), null);
  assertEquals(await formPace("", RENDERED_AT), "human");
});

Deno.test("a stamp is accepted only between the minimum fill time and its maximum age", async () => {
  Deno.env.set(SECRET, "test-signing-secret");
  const stamp = (await issueFormStamp(RENDERED_AT))!;

  assertEquals(
    await formPace(stamp, RENDERED_AT + FORM_FILL_MIN_MS - 1),
    "quick",
  );
  assertEquals(await formPace(stamp, RENDERED_AT + FORM_FILL_MIN_MS), "human");
  assertEquals(
    await formPace(stamp, RENDERED_AT + FORM_STAMP_AGE_MAX_MS),
    "human",
  );
  assertEquals(
    await formPace(stamp, RENDERED_AT + FORM_STAMP_AGE_MAX_MS + 1),
    "expired",
  );
});

Deno.test("a missing, forged or re-dated stamp reads as an expired form", async () => {
  Deno.env.set(SECRET, "test-signing-secret");
  const stamp = (await issueFormStamp(RENDERED_AT))!;
  const signature = stamp.split(".")[1];
  const later = RENDERED_AT + FORM_FILL_MIN_MS;

  assertEquals(await formPace("", later), "expired");
  assertEquals(await formPace(`${RENDERED_AT}.not base64`, later), "expired");
  assertEquals(
    await formPace(`${RENDERED_AT - 5000}.${signature}`, later),
    "expired",
  );

  Deno.env.set(SECRET, "another-secret");
  assertEquals(await formPace(stamp, later), "expired");
});
