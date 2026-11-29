import {
  type BrowseResult,
  type DmozClient,
  DmozError,
  getClient,
  type Link,
  Status,
} from "../../../lib/dmoz-client.ts";
import { type CacheOptions, DataCache } from "../../../lib/data-cache.ts";
import {
  NOT_FOUND,
  type Rendered,
  UNAVAILABLE,
} from "../../../lib/page-status.ts";
import { categoryPath } from "../../../lib/format.ts";
import { buildPathLabel } from "../../search/_lib/facets.ts";
import type { LinkWithCategory } from "../../../lib/types.ts";
import type { RelatedCategory } from "./types.ts";
import {
  buildToolbarHref,
  OFFSET_CAP,
  PAGE_SIZE,
  parseSort,
  type Sort,
  type TagChip,
} from "./queryParams.ts";
import { applySort, applyTagFilter, computeTagChips } from "./listingShape.ts";

export interface CategoryData {
  result: BrowseResult | null;
  currentPath: string;
  page: number;
  pageLinks: LinkWithCategory[];
  pageTotal: number;
  offsetCapHit: boolean;
  sort: Sort;
  activeTag: string;
  tagChips: TagChip[];
  clearTagHref: string;
  rawCount: number;
  related: RelatedCategory[];
  error?: string;
}

interface Listing {
  result: BrowseResult;
  links: LinkWithCategory[];
  total: number;
  offsetCapHit: boolean;
  degraded: boolean;
}

interface Annotated {
  links: LinkWithCategory[];
  degraded: boolean;
}

const RELATED_CATEGORIES = 6;
const PAST_OFFSET_CAP = "past-cap";

const LISTING_CACHE_ENTRIES = 500;
const BROWSE_CACHE_ENTRIES = 2_000;
const RELATED_CACHE_ENTRIES = 5_000;
const RELATED_FRESHNESS: CacheOptions = {
  ttlMs: 30 * 60_000,
  staleMs: 6 * 3_600_000,
};

function isUnknownCategory(e: unknown): boolean {
  if (!(e instanceof DmozError)) return false;

  return e.status === Status.NotFound || e.status === Status.Invalid;
}

const LISTING_FRESHNESS: CacheOptions<Listing> = {
  ttlMs: 60_000,
  staleMs: 3_600_000,
  isAuthoritative: isUnknownCategory,
  isStorable: (listing) => !listing.degraded,
};

const BROWSE_FRESHNESS: CacheOptions<BrowseResult> = {
  ttlMs: 60_000,
  staleMs: 3_600_000,
  isAuthoritative: isUnknownCategory,
};

const listingCache = new DataCache<Listing>(LISTING_CACHE_ENTRIES);
const browseCache = new DataCache<BrowseResult>(BROWSE_CACHE_ENTRIES);

export function browsedCategory(
  client: DmozClient,
  path: string,
): Promise<BrowseResult> {
  return browseCache.cached(
    path,
    BROWSE_FRESHNESS,
    () => client.browsePath(path),
  );
}
const relatedCache = new DataCache<RelatedCategory[]>(RELATED_CACHE_ENTRIES);

function isPastOffsetCap(pageNum: number): boolean {
  return (pageNum - 1) * PAGE_SIZE > OFFSET_CAP;
}

function parsePage(raw: string | null): number {
  const parsed = parseInt(raw ?? "1", 10);

  return Number.isFinite(parsed) && parsed >= 1 ? parsed : 1;
}

function listingKey(path: string, pageNum: number): string {
  const page = isPastOffsetCap(pageNum) ? PAST_OFFSET_CAP : pageNum;

  return JSON.stringify([path, page]);
}

async function loadRelated(
  client: DmozClient,
  categoryId: number,
): Promise<RelatedCategory[]> {
  const neighbours = await client.neighbours("category", {
    categoryId,
    limit: RELATED_CATEGORIES,
  });
  if (neighbours === null) throw new Error("neighbours are still loading");

  const ids = neighbours.map((neighbour) => neighbour.categoryId);
  if (ids.length === 0) return [];

  const chains = await client.breadcrumbsByIds(ids);
  const categories = await client.getCategoriesByIds(ids);
  const subtreeLinks = new Map(
    categories.map((c) => [c.id, c.linkCountSubtreeApproved]),
  );

  return ids.filter((id) => chains.has(id)).map((id) => ({
    id,
    label: buildPathLabel(id, chains),
    href: `/category/${categoryPath(chains.get(id) ?? [])}`,
    linkCountSubtree: subtreeLinks.get(id) ?? 0,
  }));
}

