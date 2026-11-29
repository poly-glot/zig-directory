import {
  type Crumb,
  type DmozClient,
  DmozError,
  getClient,
  isTooBroad,
  type Link,
  QUERY_LINKS_MAX_ROWS,
  SEARCH_QUERY_MAX_CHARS,
  type SearchLink,
  type SearchResult,
  type SearchScope,
  Status,
} from "../../../lib/dmoz-client.ts";
import { embedQuery } from "../../../lib/embedder.ts";
import { searchFailureMessage } from "./failure.ts";
import {
  buildHref,
  parsePositiveInt,
  parseSort,
  searchHref,
} from "./queryParams.ts";
import {
  applyFilters,
  applySort,
  buildPathLabel,
  computeCategoryFacet,
  computeYearFacet,
} from "./facets.ts";
import {
  canonicalQuery,
  capitalised,
  constraintsOf,
  isOnlyAGuessedRole,
  linkQueryFor,
  namePhrases,
  neighbourAsks,
  neighbourChip,
  rankedQuery,
  recognise,
  recogniseTolerantly,
  type Target,
  typedTargets,
  type Understanding,
  unmatched,
} from "./targets.ts";
import { queryVocabulary } from "../../../lib/entities.ts";
import { categoryPath } from "../../../lib/format.ts";
import { logSearch, type Stopwatch, stopwatch } from "../../../lib/timing.ts";
import type {
  Chip,
  Facets,
  LinkCounts,
  Relaxation,
  Sort,
  SpellingNotice,
  Suggestion,
} from "./types.ts";
import { type CacheOptions, DataCache } from "../../../lib/data-cache.ts";
import {
  type PageInit,
  type Rendered,
  UNAVAILABLE,
} from "../../../lib/page-status.ts";

interface Filtered {
  counts: LinkCounts;
  spelling?: SpellingNotice;
  chips: Chip[];
  relaxations: Relaxation[];
  suggestions: Suggestion[];
  plainHref: string;
  words: string[];
  links: Link[];
  nextHref?: string;
}

export interface SearchData {
  query: string;
  rawResults: SearchResult;
  filteredLinks: SearchLink[];
  facets: Facets;
  sort: Sort;
  categoryPaths: Record<number, string>;
  error?: string;
  filtered?: Filtered;
}

export interface Ranked {
  rawResults: SearchResult;
  chains: Map<number, Crumb[]>;
}

export interface RankedAsk {
  limit: number;
  scope: SearchScope;
}

export interface RankedAnswer {
  found: Ranked;
  serverTiming?: string;
}

type Found = { filtered: Filtered } | Ranked;

class SearchRefusal extends Error {
  constructor(message: string, readonly init?: PageInit) {
    super(message);
  }
}

const RANKED_LIMIT = 50;
const PAGE_RANKED_ASK: RankedAsk = { limit: RANKED_LIMIT, scope: "both" };
const SEARCH_CACHE_ENTRIES = 300;
const SEARCH_FRESHNESS: CacheOptions = { ttlMs: 120_000, staleMs: 1_800_000 };

const searchCache = new DataCache<Found>(SEARCH_CACHE_ENTRIES);
const rankedCache = new DataCache<Ranked>(SEARCH_CACHE_ENTRIES);

function emptyFacets(q: string, sort: Sort, cat: number, year: number): Facets {
  return {
    categories: [],
    years: [],
    clearCategoryHref: buildHref({ q, sort }, {}),
    clearYearHref: buildHref({ q, sort }, { cat }),
    hasCategoryFilter: cat > 0,
    hasYearFilter: year > 0,
  };
}

function emptyData(
  q: string,
  sort: Sort,
  cat: number,
  year: number,
): SearchData {
  return {
    query: q,
    rawResults: { categories: [], links: [], vectorUsed: false },
    filteredLinks: [],
    facets: emptyFacets(q, sort, cat, year),
    sort,
    categoryPaths: {},
  };
}

async function understand(
  q: string,
  literal: boolean,
): Promise<Understanding> {
  const vocabulary = await queryVocabulary();
  const typed = typedTargets(q, vocabulary, !literal);
  if (typed.error) return { targets: [], words: [], error: typed.error };

  const phrases = namePhrases(typed.text, vocabulary);
  const matches = phrases.length > 0
    ? await getClient().matchNames(phrases)
    : null;
  const names = new Map(
    matches ? phrases.map((phrase, i) => [phrase, matches[i]] as const) : [],
  );
  return literal
    ? recognise(typed.text, typed.targets, vocabulary, names)
    : recogniseTolerantly(typed, vocabulary, names);
}

async function withCategoryPath(
  client: DmozClient,
  targets: Target[],
): Promise<{ targets: Target[]; label: string } | { missing: string }> {
  const at = targets.findIndex((target) => target.kind === "category");
  if (at < 0) return { targets, label: "" };

  const target = targets[at];
  const id = target.categoryId ??
    (await client.browsePathIfFound(target.value))?.category.id;
  if (id === undefined) return { missing: target.value };

  const chains = await client.breadcrumbsByIds([id]);
  const path = categoryPath(chains.get(id) ?? []);
  return {
    targets: targets.with(at, { ...target, categoryId: id, value: path }),
    label: buildPathLabel(id, chains),
  };
}

