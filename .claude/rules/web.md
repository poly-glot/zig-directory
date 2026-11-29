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
- DO: **Apply them twice, once each.** Fresh renders `_404` and `_error` outside the middleware chain, so those pages left with no CSP and no other security header. `PublicApp.handler()` is the one place every response passes through, and it calls `withSecurityHeaders` on all of them. The `securityHeaders` middleware stays, registered directly after `accessLog`, because the nonce is a symbol property on Fresh's `Response` object and `accessLog` rebuilds the response to add `Server-Timing`: by the time a normal page reaches `handler()` the nonce is gone. `withSecurityHeaders` therefore returns a response that already has `Strict-Transport-Security` untouched. An error page reaches `handler()` with its nonce intact and gets a policy that names it.
- NEVER: **Rebuild a response between the route and `securityHeaders`,** or set `Strict-Transport-Security` in a route: the first loses the nonce, the second makes the response look already secured.
- NEVER: **Add `style=` or an inline `<script>` to a page.** Both are blocked in production by that policy.
- DO: **List calls default to approved links.** The `list*` methods of `DmozClient` send `approved` unless the caller passes `status`, and admin, backfill and dashboard callers opt out with `"any"` or an explicit status. A new public list call is therefore safe by default.
- DO: **Keep `PublicApp` as the app class.** Fresh decodes route params with `decodeURI` before any middleware runs, so `/category/%FF` throws a `URIError` out of `handler()`. `PublicApp` turns that into a 400 with the security headers. Reject a bad id or cursor with a 400 and its reason; never clamp or coerce it (`parseEntityId`, `pageSize` and `afterCursor` return `undefined` for that).

## Server entry (`web/server-entry.ts`)

`@fresh/plugin-vite` generates `_fresh/compiled-entry.js`, which calls `Deno.serve` and keeps no handle to the server, so the process died the moment SIGTERM arrived and every request in flight was cut. The image is compiled from `server-entry.ts` instead.

- It serves the same `_fresh/server.js` on the same `PORT` and `HOSTNAME`, and on SIGTERM calls `server.shutdown()`: the listener closes, requests in flight finish, and the process exits 0. If one is still running after `DRAIN_DEADLINE_MS` (25 s) it exits 1. It logs `{"shutdown":"draining"}`, then `"drained"` or `"deadline"`.
- The numbers belong together: 10 s preStop sleep, 25 s drain, 40 s `terminationGracePeriodSeconds` in `deployment/base/web.yaml`. Change one and check the sum.
- The build is imported with `await import("./_fresh/server.js")`, not a static import, so `deno task check` passes on a checkout that has no build. The specifier is a literal, so `deno compile` and `deno install --entrypoint` still follow it.
- NEVER: **Compile `_fresh/compiled-entry.js` again.** `deno task start` (`deno serve`) is for local use only and does not drain.

## Backend client (`web/lib/dmoz-client.ts`)

The wire has no request id: dmozdb answers the frames on one connection strictly in order, one at a time, and each of its reactor threads owns the connections it accepted. One connection per pod therefore meant one backend request at a time per pod, and a 300 ms search held every page queued behind it.

