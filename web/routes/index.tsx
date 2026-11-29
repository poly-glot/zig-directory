import { page } from "fresh";
import { define } from "../utils.ts";
import { type HomeData, homePage } from "../lib/home-data.ts";
import HomeHero from "../components/home/HomeHero/HomeHero.tsx";
import HomeCategoriesSection from "../components/home/HomeCategoriesSection/HomeCategoriesSection.tsx";
import HomeRecentSection from "../components/home/HomeRecentSection/HomeRecentSection.tsx";
import HomeStatsSection from "../components/home/HomeStatsSection/HomeStatsSection.tsx";
import HomeContributeSection from "../components/home/HomeContributeSection/HomeContributeSection.tsx";

export const handler = define.handlers<HomeData>({
  async GET() {
    const { data, init } = await homePage();

    return page(data, init);
  },
});

export default define.page<typeof handler>(function HomePage(props) {
  const { categories, featuredLinks, dbStats, error } = props.data;
  const totalLinks = dbStats?.linkCount ?? 0;
  return (
    <>
      <HomeHero dbStats={dbStats} error={error} />
      <HomeCategoriesSection categories={categories} />
      <HomeRecentSection
        featuredLinks={featuredLinks}
        totalLinks={totalLinks}
      />
      {dbStats ? <HomeStatsSection dbStats={dbStats} /> : null}
      <HomeContributeSection />
    </>
  );
});
