import {
  decodeBase64Url,
  encodeBase64Url,
} from "jsr:@std/encoding@^1/base64url";

const KEY_PURPOSE = "form-stamp";
const HMAC_SHA256 = { name: "HMAC", hash: "SHA-256", length: 256 };

export const FORM_FILL_MIN_MS = 2000;
export const FORM_STAMP_AGE_MAX_MS = 24 * 60 * 60 * 1000;

const utf8 = new TextEncoder();

async function stampKey(): Promise<CryptoKey | null> {
  const secret = Deno.env.get("MCP_JWT_PRIVATE_KEY_PEM");
  if (!secret) return null;

  const material = await crypto.subtle.importKey(
    "raw",
    utf8.encode(secret),
    "HKDF",
    false,
    ["deriveKey"],
  );

  return await crypto.subtle.deriveKey(
    {
      name: "HKDF",
      hash: "SHA-256",
      salt: new Uint8Array(),
      info: utf8.encode(KEY_PURPOSE),
    },
    material,
    HMAC_SHA256,
    false,
    ["sign", "verify"],
  );
}

export async function issueFormStamp(
  now: number = Date.now(),
): Promise<string | null> {
  const key = await stampKey();
  if (!key) return null;

  const signature = await crypto.subtle.sign(
    "HMAC",
    key,
    utf8.encode(String(now)),
  );

  return `${now}.${encodeBase64Url(signature)}`;
}

async function isSigned(
  key: CryptoKey,
  renderedAt: string,
  signature: string,
): Promise<boolean> {
  try {
    return await crypto.subtle.verify(
      "HMAC",
      key,
      decodeBase64Url(signature),
      utf8.encode(renderedAt),
    );
  } catch {
    return false;
  }
}

export type FormPace = "human" | "quick" | "expired";

export async function formPace(
  stamp: string,
  now: number = Date.now(),
): Promise<FormPace> {
  const key = await stampKey();
  if (!key) return "human";

  const [renderedAt = "", signature = ""] = stamp.split(".");
  if (!(await isSigned(key, renderedAt, signature))) return "expired";

  const age = now - Number(renderedAt);
  if (age > FORM_STAMP_AGE_MAX_MS) return "expired";

  return age < FORM_FILL_MIN_MS ? "quick" : "human";
}
