import { define } from "../../../utils.ts";
import {
  SEARCH_QUERY_MAX_CHARS,
  type SearchScope,
} from "../../../lib/dmoz-client.ts";
import { categoryPath } from "../../../lib/format.ts";
import { rankedSearch } from "../../search/_lib/searchPage.ts";
import {
  badRequest,
  categoryJson,
  errorResponse,
  linkJson,
  PAGE_SIZE_MESSAGE,
  pageSize,
} from "./_lib/api.ts";

const MIN_QUERY_LENGTH = 2;
const MATCHED_FIELD = ["title", "url", "description", "semantic"] as const;

function parseScope(raw: string | null): SearchScope {
  if (raw === "links" || raw === "categories") return raw;
  return "both";
}

export const handler = define.handlers({
  async GET(ctx) {
    const { searchParams } = ctx.url;
    const query = (searchParams.get("q") ?? "").trim();
    if (query.length < MIN_QUERY_LENGTH) {
      return badRequest(`q must be at least ${MIN_QUERY_LENGTH} characters`);
    }
    if (query.length > SEARCH_QUERY_MAX_CHARS) {
      return badRequest(
        `q must be at most ${SEARCH_QUERY_MAX_CHARS} characters`,
      );
    }
    const limit = pageSize(searchParams.get("limit"));
    if (limit === undefined) return badRequest(PAGE_SIZE_MESSAGE);

    try {
      const scope = parseScope(searchParams.get("scope"));
      const { found, serverTiming } = await rankedSearch(query, {
        limit,
        scope,
      });
      const { rawResults: result, chains } = found;

      return Response.json({
        query,
        categories: result.categories.map((c) =>
          categoryJson(c, categoryPath(chains.get(c.id) ?? []))
        ),
        links: result.links.map((l) => ({
          ...linkJson(l),
          categoryPath: categoryPath(chains.get(l.categoryId) ?? []),
          matchedField: MATCHED_FIELD[l.matchField] ?? "title",
          site: l.site,
          moreFromSite: l.moreFromSite,
        })),
      }, serverTiming ? { headers: { "Server-Timing": serverTiming } } : {});
    } catch (e) {
      return errorResponse(e);
    }
  },
});