- DO: **Send through lanes.** `DmozClient` holds `DMOZDB_POOL_SIZE` lanes (default 4, valid 1 to 16; anything else throws when the client is built). A lane owns one connection, its FIFO of awaited responses, its read buffer and its send chain. A request goes to the lane with the fewest unsettled requests, lowest index on a tie. FIFO matching is per lane only.
- NEVER: **Rely on wire order across two requests.** Two calls started together can land on different lanes and be served in either order. `await` a write before the read that depends on it; every caller did so when lanes were introduced.
- DO: **Reset one lane, not the client.** A timeout, a read or write error, or a server close with requests outstanding closes that lane's connection and rejects only that lane's written requests with "connection lost". Each reset logs one line to stderr: `{"dmozLaneReset":<index>,"reason":"…","rejected":<n>}`. The server closing an idle lane (it does after 30 s) rejects nothing and is not logged.
- DO: **Skip a request that settled before its turn.** A request that timed out while waiting in the send chain is never written, and a frame is written in a loop until every byte is accepted.
- DO: **Fail fast on age, not on count.** A lane is stuck when its oldest unsettled request has been unsettled for longer than `BUSY_AFTER_MS` (4 s). A new request prefers a lane that is not stuck, fewest unsettled first, and is rejected at once only when every lane is stuck. The first version cut off at 32 unsettled requests per lane; under 400 virtual users against a backend answering in a few milliseconds that shed 12.8% of pages (5,103 rejections in 45 s) where the single-connection client had served the same load with none, because a burst of 128 clears in well under a second. How long a request would wait is the signal; how many are waiting is not.
- DO: **Keep the count cap as a memory bound only.** `LANE_IN_FLIGHT_MAX` is 256 per lane. A lane at the cap takes no more, and when no lane can take a request the call is rejected the same way.
- The rejection is a `DmozError` whose status is `BACKEND_BUSY_STATUS` (0x100, outside the one-byte wire range, so it can never collide with a generated `Status`). Test for it with `isBackendBusy(e)`; `/api/v1` answers 503.
- DO: **Retry a lost read once.** Only an op in `READ_ONLY_OPS` is retried, only after a connect failure or a "connection lost" that arrived before any byte of its response, and only inside the original timeout budget. `READ_ONLY_OPS` is an allow-list, so a new op is not retried until someone adds it; never add an op that changes state. Where the retry goes depends on why the lane was lost:
  - a plain disconnect (server close, read or write error, connect error) retries on the same lane, which reconnects. This covers the server closing an idle connection as a frame is being written;
  - a timeout means the backend is already slow, so the reads queued behind it are retried only on another lane that is not stuck, and fail with "connection lost" when there is none. Retrying them all on the reconnected lane doubled the load on a backend that was struggling. The request that timed out is never retried.
- NEVER: **Put a request on `awaiting` without writing its frame on the lane's current connection.** A response is matched to the head of `awaiting`, so one entry with no frame behind it hands every later response to the wrong caller: one visitor receives another's data until a timeout resets the lane. The read loop can see the server hang up in the microtask gap between `connected()` returning and `write` resuming, so `write` re-checks that the connection it was given is still the lane's before it queues the request, and a failed write on a replaced connection removes its entry.
- DO: **Check the response op.** dmozdb echoes the request's op byte at offset 4 of every response header, error frames included (`dispatch` in `src/binary_protocol.zig` passes `op_byte` to every writer, an unknown op answers `invalid` under the op it was sent, and zigstore's `processFrames` does the same for a frame shorter than its header). A response whose op is not the head request's resets the lane with reason "response op mismatch" rather than resolve the wrong caller.
- DO: **Bound the connect.** A connect is abandoned when its lane is reset, which a request's timeout does, so a blackholed address holds a lane for one request timeout and not until the OS gives up. The abort signal is passed to `Deno.connect`, and a socket that still arrives is closed.
- DO: **Keep the timeout message specific.** It names the operation from `OP_NAME` and the elapsed milliseconds.

### Access log (`web/lib/access-log.ts`)

- DO: **Register `accessLog` first in `main.ts`,** so its time covers every other middleware and it sees the final status.
- It opens an `AsyncLocalStorage` scope (`lib/backend-timing.ts`) per request; `DmozClient.request` adds to it. `dbCalls` counts client calls, `dbMs` sums their durations (parallel calls overlap, so it can exceed `ms`), and `dbWaitMs` sums the time each frame waited in the client before it was fully written.
- One JSON line per request goes to stdout with `access: true`. `ip` is the first `X-Forwarded-For` address, else the socket's; `xff` is the raw header, kept until we know what the ingress sends. That first address is client-supplied and is for reading logs only: `clientAddress` in `lib/rate-limit.ts` stays the one used for limits.
- `/healthz` exactly (`/healthz/backend` is public, does backend work and is logged), `/_fresh/`, `/assets/` and paths ending in a static file extension are neither logged nor timed.
- `Server-Timing` gains `db` and `total`. A stage name the route already set (search sets its own `total`) is kept, not duplicated, because `scripts/search-probe.ts` reads the route's value.
- A thrown error is logged with status 500 (an `HttpError` with its own status) and rethrown.

