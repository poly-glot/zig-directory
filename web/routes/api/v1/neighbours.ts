import { define } from "../../../utils.ts";
import {
  type DmozClient,
  getClient,
  MAX_ENTITY_NAME_BYTES,
  type Neighbour,
  type NeighbourKind,
  NEIGHBOURS_MAX,
} from "../../../lib/dmoz-client.ts";
import { categoryPath } from "../../../lib/format.ts";
import {
  badRequest,
  cachedAnswer,
  categoryAt,
  categoryJson,
  errorResponse,
  NEIGHBOURS_ANSWER,
  StillLoading,
} from "./_lib/api.ts";

type NamedNeighbourKind = Exclude<NeighbourKind, "category">;

const KINDS: readonly NeighbourKind[] = ["site", "category", "entity"];
const HOST_SUFFIX = /^[a-z0-9-]+(\.[a-z0-9-]+)+$/;
const DEFAULT_LIMIT = 10;
const MAX_HOST_BYTES = 64;

function limitOf(raw: string | null): number | undefined {
  if (raw === null || raw === "") return DEFAULT_LIMIT;
  const n = Number(raw);
  return Number.isInteger(n) && n >= 1 && n <= NEIGHBOURS_MAX ? n : undefined;
}

async function categoriesJson(client: DmozClient, neighbours: Neighbour[]) {
  const ids = neighbours.map((neighbour) => neighbour.categoryId);
  if (ids.length === 0) return [];

  const chains = await client.breadcrumbsByIds(ids);
  const categories = new Map(
    (await client.getCategoriesByIds(ids)).map((c) => [c.id, c]),
  );

  return neighbours.flatMap((neighbour) => {
    const category = categories.get(neighbour.categoryId);
    const chain = chains.get(neighbour.categoryId);
    if (!category || !chain) return [];
    return {
      ...categoryJson(category, categoryPath(chain)),
      sameName: neighbour.shared === 1,
    };
  });
}

async function categoryNeighbours(path: string, limit: number) {
  const client = getClient();
  const browsed = await categoryAt(path);
  const neighbours = await client.neighbours("category", {
    categoryId: browsed.category.id,
    limit,
  });
  if (!neighbours) throw new StillLoading();

  return await categoriesJson(client, neighbours);
}

async function namedNeighbours(
  kind: NamedNeighbourKind,
  name: string,
  limit: number,
) {
  const neighbours = await getClient().neighbours(kind, { name, limit });
  if (!neighbours) throw new StillLoading();

  return neighbours.map((neighbour) => ({
    name: neighbour.label,
    shared: neighbour.shared,
  }));
}

export const handler = define.handlers({
  async GET(ctx) {
    const params = ctx.url.searchParams;
    const kind = KINDS.find((known) => known === params.get("kind"));
    const of = (params.get("of") ?? "").trim();
    const limit = limitOf(params.get("limit"));

    if (!kind) return badRequest(`kind must be one of ${KINDS}`);
    if (of === "") return badRequest("of names what to find neighbours of");
    if (limit === undefined) {
      return badRequest(`limit must be 1 to ${NEIGHBOURS_MAX}`);
    }

    const name = kind === "site" ? of.toLowerCase() : of;
    const bytes = new TextEncoder().encode(name).length;
    if (
      kind === "site" && (bytes > MAX_HOST_BYTES || !HOST_SUFFIX.test(name))
    ) {
      return badRequest("of must be a domain such as imdb.com");
    }
    if (kind === "entity" && bytes > MAX_ENTITY_NAME_BYTES) {
      return badRequest(`of must be at most ${MAX_ENTITY_NAME_BYTES} bytes`);
    }

    try {
      const neighbours = await cachedAnswer<unknown[]>(
        ["neighbours", kind, name, limit],
        NEIGHBOURS_ANSWER,
        () =>
          kind === "category"
            ? categoryNeighbours(of, limit)
            : namedNeighbours(kind, name, limit),
      );

      return Response.json({ kind, of, neighbours });
    } catch (e) {
      return errorResponse(e);
    }
  },
});
