import { assert, assertEquals } from "jsr:@std/assert@^1";
import {
  FORM_FILL_MIN_MS,
  FORM_STAMP_AGE_MAX_MS,
  isHumanPaced,
  issueFormStamp,
} from "./form-stamp.ts";

const SECRET = "MCP_JWT_PRIVATE_KEY_PEM";
const RENDERED_AT = 1_800_000_000_000;

Deno.test("without a server secret no stamp is issued and none is required", async () => {
  Deno.env.delete(SECRET);

  assertEquals(await issueFormStamp(RENDERED_AT), null);
  assert(await isHumanPaced("", RENDERED_AT));
});

Deno.test("a stamp is accepted only between the minimum fill time and its maximum age", async () => {
  Deno.env.set(SECRET, "test-signing-secret");
  const stamp = (await issueFormStamp(RENDERED_AT))!;

  assertEquals(
    await isHumanPaced(stamp, RENDERED_AT + FORM_FILL_MIN_MS - 1),
    false,
  );
  assert(await isHumanPaced(stamp, RENDERED_AT + FORM_FILL_MIN_MS));
  assert(await isHumanPaced(stamp, RENDERED_AT + FORM_STAMP_AGE_MAX_MS));
  assertEquals(
    await isHumanPaced(stamp, RENDERED_AT + FORM_STAMP_AGE_MAX_MS + 1),
    false,
  );
});

Deno.test("a missing, forged or re-dated stamp is refused", async () => {
  Deno.env.set(SECRET, "test-signing-secret");
  const stamp = (await issueFormStamp(RENDERED_AT))!;
  const signature = stamp.split(".")[1];
  const later = RENDERED_AT + FORM_FILL_MIN_MS;

  assertEquals(await isHumanPaced("", later), false);
  assertEquals(await isHumanPaced(`${RENDERED_AT}.not base64`, later), false);
  assertEquals(
    await isHumanPaced(`${RENDERED_AT - 5000}.${signature}`, later),
    false,
  );

  Deno.env.set(SECRET, "another-secret");
  assertEquals(await isHumanPaced(stamp, later), false);
});
