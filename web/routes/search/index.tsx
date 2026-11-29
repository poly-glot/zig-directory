import { page } from "fresh";
import { define, NOINDEX_FOLLOW } from "../../utils.ts";
import { tokensFor } from "./_lib/highlight.tsx";
import { type SearchData, searchPage } from "./_lib/searchPage.ts";
import Hero from "../../components/search/Hero/Hero.tsx";
import ResultsBody from "../../components/search/ResultsBody/ResultsBody.tsx";
import FilteredResults, {
  FilteredCount,
} from "../../components/search/FilteredResults/FilteredResults.tsx";

export const handler = define.handlers<SearchData>({
  async GET(ctx) {
    const { data, init } = await searchPage(ctx.url.searchParams);

    ctx.state.title = data.query ? `Search: ${data.query}` : "Search";
    ctx.state.robots = NOINDEX_FOLLOW;

    return page(data, init);
  },
});

export default define.page<typeof handler>(function SearchPage(props) {
  const {
    query,
    rawResults,
    filteredLinks,
    facets,
    sort,
    categoryPaths,
    error,
    filtered,
  } = props.data;

  if (filtered) {
    return (
      <>
        <Hero
          query={query}
          summary={<FilteredCount counts={filtered.counts} />}
        />
        <FilteredResults
          spelling={filtered.spelling}
          chips={filtered.chips}
          plainHref={filtered.plainHref}
          relaxations={filtered.relaxations}
          suggestions={filtered.suggestions}
          links={filtered.links}
          tokens={filtered.words}
          nextHref={filtered.nextHref}
        />
      </>
    );
  }

  const cats = rawResults.categories ?? [];
  const allLinks = rawResults.links ?? [];
  const tokens = tokensFor(query);
  const hasQuery = query.length > 0;
  const hasFilters = facets.hasCategoryFilter || facets.hasYearFilter;
  const activeCat = facets.categories.find((c) => c.active)?.id ?? 0;
  const activeYear = facets.years.find((y) => y.active)?.year ?? 0;
  // SEARCH_LIMIT mirrors `client.search(q, 50)` above. When either side
  // hits the cap, there are likely more matches the server didn't return.
  const SEARCH_LIMIT = 50;
  const capped = cats.length >= SEARCH_LIMIT ||
    allLinks.length >= SEARCH_LIMIT;

  return (
    <>
      <Hero
        query={query}
        categoryCount={cats.length}
        linkCount={allLinks.length}
        filteredCount={filteredLinks.length}
        hasFilters={hasFilters}
        capped={capped}
      />

      <ResultsBody
        query={query}
        rawCats={cats}
        allLinks={allLinks}
        filteredLinks={filteredLinks}
        tokens={tokens}
        sort={sort}
        activeCat={activeCat}
        activeYear={activeYear}
        facets={facets}
        hasQuery={hasQuery}
        categoryPaths={categoryPaths}
        error={error}
      />
    </>
  );
});
