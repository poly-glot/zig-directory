import { page } from "fresh";
import { define, NOINDEX_FOLLOW } from "../../utils.ts";
import Crumbs from "../../components/common/Crumbs/Crumbs.tsx";
import { formatCategoryName, pad2, pageCount } from "../../lib/format.ts";
import RelatedCategories from "../../components/category/RelatedCategories/RelatedCategories.tsx";
import CatHero from "../../components/category/CatHero/CatHero.tsx";
import SubcategoriesList from "../../components/category/SubcategoriesList/SubcategoriesList.tsx";
import ListingsSection from "../../components/category/ListingsSection/ListingsSection.tsx";
import EmptyState from "../../components/category/EmptyState/EmptyState.tsx";
import {
  ErrorBanner,
  OffsetCapBanner,
} from "../../components/category/Banners/Banners.tsx";
import styles from "./[...path].module.css";
import { type CategoryData, categoryPage } from "./_lib/categoryPage.ts";
import { MAX_PAGES, PAGE_SIZE } from "./_lib/queryParams.ts";

export const handler = define.handlers<CategoryData>({
  async GET(ctx) {
    const { data, init } = await categoryPage(
      ctx.params.path,
      ctx.url.searchParams,
    );
    const category = data.result?.category;

    ctx.state.title = category?.name ?? data.error;
    if (category?.description) ctx.state.description = category.description;
    if (data.sort !== "relevance" || data.activeTag) {
      ctx.state.robots = NOINDEX_FOLLOW;
    }

    return page(data, init);
  },
});

export default define.page<typeof handler>(function CategoryPage(props) {
  const {
    result,
    currentPath,
    page: pageNum,
    pageLinks,
    pageTotal,
    offsetCapHit,
    sort,
    activeTag,
    tagChips,
    clearTagHref,
    rawCount,
    related,
    error,
  } = props.data;
  const category = result?.category;
  const ancestors = result?.ancestors ?? [];
  const children = result?.children ?? [];

  const totalPages = pageCount(pageTotal, PAGE_SIZE, MAX_PAGES);
  const showListings = !offsetCapHit && rawCount > 0;
  const isEmpty = Boolean(category) && !error && !offsetCapHit &&
    children.length === 0 && rawCount === 0;
  const sectionsBeforeRelated = Number(children.length > 0) +
    Number(showListings);

  return (
    <>
      <div class={`container ${styles.page} ${isEmpty ? styles.flush : ""}`}>
        {category
          ? (() => {
            // Skip the canonical "Top" root — it isn't a navigable page;
            // `Directory` already represents the index root.
            const visible = ancestors[0]?.slug === "top"
              ? ancestors.slice(1)
              : ancestors;
            return (
              <Crumbs
                crumbs={visible.map((a, i) => ({
                  name: formatCategoryName(a.name),
                  href: `/category/${
                    visible.slice(0, i + 1).map((x) => x.slug || String(x.id))
                      .join("/")
                  }`,
                }))}
                title={formatCategoryName(category.name)}
              />
            );
          })()
          : null}
        {error ? <ErrorBanner message={error} /> : null}
        {category
          ? (
            <CatHero
              category={category}
              ancestors={ancestors}
              childrenCount={children.length}
            />
          )
          : null}
        {offsetCapHit ? <OffsetCapBanner maxPages={MAX_PAGES} /> : null}
      </div>

      {children.length > 0
        ? <SubcategoriesList items={children} currentPath={currentPath} />
        : null}

      {showListings
        ? (
          <ListingsSection
            pageLinks={pageLinks}
            page={pageNum}
            pageTotal={pageTotal}
            totalPages={totalPages}
            currentPath={currentPath}
            hasSubcategories={children.length > 0}
            sort={sort}
            activeTag={activeTag}
            tagChips={tagChips}
            clearTagHref={clearTagHref}
            rawCount={rawCount}
          />
        )
        : null}

      {related.length > 0
        ? (
          <RelatedCategories
            items={related}
            num={pad2(sectionsBeforeRelated + 1)}
          />
        )
        : null}

      {isEmpty ? <EmptyState /> : null}
    </>
  );
});
