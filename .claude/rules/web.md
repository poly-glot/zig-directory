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

Four root pieces run around every route. Their reasons live here, not in the code.

- DO: **Keep the body cap in `lib/body-limit.ts`.** `REQUEST_BODY_MAX_BYTES` is 64 KiB: the largest legitimate body is a form of a few hundred bytes or a bulk-action list of at most 200 ids. Over it answers 413 before a route calls `formData()` or `json()`. A body with no `Content-Length` is counted, not trusted.
- DO: **Set browser headers only in `lib/security-headers.ts`.** The CSP is applied in production builds only, because the vite dev server injects un-nonced styles. It uses the nonce Fresh renders into its inline scripts and styles, so there is no `unsafe-inline`. It deliberately sets no `form-action`: the OAuth consent form posts to this origin and then redirects to the client's `redirect_uri`, and Chromium enforces `form-action` on that redirect. Headers are rebuilt onto a new `Response` because `Response.redirect()` headers are immutable.
- NEVER: **Add `style=` or an inline `<script>` to a page.** Both are blocked in production by that policy.
- DO: **List calls default to approved links.** The `list*` methods of `DmozClient` send `approved` unless the caller passes `status`, and admin, backfill and dashboard callers opt out with `"any"` or an explicit status. A new public list call is therefore safe by default.
- DO: **Keep `PublicApp` as the app class.** Fresh decodes route params with `decodeURI` before any middleware runs, so `/category/%FF` throws a `URIError` out of `handler()`. `PublicApp` turns that into a 400 with the security headers. Reject a bad id or cursor with a 400 and its reason; never clamp or coerce it (`parseEntityId`, `pageSize` and `afterCursor` return `undefined` for that).

## Page data cache (`web/lib/data-cache.ts`)

dmozdb answers about 10 requests a second on the full store, and a home page costs 5 backend calls, a category page 3 to 6 and a search 2 to 3 plus an embedding. `DataCache.cached(key, { ttlMs, staleMs }, loader)` holds the answers in the web process: one load per key however many callers wait, fresh for `ttlMs`, then the stale value at once while one refresh runs, and the stale value for as long as refreshes fail, up to `staleMs` after it was loaded. A failed refresh is retried after another `ttlMs`, not on every request. A failed load is never stored. Each instance has a named entry limit and evicts the least recently used.

| Cache | Lives in | Key | ttl | stale | entries |
| --- | --- | --- | --- | --- | --- |
| Home bundle | `lib/home-data.ts` | one | 60 s | 1 h | 1 |
| Category listing | `routes/category/_lib/categoryPage.ts` | path, page | 60 s | 1 h | 500 |
| Related categories | same | category id | 30 min | 6 h | 5,000 |
| Search results | `routes/search/_lib/searchPage.ts` | query, `plain`, `literal`, `after` | 2 min | 30 min | 300 |
| Query embeddings | `lib/embedder.ts` | ranked query text | none | none | 1,000 |

- DO: **Cache only what every visitor sees alike.** These loaders use the list calls that default to approved links and never read `ctx.state`. The header, the footer, the link page (it has a per-viewer visibility check), admin, dashboard, submit and `/api` are not cached.
- NEVER: **Put `state.user`, a role or a non-approved link behind `cached`.** The value is handed to the next visitor as it is.
- DO: **Key by what changes the backend answer, and shape the rest per request.** `sort` and `tag` on a category page and `sort`, `cat` and `year` on a search reorder or filter rows already held, so they are applied after the cache and cannot multiply its keys. Every page past the offset cap shares one key.
- DO: **Throw for an outcome that must not be stored.** An unknown category, a "too broad" search, a query the page refuses, and neighbours or link facts that are still loading all throw out of the loader; returning an empty value would pin it for a whole ttl.
- DO: **Name the errors that are an answer, with `isAuthoritative`.** A category the backend no longer has is a fact, not an outage: the category cache passes the same `NotFound`/`Invalid` test the page uses for 404, so a failed refresh with that error drops the stale entry and the next request is a 404. Without it a deleted or moved category kept answering 200 for the whole stale window.
- DO: **Refuse to store a degraded value, with `isStorable`.** The home and category loaders tolerate a failed sub-call (stats, category names, the children of Top) and report `degraded`. A degraded value goes to the caller that loaded it when there is nothing stale, otherwise the stale entry is served; it is never stored, so one backend blip cannot pin a half-empty page for a ttl.
- DO: **Accept the trade-off knowingly.** An approved, edited or removed link can take up to the ttl to show, per pod, and up to `staleMs` while the backend is failing. Nothing invalidates an entry early.
- The loaders live in `_lib/*.ts` and `lib/*.ts`, not in the route files, because a route file imports CSS modules and `deno test` cannot load those. For the same reason these modules take shared types from `lib/types.ts` and `routes/category/_lib/types.ts`, never from a component file.

## Status codes and crawlers

- DO: **Answer 503 with `Retry-After: 30` and `Cache-Control: no-store` when the backend fails and nothing stale can be served** (`UNAVAILABLE` in `lib/page-status.ts`), on home, category, search and the link page. A 200 error page teaches a crawler that the error text is the content.
- DO: **Answer 404 for a category the backend does not have.** On the category page that is the backend's `NotFound` or `Invalid` status: a path it cannot parse names no category either. Every other failure is a 503, never "Category not found".
- A "too broad" search and a query the page cannot understand stay 200: the visitor fixes those, a retry does not. A backend `Invalid` answer to a search is the same kind of thing and renders the no-results state with 200; a 503 with `Retry-After` would invite retries of a request that can never succeed. None of these is cached.
- `routes/_error.tsx` renders a thrown error inside the site shell with the status of an `HttpError`, or 500. Fresh stops logging thrown errors once an error route exists, so the route logs `ctx.error` itself for a status of 500 or above. Throw `HttpError(503)` for a backend failure a route cannot render around.
- `static/robots.txt` keeps crawlers out of `/search`, `/api/`, the signed-in areas and the `sort` and `tag` variants of a page. A crawler was requesting about 90 `/search?q=in:<path>` pages a minute.
- DO: **Leave category pagination crawlable.** There is no sitemap, so `?page=N` is the only path to links past the first 50 of a category: no `Disallow` for it, no `nofollow` on the pager, no `noindex` on the page.
- DO: **Set `ctx.state.robots = NOINDEX_FOLLOW`** on search pages and on a category URL that carries `sort` or `tag`, and put `rel="nofollow"` on links that only re-sort, filter or search (tag chips, search chips and suggestions).
- A search served from the cache writes no search log line; the access log counts that traffic. A background refresh times itself with its own stopwatch, never the one of the request that triggered it.
- `warmSearchModels()` in `main.ts` loads the embedder and the query vocabulary at start, so the first search on a new pod does not pay for the model load. It logs a failure and carries on.
