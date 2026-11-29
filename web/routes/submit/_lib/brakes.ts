import type { DmozClient } from "../../../lib/dmoz-client.ts";
import type { User } from "../../../lib/kv-users.ts";
import {
  type AttemptVerdict,
  consumeAttempt,
} from "../../../lib/rate-limit.ts";
import { userIdToSubmitterId } from "../../../lib/utils.ts";

export const PENDING_SUBMISSIONS_MAX = 10;
export const PENDING_RETRY_AFTER_SECONDS = 60 * 60;

const UNBRAKED_ROLE = "admin";

export interface SubmissionRefusal {
  message: string;
  retryAfterSeconds: number;
}

export interface SubmissionGate {
  refusal?: SubmissionRefusal;
  spent?: AttemptVerdict;
}

type SubmissionLister = Pick<DmozClient, "listMySubmissions">;

export async function submissionGate(
  client: SubmissionLister,
  user: User,
  now: number = Date.now(),
): Promise<SubmissionGate> {
  if (user.role === UNBRAKED_ROLE) return {};

  const pending = await client.listMySubmissions(
    userIdToSubmitterId(user.id),
    { status: "pending", limit: PENDING_SUBMISSIONS_MAX },
  );
  if (pending.links.length >= PENDING_SUBMISSIONS_MAX) {
    return {
      refusal: {
        message:
          `You have ${PENDING_SUBMISSIONS_MAX} submissions awaiting review. ` +
          "Wait for an editor to review them before sending more.",
        retryAfterSeconds: PENDING_RETRY_AFTER_SECONDS,
      },
    };
  }

  const verdict = await consumeAttempt("submission", { subject: user.id }, now);
  if (verdict.allowed) return { spent: verdict };

  return {
    refusal: {
      message: "You have reached the limit of 5 submissions an hour and 20 " +
        "a day. Nothing was saved; try again later.",
      retryAfterSeconds: verdict.retryAfterSeconds,
    },
  };
}
