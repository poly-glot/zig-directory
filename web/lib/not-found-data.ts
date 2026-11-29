import { type Category, type DmozClient, getClient } from "./dmoz-client.ts";
import { type CacheOptions, DataCache } from "./data-cache.ts";

const SUGGESTIONS_KEY = "suggestions";
const SUGGESTIONS_MAX = 5;
const SUGGESTIONS_CACHE_ENTRIES = 1;

const SUGGESTIONS_FRESHNESS: CacheOptions<Category[]> = {
  ttlMs: 5 * 60_000,
  staleMs: 6 * 3_600_000,
};

type CategoryLister = Pick<DmozClient, "listRootCategories">;

export function notFoundSuggestionsLoader(
  cache: DataCache<Category[]> = new DataCache(SUGGESTIONS_CACHE_ENTRIES),
): (client?: CategoryLister) => Promise<Category[]> {
  return async (client = getClient()) => {
    try {
      return await cache.cached(
        SUGGESTIONS_KEY,
        SUGGESTIONS_FRESHNESS,
        () => client.listRootCategories(0, SUGGESTIONS_MAX),
      );
    } catch (e) {
      console.error("404 suggestions failed:", e);

      return [];
    }
  };
}

export const notFoundSuggestions = notFoundSuggestionsLoader();