## Page data cache (`web/lib/data-cache.ts`)

dmozdb answers about 10 requests a second on the full store, and a home page costs 5 backend calls, a category page 3 to 6 and a search 2 to 3 plus an embedding. `DataCache.cached(key, { ttlMs, staleMs }, loader)` holds the answers in the web process: one load per key however many callers wait, fresh for `ttlMs`, then the stale value at once while one refresh runs, and the stale value for as long as refreshes fail, up to `staleMs` after it was loaded. A failed refresh is retried after another `ttlMs`, not on every request. A failed load is never stored. Each instance has a named entry limit and evicts the least recently used.

| Cache | Lives in | Key | ttl | stale | entries |
| --- | --- | --- | --- | --- | --- |
| Home bundle | `lib/home-data.ts` | one | 60 s | 1 h | 1 |
| Category listing | `routes/category/_lib/categoryPage.ts` | path, page | 60 s | 1 h | 500 |
| Related categories | same | category id | 30 min | 6 h | 5,000 |
| Search results | `routes/search/_lib/searchPage.ts` | query, `plain`, `literal`, `after` | 2 min | 30 min | 300 |
| Query embeddings | `lib/embedder.ts` | ranked query text | none | none | 1,000 |
| 404 suggestions | `lib/not-found-data.ts` | one | 5 min | 6 h | 1 |
| Entry categories | `lib/entry-categories.ts` | one | 60 s | 1 h | 1 |
| Category browse | `routes/category/_lib/categoryPage.ts` | path | 60 s | 1 h | 2,000 |
| Ranked search | `routes/search/_lib/searchPage.ts` | ranked query text, limit, scope | 2 min | 30 min | 300 |
| API answers | `routes/api/v1/_lib/api.ts` | route, validated arguments | per route | per route | 1,000 |

- DO: **Cache only what every visitor sees alike.** These loaders use the list calls that default to approved links and never read `ctx.state`. The header, the footer, the link page (it has a per-viewer visibility check), admin, dashboard, submit, `/api/auth`, `/api/category-children` and every route that reads a bearer token are not cached.
- NEVER: **Put `state.user`, a role or a non-approved link behind `cached`.** The value is handed to the next visitor as it is.
- DO: **Key by what changes the backend answer, and shape the rest per request.** `sort` and `tag` on a category page and `sort`, `cat` and `year` on a search reorder or filter rows already held, so they are applied after the cache and cannot multiply its keys. Every page past the offset cap shares one key.
- DO: **Throw for an outcome that must not be stored.** An unknown category, a "too broad" search, a query the page refuses, and neighbours or link facts that are still loading all throw out of the loader; returning an empty value would pin it for a whole ttl.
- DO: **Name the errors that are an answer, with `isAuthoritative`.** A category the backend no longer has is a fact, not an outage: the category cache passes the same `NotFound`/`Invalid` test the page uses for 404, so a failed refresh with that error drops the stale entry and the next request is a 404. Without it a deleted or moved category kept answering 200 for the whole stale window.
- DO: **Refuse to store a degraded value, with `isStorable`.** The home and category loaders tolerate a failed sub-call (stats, category names, the children of Top) and report `degraded`. A degraded value goes to the caller that loaded it when there is nothing stale, otherwise the stale entry is served; it is never stored, so one backend blip cannot pin a half-empty page for a ttl.
- DO: **Accept the trade-off knowingly.** An approved, edited or removed link can take up to the ttl to show, per pod, and up to `staleMs` while the backend is failing. Nothing invalidates an entry early.

