import { createUser, updateUser } from "../../../lib/kv-users.ts";
import { formPace } from "../../../lib/form-stamp.ts";
import {
  clientAddress,
  consumeAttempt,
  refundAttempt,
  retryAfterHeader,
} from "../../../lib/rate-limit.ts";
import { createSession } from "../../../lib/session.ts";

export interface Values {
  email?: string;
  username?: string;
  displayName?: string;
}

export interface FormAnswer {
  errors: Record<string, string>;
  values: Values;
  init?: ResponseInit;
}

export type SignUpOutcome = Response | FormAnswer;

export const DECOY_FIELD = "referral";
export const STAMP_FIELD = "rendered";

const NOT_CREATED = "We could not create the account. Please try again.";
const PACE_MESSAGE = {
  quick: "That was too quick. Please submit the form again.",
  expired: "The form expired. Please submit it again.",
};

function signedUp(sessionCookie: string): Response {
  return new Response(null, {
    status: 303,
    headers: { Location: "/", "Set-Cookie": sessionCookie },
  });
}

function refused(message: string, values: Values): FormAnswer {
  return { errors: { general: message }, values, init: { status: 400 } };
}

function validate(
  form: FormData,
): { errors: Record<string, string>; values: Values } {
  const email = form.get("email")?.toString()?.trim() ?? "";
  const username = form.get("username")?.toString()?.trim() ?? "";
  const displayName = form.get("displayName")?.toString()?.trim() ?? "";
  const password = form.get("password")?.toString() ?? "";
  const confirmPassword = form.get("confirmPassword")?.toString() ?? "";

  const values: Values = { email, username, displayName };
  const errors: Record<string, string> = {};

  if (!email) errors.email = "Email is required";
  else if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    errors.email = "Please enter a valid email address";
  }

  if (!username) errors.username = "Username is required";
  else if (username.length < 3) {
    errors.username = "Username must be at least 3 characters";
  } else if (!/^[a-zA-Z0-9_-]+$/.test(username)) {
    errors.username =
      "Username may only contain letters, numbers, hyphens, and underscores";
  }

  if (!password) errors.password = "Password is required";
  else if (password.length < 8) {
    errors.password = "Password must be at least 8 characters";
  }

  if (password !== confirmPassword) {
    errors.confirmPassword = "Passwords do not match";
  }

  return { errors, values };
}

function creationErrors(e: unknown): Record<string, string> {
  const message = (e as Error).message;
  if (message.includes("email")) return { email: message };
  if (message.includes("username")) return { username: message };

  return { general: message };
}

export async function signUp(
  form: FormData,
  req: Request,
  info: Deno.ServeHandlerInfo,
): Promise<SignUpOutcome> {
  const { errors, values } = validate(form);
  if (form.get(DECOY_FIELD)?.toString()) return refused(NOT_CREATED, values);
  if (Object.keys(errors).length > 0) return { errors, values };

  const pace = await formPace(form.get(STAMP_FIELD)?.toString() ?? "");
  if (pace !== "human") return refused(PACE_MESSAGE[pace], values);

  const verdict = await consumeAttempt("register", {
    address: clientAddress(req, info),
  });
  if (!verdict.allowed) {
    return {
      errors: { general: "Too many accounts created. Try again later." },
      values,
      init: { status: 429, headers: retryAfterHeader(verdict) },
    };
  }

  const { email, username, displayName } = values;
  const password = form.get("password")!.toString();

  const user = await createUser(email!, username!, password).catch(
    async (e) => {
      await refundAttempt(verdict);

      return { errors: creationErrors(e), values };
    },
  );
  if ("errors" in user) return user;

  if (displayName) await updateUser(user.id, { displayName });

  const { cookie } = await createSession(user.id, req);
  return signedUp(cookie);
}