const SUGGESTION_CHIPS = 8;

async function suggestionsFor(
  client: DmozClient,
  targets: readonly Target[],
): Promise<Suggestion[]> {
  const asks = neighbourAsks(targets);
  if (asks.length === 0) return [];

  const vocabulary = await queryVocabulary();
  const suggestions: Suggestion[] = [];
  for (const ask of asks) {
    const of = ask.kind === "category"
      ? { categoryId: ask.target.categoryId }
      : { name: ask.target.value };
    const neighbours = await client.neighbours(ask.kind, {
      ...of,
      limit: SUGGESTION_CHIPS,
    }).catch(() => null) ?? [];

    const categoryIds = neighbours.map((n) => n.categoryId).filter(Boolean);
    const chains = categoryIds.length > 0
      ? await client.breadcrumbsByIds(categoryIds)
      : new Map<number, Crumb[]>();

    const chips = neighbours.flatMap((neighbour) => {
      const chain = chains.get(neighbour.categoryId);
      const named = chain
        ? {
          label: buildPathLabel(neighbour.categoryId, chains),
          raw: categoryPath(chain),
        }
        : { label: neighbour.label, raw: neighbour.label };
      return neighbourChip(ask, named, vocabulary) ?? [];
    });
    if (chips.length > 0) suggestions.push({ heading: ask.heading, chips });
  }
  return suggestions;
}

function spellingNotice(
  understanding: Understanding,
  query: string,
): SpellingNotice | undefined {
  const corrections = understanding.corrections ?? [];
  if (corrections.length === 0) return undefined;

  return {
    corrected: corrections.map((c) => capitalised(c.to)),
    typed: corrections.map((c) => c.from),
    literalHref: searchHref({ q: query, literal: "1" }),
  };
}

async function loadTargeted(
  query: string,
  understanding: Understanding,
  after: number,
  watch: Stopwatch,
  literal: boolean,
): Promise<Filtered> {
  const client = getClient();
  const keep: Record<string, string> = literal ? { literal: "1" } : {};
  const resolved = await watch.time(
    "category",
    () => withCategoryPath(client, understanding.targets),
  );
  if ("missing" in resolved) {
    throw new SearchRefusal(unmatched("category", resolved.missing));
  }

  const { targets, label } = resolved;
  const { words } = understanding;
  const result = await watch.time("facts", () =>
    client.queryLinks({
      ...linkQueryFor(targets, words),
      limit: QUERY_LINKS_MAX_ROWS,
      afterId: after,
    }));
  if (!result.ready) {
    throw new SearchRefusal(
      "Link facts are still loading, retry shortly",
      UNAVAILABLE,
    );
  }

  const constraints = constraintsOf(targets, words, label);
  const chips = constraints.map((c) => ({
    label: c.label,
    href: searchHref({ q: canonicalQuery(c.targets, c.words), ...keep }),
  }));
  const relaxable = result.total === 0 && constraints.length > 1;
  const relaxed = relaxable
    ? await watch.time("relaxed", () =>
      Promise.all(
        constraints.map((c) =>
          client.queryLinks({ ...linkQueryFor(c.targets, c.words), limit: 0 })
        ),
      ))
    : [];

  const suggestions = after === 0
    ? await watch.time("neighbours", () => suggestionsFor(client, targets))
    : [];

  return {
    suggestions,
    spelling: spellingNotice(understanding, query),
    counts: {
      total: result.total,
      sites: result.sites,
      hosts: result.hosts,
      domains: result.domains,
    },
    chips,
    relaxations: relaxed
      .map((r, i) => ({ ...chips[i], links: r.total }))
      .filter((r) => r.links > 0),
    plainHref: searchHref({ q: query, plain: "1" }),
    words,
    links: result.links,
    nextHref: result.nextAfterId > 0
      ? searchHref({
        q: query,
        after: String(result.nextAfterId),
        ...keep,
      })
      : undefined,
  };
}

async function loadRanked(
  ranked: string,
  ask: RankedAsk,
  watch: Stopwatch,
): Promise<Ranked> {
  const client = getClient();
  const queryEmbedding = ask.scope === "categories"
    ? undefined
    : await watch.time("embed", () => embedQuery(ranked));
  const rawResults = await watch.time("search", () =>
    client.search(ranked, {
      limit: ask.limit,
      scope: ask.scope,
      mode: "ranked",
      capPerSite: true,
      queryEmbedding,
    }));

  const crumbIds = new Set<number>();
  for (const c of rawResults.categories) crumbIds.add(c.id);
  for (const l of rawResults.links) crumbIds.add(l.categoryId);
  const chains = await watch.time(
    "crumbs",
    () => client.breadcrumbsByIds([...crumbIds]),
  );

  return { rawResults, chains };
}

function rankedKey(ranked: string, ask: RankedAsk): string {
  return JSON.stringify([ranked, ask.limit, ask.scope]);
}