### Public read API (`web/routes/api/v1/`)

The MCP server and the country-facets island call the `GET` routes under `/api/v1`, and each call went to the backend. Their answers are the same for every caller, so they are cached; `POST /api/v1/links/[id]/status` verifies a bearer token and a role and is not.

- DO: **Read the data a page already holds from the page's cache.** One piece of data has one cache:
  - the entry categories (`/api/v1/browse` with no path, and the home bundle);
  - a category's browse result (`/api/v1/browse?path=`, the category a `neighbours` or `links/query` call names, and the category listing);
  - a ranked search (`/api/v1/search`, and the ranked half of a search page: the same entry when the API asks for 50 results in both scopes).
- DO: **Let the page loader write and the API read.** A page loader calls `DataCache.refreshed`, which always loads and stores, so a page load does exactly the backend calls it did before and its freshness rules above are unchanged. The API calls `cached`. A page view therefore warms the API; an API call does not shorten or lengthen what a page serves.
- Answers no page holds (a cursor page of `categories/[id]/links`, `neighbours`, `links/query`) go through `cachedAnswer` in `_lib/api.ts`: one LRU of 1,000 entries keyed by the route and its validated arguments. Listings are fresh for 60 s and served stale for 1 h, link facts 2 min and 30 min, neighbours 30 min and 6 h.

| Route | Cache | Key |
| --- | --- | --- |
| `browse` | entry categories, category browse | path |
| `search` | ranked search | ranked query text, limit, scope |
| `categories/[id]/links` | API answers | id, `after_id`, limit |
| `neighbours` | API answers (and category browse for `kind=category`) | kind, name or path, limit |
| `links/query` | API answers (and category browse for `category`) | every validated argument |

- DO: **Validate before the cache and throw inside it.** Every 400 is decided before a key is built, so only bounded, canonical arguments become keys, and a key over 512 characters is not cached at all. Inside a loader an unknown category throws `CategoryMissing` and facts that are still loading throw `StillLoading`; `errorResponse` turns them into the same 404 and 503 bodies as before. Nothing thrown is stored, and an error that maps to a 4xx is authoritative: it drops the stale entry.
- A miss builds the response from the same object as before, so status and body are unchanged. `Server-Timing` on `/api/v1/search` carries the stage times only on the call that loaded; a search answered from the cache writes no search log line, like the page.

- The loaders live in `_lib/*.ts` and `lib/*.ts`, not in the route files, because a route file imports CSS modules and `deno test` cannot load those. For the same reason these modules take shared types from `lib/types.ts` and `routes/category/_lib/types.ts`, never from a component file.

## Status codes and crawlers

- DO: **Answer 503 with `Retry-After: 30` and `Cache-Control: no-store` when the backend fails and nothing stale can be served** (`UNAVAILABLE` in `lib/page-status.ts`), on home, category, search and the link page. A 200 error page teaches a crawler that the error text is the content.
- DO: **Answer 404 for a category the backend does not have.** On the category page that is the backend's `NotFound` or `Invalid` status: a path it cannot parse names no category either. Every other failure is a 503, never "Category not found".
- A "too broad" search and a query the page cannot understand stay 200: the visitor fixes those, a retry does not. A backend `Invalid` answer to a search is the same kind of thing and renders the no-results state with 200; a 503 with `Retry-After` would invite retries of a request that can never succeed. None of these is cached.
- `routes/_404.tsx` is hit by every mistyped URL and every scanner, so its five suggested categories come from the cache and it renders without them when the backend is down and nothing is cached. A failed load is not stored, so while the backend is down each 404 still makes one attempt, shared by concurrent hits.
- DO: **Throw `HttpError(404)` for a missing record on an HTML route.** Fresh renders `_404.tsx` for it, in the site shell. The link page does this for an id that is malformed, unknown or not visible to the viewer, so the three cases are the same response and a hidden link cannot be told from a missing one.
- `routes/_error.tsx` renders a thrown error inside the site shell with the status of an `HttpError`, or 500. Fresh stops logging thrown errors once an error route exists, so the route logs `ctx.error` itself for a status of 500 or above. Throw `HttpError(503)` for a backend failure a route cannot render around.
- `static/robots.txt` keeps crawlers out of `/search`, `/api/`, the signed-in areas and the `sort` and `tag` variants of a page. A crawler was requesting about 90 `/search?q=in:<path>` pages a minute.
- DO: **Leave category pagination crawlable.** There is no sitemap, so `?page=N` is the only path to links past the first 50 of a category: no `Disallow` for it, no `nofollow` on the pager, no `noindex` on the page.
- DO: **Set `ctx.state.robots = NOINDEX_FOLLOW`** on search pages and on a category URL that carries `sort` or `tag`, and put `rel="nofollow"` on links that only re-sort, filter or search (tag chips, search chips and suggestions).
- A search served from the cache writes no search log line; the access log counts that traffic. A background refresh times itself with its own stopwatch, never the one of the request that triggered it.
- `warmSearchModels()` in `main.ts` loads the embedder and the query vocabulary at start, so the first search on a new pod does not pay for the model load. It logs a failure and carries on.

