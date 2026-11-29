# Web Conventions (`web/`, Fresh 2.x + Preact)

The stack version lives in **`web/deno.json`**: currently `@fresh/core@^2.3.3`, `@fresh/plugin-vite`, and Vite. Co-located CSS Modules (`*.module.css`) are the styling mechanism. There is no `web/static/css/` feature-wrapper scheme. When this file disagrees with `web/deno.json`, `deno.json` wins, so fix this file.

- DO: **Islands hold only interactivity.** Interactive bits go in `web/islands/`; static layout and markup stay in `web/components/` and route files. Keep islands minimal.
- DO: **Island props are JSON-serializable.** Strings, numbers, booleans, plain objects, arrays. No functions, class instances, or `Date`s across the island boundary.
- DO: **Use `class`, not `className`.** Codebase convention; Preact accepts both.
- DO: **Route handlers follow the existing `createDefine`/`PageProps` shape.** Don't hand-roll context plumbing.

## Styling

- NEVER: **Inline `style=`.** No `style="..."` or `style={{…}}` in any `.tsx`. Lift the rule into the co-located `*.module.css` and reference it via `class={styles.x}`. The web-guard hook blocks this. Touching a file with a pre-existing inline style makes it yours to clean up; "it was already there" is not an excuse.
- DO: **Design tokens over hardcoded values.** Use the custom properties in `web/assets/tokens.css` (`--ink`, `--rule`, `--paper`, the spacing scale) instead of literal colors or sizes.
- NEVER: **Raw full-bleed geometry.** Don't write `width: 100vw` with `position:absolute; left:50%; transform:translateX(-50%)` for a viewport-wide rule or strip. Use the `.bleed-rule` primitive in `web/assets/utility.css`: `class="… bleed-rule" data-bleed="bottom|top|both"`. If `.bleed-rule` doesn't cover your case, extend the primitive rather than re-derive the raw block. The web-guard hook warns on this.

## Comments

- DO: **Keep comments that explain server/client rendering boundaries, island hydration caveats, and accessibility rationale.**
- NEVER: **Write JSDoc that restates a typed prop's default**, like `/** @default 10 */` over `pageSize = 10`.

## Verify

Run `cd web && deno task check` (fmt check, lint, type-check). For any user-visible change, `curl` the route and run the Playwright suite. Green specs don't catch CSS or visual-width changes, so confirm the rendered result yourself. See the verify section of the root [CLAUDE.md](../../CLAUDE.md).

## Request guards (`web/main.ts`)

Five root pieces run around every route. Their reasons live here, not in the code.

- DO: **Keep the body cap in `lib/body-limit.ts`.** `REQUEST_BODY_MAX_BYTES` is 64 KiB: the largest legitimate body is a form of a few hundred bytes or a bulk-action list of at most 200 ids. Over it answers 413 before a route calls `formData()` or `json()`. A body with no `Content-Length` is counted, not trusted.
- DO: **Set browser headers only in `lib/security-headers.ts`.** The CSP is applied in production builds only, because the vite dev server injects un-nonced styles. It uses the nonce Fresh renders into its inline scripts and styles, so there is no `unsafe-inline`. It deliberately sets no `form-action`: the OAuth consent form posts to this origin and then redirects to the client's `redirect_uri`, and Chromium enforces `form-action` on that redirect. Headers are rebuilt onto a new `Response` because `Response.redirect()` headers are immutable.
- NEVER: **Add `style=` or an inline `<script>` to a page.** Both are blocked in production by that policy.
- DO: **List calls default to approved links.** The `list*` methods of `DmozClient` send `approved` unless the caller passes `status`, and admin, backfill and dashboard callers opt out with `"any"` or an explicit status. A new public list call is therefore safe by default.
- DO: **Keep `PublicApp` as the app class.** Fresh decodes route params with `decodeURI` before any middleware runs, so `/category/%FF` throws a `URIError` out of `handler()`. `PublicApp` turns that into a 400 with the security headers. Reject a bad id or cursor with a 400 and its reason; never clamp or coerce it (`parseEntityId`, `pageSize` and `afterCursor` return `undefined` for that).

## Backend client (`web/lib/dmoz-client.ts`)

