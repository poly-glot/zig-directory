import { define } from "../../../utils.ts";
import { entryCategories } from "../../../lib/entry-categories.ts";
import { categoryPath } from "../../../lib/format.ts";
import { categoryAt, categoryJson, errorResponse } from "./_lib/api.ts";

async function browseRoot() {
  const { root, categories } = await entryCategories();
  const chain = root ? [root] : [];
  return {
    category: root ? categoryJson(root, "") : null,
    ancestors: [],
    children: categories.map((c) =>
      categoryJson(c, categoryPath([...chain, c]))
    ),
    totalLinksInSubtree: root?.linkCountSubtreeApproved ?? 0,
  };
}

async function browseCategory(path: string) {
  const result = await categoryAt(path);

  const chain = [...result.ancestors, result.category];
  return {
    category: categoryJson(result.category, categoryPath(chain)),
    ancestors: result.ancestors.map((a, i) =>
      categoryJson(a, categoryPath(chain.slice(0, i + 1)))
    ),
    children: result.children.map((child) =>
      categoryJson(child, categoryPath([...chain, child]))
    ),
    totalLinksInSubtree: result.category.linkCountSubtreeApproved,
  };
}

export const handler = define.handlers({
  async GET(ctx) {
    const path = (ctx.url.searchParams.get("path") ?? "").trim();
    try {
      const browsed = path === ""
        ? await browseRoot()
        : await browseCategory(path);

      return Response.json(browsed);
    } catch (e) {
      return errorResponse(e);
    }
  },
});