## Admin integrity actions (`web/lib/integrity-actions.ts`)

"Run verifier" and "rebuild index" are synchronous in dmozdb: the reactor thread that takes the request does the whole job, about fifteen minutes on the production store, and serves nothing else meanwhile. Every connection that thread accepted waits, public ones included. Until the backend runs them in the background the web side only makes them hard to start by accident and keeps them off the shared pool.

- DO: **Require the typed phrase on the server.** `applyIntegrityAction` runs nothing unless the `confirm` field equals `run verifier` or `rebuild <index name>`. The `TypedConfirmForm` island opens the same `ConfirmModal` the bulk delete uses, with `MAINTENANCE_COST` as its body, and fills the field when the phrase is typed; without JavaScript the POST is refused with the phrase in the error. The page shows the same warning above the button.
- DO: **Give each run its own `DmozClient`,** one lane, a 30 minute timeout, closed when the call returns. On the shared client the job would hold one of the pool's lanes past `BUSY_AFTER_MS`, count as stuck, and its 10 s request timeout would reset the lane long before the job ended.
- DO: **Hold the KV lock for the run.** When the ingress cuts the request the browser offers to reload, which re-posts the confirmed form and would start a second run on another backend thread. `applyIntegrityAction` takes `["integrity_run"]` before it starts and deletes it when the call returns; while it is held a second action is refused with the time the first one started. The lock carries its own `expiresAt`, 30 minutes like the client timeout, and a lock past it is taken over, because KV removes an expired key up to a minute late and a pod that died mid-run never deletes its lock.
- The browser request will usually be cut by the ingress long before the job ends, and a pod that is told to stop gives up after its 25 s drain. The job carries on in dmozdb either way; reload the page later to see the new verifier time.

## Abuse limits (`web/lib/rate-limit.ts`)

Every request reaches a web pod with `X-Forwarded-For: 10.244.0.1`, the cluster's NAT gateway: the ingress does not preserve client addresses. A limit keyed on that address is one counter for the whole site, so ten failed sign-ins by anyone locked everyone out and the eleventh sign-up in an hour was refused. The address is therefore not a key unless it says something about the client.

- An action is a list of rules in `RATE_LIMITS`, each with a scope, a maximum and a fixed window. `limiterKeys(action, source)` turns them into the counters one attempt touches, and a rule whose scope has no value for this request is left out:
  - `site` is one counter for everybody, a brake on total volume;
  - `subject` is whatever identifies the target or the caller without an address: the normalised email for a sign-in, the OAuth `client_id`, the user id for a submission. It is cut to 256 characters because it is caller-supplied and becomes a KV key;
  - `address` applies only when `isInformativeAddress` says the address is public (`isPublicIpAddress` in `lib/cimd.ts`). Behind the gateway it never applies; if the ingress ever forwards real client addresses, the per-address limits come back with no code change.

