import { type Category, type DmozClient, getClient } from "./dmoz-client.ts";
import { type CacheOptions, DataCache } from "./data-cache.ts";

const ENTRY_LIMIT = 100;
const ENTRY_KEY = "entry";
const ENTRY_CACHE_ENTRIES = 1;

export interface DirectoryEntry {
  root: Category | null;
  categories: Category[];
  degraded: boolean;
}

// DMOZ data has exactly one root (Top); the useful entry points are Top's
// children, so a singleton root set is drilled one level.
async function loadEntryCategories(
  client: DmozClient,
): Promise<DirectoryEntry> {
  const roots = await client.listRootCategories(0, ENTRY_LIMIT);
  if (roots.length !== 1) {
    return { root: null, categories: roots, degraded: false };
  }

  const root = roots[0];
  try {
    const children = await client.listChildren(root.id, 0, ENTRY_LIMIT);
    if (children.length > 0) {
      return { root, categories: children, degraded: false };
    }
  } catch (e) {
    console.error("loadEntryCategories: listChildren failed:", e);
    return { root, categories: roots, degraded: true };
  }
  return { root, categories: roots, degraded: false };
}

const ENTRY_FRESHNESS: CacheOptions<DirectoryEntry> = {
  ttlMs: 60_000,
  staleMs: 3_600_000,
  isStorable: (entry) => !entry.degraded,
};

const entryCache = new DataCache<DirectoryEntry>(ENTRY_CACHE_ENTRIES);

export function entryCategories(
  client: DmozClient = getClient(),
): Promise<DirectoryEntry> {
  return entryCache.cached(
    ENTRY_KEY,
    ENTRY_FRESHNESS,
    () => loadEntryCategories(client),
  );
}

export function refreshedEntryCategories(
  client: DmozClient,
): Promise<DirectoryEntry> {
  return entryCache.refreshed(
    ENTRY_KEY,
    ENTRY_FRESHNESS,
    () => loadEntryCategories(client),
  );
}
