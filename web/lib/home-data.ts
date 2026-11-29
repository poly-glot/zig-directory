import {
  type Category,
  type DbStats,
  type DmozClient,
  getClient,
  type Link,
} from "./dmoz-client.ts";
import { type CacheOptions, DataCache } from "./data-cache.ts";
import { refreshedEntryCategories } from "./entry-categories.ts";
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
interface LoadedHome {
  data: HomeData;
  degraded: boolean;
}

interface Annotated {
  links: LinkWithCategory[];
  degraded: boolean;
}

const HOME_FRESHNESS: CacheOptions<LoadedHome> = {
  ttlMs: 60_000,
  staleMs: 3_600_000,
  isStorable: (home) => !home.degraded,
};

const homeCache = new DataCache<LoadedHome>(HOME_CACHE_ENTRIES);

async function annotateLinks(
  client: DmozClient,
  links: Link[],
): Promise<Annotated> {
  let degraded = false;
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
      degraded = true;
    }
  }

  const annotated = links.map((link) => {
    const entry = filedIn.get(link.categoryId) ??
      { name: "", linkCountSubtree: 0 };
    return {
      ...link,
      categoryName: entry.name,
      categoryLinkCountSubtree: entry.linkCountSubtree,
    };
  });

  return { links: annotated, degraded };
}

async function loadStatsSafe(client: DmozClient): Promise<DbStats | null> {
  try {
    return await client.stats();
  } catch (e) {
    console.error("Failed to load db stats:", e);
    return null;
  }
}

async function loadHomepage(): Promise<LoadedHome> {
  const client = getClient();
  const entry = await refreshedEntryCategories(client);
  const { links } = await client.listAllLinks({ limit: FEATURED_LINKS });
  const featured = await annotateLinks(client, links);
  const dbStats = await loadStatsSafe(client);

  return {
    data: {
      categories: entry.categories,
      featuredLinks: featured.links,
      dbStats,
    },
    degraded: entry.degraded || featured.degraded || dbStats === null,
  };
}

export async function homePage(): Promise<Rendered<HomeData>> {
  try {
    const home = await homeCache.cached(
      HOME_KEY,
      HOME_FRESHNESS,
      loadHomepage,
    );

    return { data: home.data };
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