| Action | Key | Limit | Window |
| --- | --- | --- | --- |
| `login` | site | 600 | 10 min |
| `login` | account (trimmed, lower-cased email) | 10 | 10 min |
| `login` | public address | 10 | 10 min |
| `register` | site | 2,000 | 1 h |
| `register` | public address | 10 | 1 h |
| `clientRegistration` | site | 300 | 1 h |
| `clientRegistration` | public address | 30 | 1 h |
| `token` | site | 3,000 | 1 min |
| `token` | `client_id` | 60 | 1 min |
| `token` | public address | 120 | 1 min |
| `authorize` | site | 1,500 | 1 min |
| `authorize` | `client_id` | 60 | 1 min |
| `authorize` | public address | 60 | 1 min |
| `submission` | user id | 5 | 1 h |
| `submission` | user id | 20 | 1 day |

- DO: **Spend a ceiling only on a failure.** A site ceiling that counts every attempt is a switch a stranger can flip for everyone, and a busy hour flips it too. So an attempt is consumed first and given back when the request turns out well:
  - `login` (the form and `POST /api/auth`): given back when the password is right. Ten failures against one account refuse that account's sign-in, right password included, until the window ends, and nobody else's. That lets a stranger lock a known account for ten minutes; it is the price of stopping a guessing run with no address to key on.
  - `register`: given back when `createUser` throws, so only accounts actually created count. 2,000 an hour is far above a launch spike and still bounds what a script can create.
  - `token`: consumed before the `client_id` is resolved and given back when the grant succeeds. Resolving an `https://` client id fetches its metadata document, and a failed fetch is not cached, so the lookup must sit behind the limit: consuming after it left an unknown id free to trigger one outbound fetch per request with no ceiling. Made-up ids therefore spend the site ceiling, which is why it is 3,000 a minute.
  - `authorize`: given back unless the answer is a 4xx.
  - `clientRegistration` and `submission` count successes on purpose: each one stores a record. A submission whose `createSubmission` fails is given back.
- A dynamic client record is stored with a 90 day expiry that every lookup renews (`CLIENT_IDLE_TTL` in `lib/oauth.ts`), so registrations nobody uses do not accumulate. Records written before this had no expiry; they gain one the first time they are looked up.
- DO: **Consume the keys in order and stop at the first refusal.** `consumeAttempt` gives back what it already took from the earlier keys, so a refused caller does not spend the site ceiling.
- DO: **Refund with the verdict.** `consumeAttempt` returns the counters it took in `verdict.consumed` and `refundAttempt(verdict)` gives back exactly those. Recomputing them from the clock put a refund issued after a window boundary into the new window, where it erased a failure.
- DO: **Send `Retry-After` with every 429,** from `retryAfterHeader(verdict)`: the seconds until the refusing window ends.

### Public addresses (`web/lib/ip-address.ts`)

`isPublicIpAddress` decides two things: whether an address may key a limit, and whether a client metadata document's host may be fetched (`lib/cimd.ts`), where a wrong "public" is a request into the cluster.

- It parses the address to bytes before it classifies, because the same address has many spellings: `::ffff:a00:1`, `::ffff:10.0.0.1`, `0:0:0:0:0:ffff:a00:1` and `::10.0.0.1` are all 10.0.0.1, and the earlier string tests passed three of them as public.
- An IPv6 address in `::/96`, `::ffff:0:0/96` or `64:ff9b::/96` is judged by the IPv4 address in its last four bytes.
- Not public: 0/8, 10/8, 100.64/10, 127/8, 169.254/16, 172.16/12, 192.168/16, 224/3 and above, the benchmark range 198.18/15, the documentation ranges 192.0.2/24, 198.51.100/24, 203.0.113/24 and 2001:db8::/32, `fc00::/7`, `fe80::/10`, `ff00::/8`, and anything `node:net` does not accept as an address.
- DO: **Add a range to the tables and a row to `ip-address_test.ts`,** never a string test. Tests that need a public address use a real one such as 8.8.8.8; the documentation ranges are not public here.