export async function rankedSearch(
  q: string,
  ask: RankedAsk,
): Promise<RankedAnswer> {
  const ranked = rankedQuery(q);
  let serverTiming: string | undefined;

  const found = await rankedCache.cached(
    rankedKey(ranked, ask),
    SEARCH_FRESHNESS,
    async () => {
      const watch = stopwatch();
      const loaded = await loadRanked(ranked, ask, watch);
      logSearch({
        query: q,
        path: "api",
        links: loaded.rawResults.links.length,
        categories: loaded.rawResults.categories.length,
        watch,
      });
      serverTiming = watch.serverTiming();

      return loaded;
    },
  );

  return { found, serverTiming };
}

function rankedData(
  found: Ranked,
  q: string,
  sort: Sort,
  cat: number,
  year: number,
): SearchData {
  const { rawResults, chains } = found;
  const categoryPaths: Record<number, string> = {};
  for (const c of rawResults.categories) {
    categoryPaths[c.id] = buildPathLabel(c.id, chains);
  }

  const filteredLinks = applySort(
    applyFilters(rawResults.links, cat, year),
    sort,
  );
  const facets: Facets = {
    categories: computeCategoryFacet(
      rawResults.links,
      chains,
      q,
      sort,
      year,
      cat,
    ),
    years: computeYearFacet(rawResults.links, q, sort, cat, year),
    clearCategoryHref: buildHref({ q, sort }, { cat: null, year }),
    clearYearHref: buildHref({ q, sort }, { cat, year: null }),
    hasCategoryFilter: cat > 0,
    hasYearFilter: year > 0,
  };

  return { query: q, rawResults, filteredLinks, facets, sort, categoryPaths };
}

interface Ask {
  q: string;
  plain: boolean;
  literal: boolean;
  after: number;
}

async function loadSearch(ask: Ask, watch: Stopwatch): Promise<Found> {
  const { q, plain, literal, after } = ask;

  if (!plain) {
    const understanding = await watch.time(
      "understand",
      () => understand(q, literal),
    );
    if (understanding.error) throw new SearchRefusal(understanding.error);

    if (understanding.targets.length > 0) {
      const filtered = await loadTargeted(
        q,
        understanding,
        after,
        watch,
        literal,
      );
      const nothingFiledAsRole = filtered.counts.total === 0 &&
        isOnlyAGuessedRole(q, understanding.targets);

      if (!nothingFiledAsRole) {
        logSearch({
          query: q,
          path: "targeted",
          links: filtered.links.length,
          categories: 0,
          watch,
        });
        return { filtered };
      }
    }
  }

  const rankedText = rankedQuery(q);
  const ranked = await rankedCache.refreshed(
    rankedKey(rankedText, PAGE_RANKED_ASK),
    SEARCH_FRESHNESS,
    () => loadRanked(rankedText, PAGE_RANKED_ASK, watch),
  );
  logSearch({
    query: q,
    path: "ranked",
    links: ranked.rawResults.links.length,
    categories: ranked.rawResults.categories.length,
    watch,
  });
  return ranked;
}

function normalisedQuery(raw: string | null): string {
  return (raw ?? "").trim().replace(/\s+/g, " ");
}

function isUnanswerable(e: unknown): boolean {
  return e instanceof DmozError && e.status === Status.Invalid;
}

function failure(e: unknown): Pick<SearchData, "error"> & { init?: PageInit } {
  if (e instanceof SearchRefusal) return { error: e.message, init: e.init };
  if (isUnanswerable(e) && !isTooBroad(e)) return {};

  return {
    error: searchFailureMessage(e),
    init: isTooBroad(e) ? undefined : UNAVAILABLE,
  };
}

export async function searchPage(
  params: URLSearchParams,
): Promise<Rendered<SearchData>> {
  const q = normalisedQuery(params.get("q"));
  const sort = parseSort(params.get("sort"));
  const cat = parsePositiveInt(params.get("cat"));
  const year = parsePositiveInt(params.get("year"));

  if (q.length > SEARCH_QUERY_MAX_CHARS) {
    return {
      data: {
        ...emptyData("", sort, cat, year),
        error: `Search for at most ${SEARCH_QUERY_MAX_CHARS} characters.`,
      },
      init: { status: 400 },
    };
  }

  const base = emptyData(q, sort, cat, year);
  if (!q) return { data: base };

  const plain = params.get("plain") === "1";
  const ask: Ask = {
    q,
    plain,
    literal: !plain && params.get("literal") === "1",
    after: plain ? 0 : parsePositiveInt(params.get("after")),
  };
  let serverTiming: string | undefined;

  try {
    const found = await searchCache.cached(
      JSON.stringify(ask),
      SEARCH_FRESHNESS,
      async () => {
        const watch = stopwatch();
        const loaded = await loadSearch(ask, watch);
        serverTiming = watch.serverTiming();

        return loaded;
      },
    );
    const data = "filtered" in found
      ? { ...base, filtered: found.filtered }
      : rankedData(found, q, sort, cat, year);

    const init = serverTiming
      ? { status: 200, headers: { "Server-Timing": serverTiming } }
      : undefined;

    return { data, init };
  } catch (e) {
    const { error, init } = failure(e);

    return { data: { ...base, error }, init };
  }
}
