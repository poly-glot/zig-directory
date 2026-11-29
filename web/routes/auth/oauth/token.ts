import { define } from "../../../utils.ts";
import { getUserById } from "../../../lib/kv-users.ts";
import {
  consumeAuthorizationCode,
  issueRefreshToken,
  redeemRefreshToken,
  resolveClient,
  signAccessToken,
  verifyPkce,
} from "../../../lib/oauth.ts";
import {
  clientAddress,
  consumeAttempt,
  refundAttempt,
  retryAfterHeader,
} from "../../../lib/rate-limit.ts";
import { oauthError } from "./_lib/errors.ts";

async function authorizationCodeGrant(form: FormData): Promise<Response> {
  const code = form.get("code")?.toString() ?? "";
  const clientId = form.get("client_id")?.toString() ?? "";
  const redirectUri = form.get("redirect_uri")?.toString() ?? "";
  const codeVerifier = form.get("code_verifier")?.toString() ?? "";

  const record = await consumeAuthorizationCode(code);
  if (!record) return oauthError("invalid_grant", "Unknown or expired code");

  if (record.clientId !== clientId || record.redirectUri !== redirectUri) {
    return oauthError("invalid_grant", "client_id or redirect_uri mismatch");
  }
  if (
    !codeVerifier || !(await verifyPkce(codeVerifier, record.codeChallenge))
  ) {
    return oauthError("invalid_grant", "PKCE verification failed");
  }

  const user = await getUserById(record.userId);
  if (!user) return oauthError("invalid_grant", "Account no longer exists");

  const { accessToken, expiresIn } = await signAccessToken({
    userId: user.id,
    role: user.role,
    clientId: record.clientId,
    resource: record.resource,
    scope: record.scope,
  });
  const refreshToken = await issueRefreshToken({
    userId: user.id,
    clientId: record.clientId,
    scope: record.scope,
    resource: record.resource,
  });

  return Response.json({
    access_token: accessToken,
    token_type: "Bearer",
    expires_in: expiresIn,
    refresh_token: refreshToken,
    scope: record.scope,
  });
}

async function refreshTokenGrant(form: FormData): Promise<Response> {
  const clientId = form.get("client_id")?.toString() ?? "";
  const refreshToken = form.get("refresh_token")?.toString() ?? "";

  const redeemed = await redeemRefreshToken(refreshToken);
  if (!redeemed) {
    return oauthError("invalid_grant", "Unknown or expired refresh token");
  }
  if (redeemed.record.clientId !== clientId) {
    return oauthError("invalid_grant", "client_id mismatch");
  }

  const user = await getUserById(redeemed.record.userId);
  if (!user) return oauthError("invalid_grant", "Account no longer exists");

  const { accessToken, expiresIn } = await signAccessToken({
    userId: user.id,
    role: user.role,
    clientId: redeemed.record.clientId,
    resource: redeemed.record.resource,
    scope: redeemed.record.scope,
  });

  return Response.json({
    access_token: accessToken,
    token_type: "Bearer",
    expires_in: expiresIn,
    refresh_token: redeemed.nextToken,
    scope: redeemed.record.scope,
  });
}

function grant(
  grantType: string | undefined,
  form: FormData,
): Promise<Response> | Response {
  if (grantType === "authorization_code") return authorizationCodeGrant(form);
  if (grantType === "refresh_token") return refreshTokenGrant(form);

  return oauthError("unsupported_grant_type", "Unknown grant_type");
}

export const handler = define.handlers({
  async POST(ctx) {
    const form = await ctx.req.formData();
    const grantType = form.get("grant_type")?.toString();
    const clientId = form.get("client_id")?.toString() ?? "";

    if (!(await resolveClient(clientId))) {
      return oauthError("invalid_client", "Unknown client_id");
    }

    const verdict = await consumeAttempt("token", {
      address: clientAddress(ctx.req, ctx.info),
      subject: clientId,
    });
    if (!verdict.allowed) {
      return oauthError(
        "temporarily_unavailable",
        "Too many requests",
        429,
        retryAfterHeader(verdict),
      );
    }

    const response = await grant(grantType, form);
    if (response.ok) await refundAttempt(verdict);

    return response;
  },
});