### Counters

Every action writes its site key, so that key is written by every pod at once. The first version read the count, added one and committed with a version check, retried five times and then reported "limit reached": 20 concurrent sign-ins to 20 different accounts got 15 refusals with `Retry-After: 600` while the site counter stood at 5 of 600.

- A counter is two `Deno.KvU64` values under `["rate_limit", action, scope, id, windowMs, window]`: `taken` and `returned`. Both only grow, by `kv.atomic().sum(key, 1n)`, which needs no check and cannot lose a race; the count is `taken - returned`, read back after the write. There is no decrement, so nothing can wrap below zero.
- `sum` clears a key's expiry and cannot carry one (measured on the local KV of Deno 2.5.6 and 2.8.1: a key written with `expireIn` and then summed never expired, and `expireIn` on a `sum` mutation is ignored; on the pinned denokv image a summed key given the checked `set` below did expire). So each write is followed by a checked `set` of the value just read with `expireIn: windowMs`. That `set` may lose its check to a later write, whose own `set` then restores the expiry; the last write to a key always keeps one. A pod that dies between the two leaves one small key without an expiry.
- A refused key keeps its over-count; only the keys before it are given back.
- NEVER: **Report a store failure as a refusal.** If the KV call throws, `consumeAttempt` logs `{"rateLimitFailedOpen": action}` and allows the attempt, and a lost refund logs `{"rateLimitRefundLost": true}`.
- The counters live in the shared KV store, so the limits hold across pods. Windows are fixed, not sliding: a burst across a boundary can reach twice the limit.

### Submission brakes (`web/routes/submit/_lib/brakes.ts`)

Sign-up is open and a submission is a backend write that an editor must review, so one account could fill the queue.

- `submissionGate` runs where step 4 is finalised, never on the earlier steps. It refuses when the user already has `PENDING_SUBMISSIONS_MAX` (10) pending submissions, asked of the backend with the same per-submitter list op the dashboard uses and a limit of 10, and then when the `submission` limits (5 an hour, 20 a day, keyed on the user id) are spent. The pending check comes first so a full queue does not spend the hourly allowance.
- A refusal re-renders the review step with the reason and answers 429 with `Retry-After`: the end of the limiter window, or one hour for a full queue, since nobody knows when an editor will clear it.
- `submissionGate` returns the refusal or the verdict it spent, and a `createSubmission` that fails gives that verdict back.
- An admin is not braked: that role creates links directly under `/admin`, so a brake on its submissions would stop nothing.

### Sign-up form (`web/routes/auth/_lib/signUp.ts`)

With no per-client key, the register form carries two checks of its own before the site ceiling.

- A decoy field, `referral`, sits in a wrapper that is positioned off-screen, `aria-hidden`, out of the tab order and `autocomplete="off"`. A person never fills it, but a password manager might, so a submission that does is not silently dropped: it gets the form again with status 400 and "We could not create the account. Please try again.", which tells a script nothing about why, and creates nothing. The name is not one a browser's contact autofill recognises; do not rename it to `website`, `url` or `company`.
- `lib/form-stamp.ts` signs the render time into the hidden `rendered` field and `formPace` reads it back. Under 2 s after the render is `quick` ("That was too quick. Please submit the form again."); missing, forged, signed with another key or older than a day is `expired` ("The form expired. Please submit it again."). Both answer 400 with the form and a fresh stamp. The HMAC key is derived with HKDF from `MCP_JWT_PRIVATE_KEY_PEM`, the one secret every pod already shares, under its own `info` label, so no new configuration is needed. Where that variable is unset (local development, tests) no stamp is issued and the check is skipped.
- The form is the only way to create an account. `POST /api/auth` had a `register` action with neither check and no caller; it is removed, and that route now only signs in and out.