async function relatedCategories(
  client: DmozClient,
  categoryId: number,
): Promise<RelatedCategory[]> {
  try {
    return await relatedCache.cached(
      String(categoryId),
      RELATED_FRESHNESS,
      () => loadRelated(client, categoryId),
    );
  } catch (e) {
    console.error("relatedCategories failed, the page goes without:", e);
    return [];
  }
}

async function annotateLinks(
  client: DmozClient,
  links: Link[],
  own: BrowseResult["category"],
): Promise<Annotated> {
  let degraded = false;
  const fallback = {
    name: own.name,
    linkCountSubtree: own.linkCountSubtreeApproved,
  };
  const filedIn = new Map([[own.id, fallback]]);
  const uniqueIds = [...new Set(links.map((l) => l.categoryId))]
    .filter((id) => id > 0 && !filedIn.has(id));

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
    const entry = filedIn.get(link.categoryId) ?? fallback;
    return {
      ...link,
      categoryName: entry.name,
      categoryLinkCountSubtree: entry.linkCountSubtree,
    };
  });

  return { links: annotated, degraded };
}

async function loadListing(
  client: DmozClient,
  path: string,
  pageNum: number,
): Promise<Listing> {
  const result = await browseCache.refreshed(
    path,
    BROWSE_FRESHNESS,
    () => client.browsePath(path),
  );
  if (isPastOffsetCap(pageNum)) {
    return {
      result,
      links: [],
      total: result.category.linkCountSubtreeApproved,
      offsetCapHit: true,
      degraded: false,
    };
  }

  const linksPage = await client.listSubtreeLinks(result.category.id, {
    offset: (pageNum - 1) * PAGE_SIZE,
    limit: PAGE_SIZE,
  });
  const annotated = await annotateLinks(
    client,
    linksPage.links,
    result.category,
  );

  return {
    result,
    links: annotated.links,
    total: linksPage.total,
    offsetCapHit: false,
    degraded: annotated.degraded,
  };
}

function emptyData(
  currentPath: string,
  sort: Sort,
  activeTag: string,
  error?: string,
): CategoryData {
  return {
    result: null,
    currentPath,
    page: 1,
    pageLinks: [],
    pageTotal: 0,
    offsetCapHit: false,
    sort,
    activeTag,
    tagChips: [],
    clearTagHref: buildToolbarHref(currentPath, 1, sort, ""),
    rawCount: 0,
    related: [],
    error,
  };
}

export async function categoryPage(
  currentPath: string,
  params: URLSearchParams,
): Promise<Rendered<CategoryData>> {
  const pageNum = parsePage(params.get("page"));
  const sort = parseSort(params.get("sort"));
  const activeTag = (params.get("tag") ?? "").trim();

  try {
    const client = getClient();
    const listing = await listingCache.cached(
      listingKey(currentPath, pageNum),
      LISTING_FRESHNESS,
      () => loadListing(client, currentPath, pageNum),
    );
    const { result, links, total, offsetCapHit } = listing;

    if (offsetCapHit) {
      return {
        data: {
          ...emptyData(currentPath, sort, activeTag),
          result,
          page: pageNum,
          pageTotal: total,
          offsetCapHit,
        },
      };
    }

    const related = pageNum === 1
      ? await relatedCategories(client, result.category.id)
      : [];

    return {
      data: {
        result,
        currentPath,
        page: pageNum,
        pageLinks: applySort(applyTagFilter(links, activeTag), sort),
        pageTotal: total,
        offsetCapHit,
        sort,
        activeTag,
        tagChips: computeTagChips(links, currentPath, pageNum, sort, activeTag),
        clearTagHref: buildToolbarHref(currentPath, pageNum, sort, ""),
        rawCount: links.length,
        related,
      },
    };
  } catch (e) {
    if (isUnknownCategory(e)) {
      return {
        data: emptyData(currentPath, sort, activeTag, "Category not found"),
        init: NOT_FOUND,
      };
    }

    console.error("Failed to browse category path:", e);
    return {
      data: emptyData(
        currentPath,
        sort,
        activeTag,
        "Directory service unavailable",
      ),
      init: UNAVAILABLE,
    };
  }
}
