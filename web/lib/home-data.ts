import {
  type Category,
  type DbStats,
  type DmozClient,
  getClient,
  type Link,
} from "./dmoz-client.ts";
import { type CacheOptions, DataCache } from "./data-cache.ts";
import { loadEntryCategories } from "./entry-categories.ts";
import { type Rendered, UNAVAILABLE } from "./page-status.ts";
import type { LinkWithCategory } from "./types.ts";

export interface HomeData {
  categories: Category[];
  featuredLinks: LinkWithCategory[];
  dbStats: DbStats | null;
  error?: string;
}

const FEATURED_LINKS = 6;
const HOME_KEY = "home";
const HOME_CACHE_ENTRIES = 1;
const HOME_FRESHNESS: CacheOptions = { ttlMs: 60_000, staleMs: 3_600_000 };

const homeCache = new DataCache<HomeData>(HOME_CACHE_ENTRIES);

async function annotateLinks(
  client: DmozClient,
  links: Link[],
): Promise<LinkWithCategory[]> {
  const uniqueIds = [...new Set(links.map((l) => l.categoryId))]
    .filter((id) => id > 0);
  const filedIn = new Map<number, { name: string; linkCountSubtree: number }>();

  if (uniqueIds.length > 0) {
    try {
      const categories = await client.getCategoriesByIds(uniqueIds);
      for (const c of categories) {
        filedIn.set(c.id, {
          name: c.name,
          linkCountSubtree: c.linkCountSubtreeApproved,
        });
      }
    } catch (e) {
      console.error("annotateLinks: getCategoriesByIds failed:", e);
    }
  }

  return links.map((link) => {
    const entry = filedIn.get(link.categoryId) ??
      { name: "", linkCountSubtree: 0 };
    return {
      ...link,
      categoryName: entry.name,
      categoryLinkCountSubtree: entry.linkCountSubtree,
    };
  });
}

async function loadStatsSafe(client: DmozClient): Promise<DbStats | null> {
  try {
    return await client.stats();
  } catch (e) {
    console.error("Failed to load db stats:", e);
    return null;
  }
}

async function loadHomepage(): Promise<HomeData> {
  const client = getClient();
  const { categories } = await loadEntryCategories(client);
  const { links } = await client.listAllLinks({ limit: FEATURED_LINKS });
  const featuredLinks = await annotateLinks(client, links);
  const dbStats = await loadStatsSafe(client);

  return { categories, featuredLinks, dbStats };
}

export async function homePage(): Promise<Rendered<HomeData>> {
  try {
    return {
      data: await homeCache.cached(HOME_KEY, HOME_FRESHNESS, loadHomepage),
    };
  } catch (e) {
    console.error("Failed to load homepage data:", e);

    return {
      data: {
        categories: [],
        featuredLinks: [],
        dbStats: null,
        error: "Directory service unavailable",
      },
      init: UNAVAILABLE,
    };
  }
}
