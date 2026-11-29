export function oauthError(
  error: string,
  description: string,
  status = 400,
  headers?: HeadersInit,
): Response {
  return Response.json(
    { error, error_description: description },
    { status, headers },
  );
}