The wire has no request id: dmozdb answers the frames on one connection strictly in order, one at a time, and each of its reactor threads owns the connections it accepted. One connection per pod therefore meant one backend request at a time per pod, and a 300 ms search held every page queued behind it.

- DO: **Send through lanes.** `DmozClient` holds `DMOZDB_POOL_SIZE` lanes (default 4, valid 1 to 16; anything else throws when the client is built). A lane owns one connection, its FIFO of awaited responses, its read buffer and its send chain. A request goes to the lane with the fewest unsettled requests, lowest index on a tie. FIFO matching is per lane only.
- NEVER: **Rely on wire order across two requests.** Two calls started together can land on different lanes and be served in either order. `await` a write before the read that depends on it; every caller did so when lanes were introduced.
- DO: **Reset one lane, not the client.** A timeout, a read or write error, or a server close with requests outstanding closes that lane's connection and rejects only that lane's written requests with "connection lost". Each reset logs one line to stderr: `{"dmozLaneReset":<index>,"reason":"…","rejected":<n>}`. The server closing an idle lane (it does after 30 s) rejects nothing and is not logged.
- DO: **Skip a request that settled before its turn.** A request that timed out while waiting in the send chain is never written, and a frame is written in a loop until every byte is accepted.
- DO: **Fail fast on age, not on count.** A lane is stuck when its oldest unsettled request has been unsettled for longer than `BUSY_AFTER_MS` (4 s). A new request prefers a lane that is not stuck, fewest unsettled first, and is rejected at once only when every lane is stuck. The first version cut off at 32 unsettled requests per lane; under 400 virtual users against a backend answering in a few milliseconds that shed 12.8% of pages (5,103 rejections in 45 s) where the single-connection client had served the same load with none, because a burst of 128 clears in well under a second. How long a request would wait is the signal; how many are waiting is not.
- DO: **Keep the count cap as a memory bound only.** `LANE_IN_FLIGHT_MAX` is 256 per lane. A lane at the cap takes no more, and when no lane can take a request the call is rejected the same way.
- The rejection is a `DmozError` whose status is `BACKEND_BUSY_STATUS` (0x100, outside the one-byte wire range, so it can never collide with a generated `Status`). Test for it with `isBackendBusy(e)`; `/api/v1` answers 503.
- DO: **Close a socket that arrives late.** A connect still pending when its lane is reset or the client is closed has its socket closed as soon as it resolves; the health check builds a short-lived client and would otherwise leak one.
- DO: **Retry a lost read once, on the same lane.** Only an op in `READ_ONLY_OPS` is retried, only after a connect failure or a "connection lost" that arrived before any byte of its response, and only inside the original timeout budget. It covers the race where the server closes an idle connection as a frame is being written. A timeout is never retried. `READ_ONLY_OPS` is an allow-list, so a new op is not retried until someone adds it; never add an op that changes state.
- DO: **Keep the timeout message specific.** It names the operation from `OP_NAME` and the elapsed milliseconds.

### Access log (`web/lib/access-log.ts`)

- DO: **Register `accessLog` first in `main.ts`,** so its time covers every other middleware and it sees the final status.
- It opens an `AsyncLocalStorage` scope (`lib/backend-timing.ts`) per request; `DmozClient.request` adds to it. `dbCalls` counts client calls, `dbMs` sums their durations (parallel calls overlap, so it can exceed `ms`), and `dbWaitMs` sums the time each frame waited in the client before it was fully written.
- One JSON line per request goes to stdout with `access: true`. `ip` is the first `X-Forwarded-For` address, else the socket's; `xff` is the raw header, kept until we know what the ingress sends. That first address is client-supplied and is for reading logs only: `clientAddress` in `lib/rate-limit.ts` stays the one used for limits.
- `/healthz*`, `/_fresh/`, `/assets/` and paths ending in a static file extension are neither logged nor timed.
- `Server-Timing` gains `db` and `total`. A stage name the route already set (search sets its own `total`) is kept, not duplicated, because `scripts/search-probe.ts` reads the route's value.
- A thrown error is logged with status 500 (an `HttpError` with its own status) and rethrown.
