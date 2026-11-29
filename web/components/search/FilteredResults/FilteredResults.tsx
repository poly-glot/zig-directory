import type { Link } from "../../../lib/dmoz-client.ts";
import type {
  Chip,
  LinkCounts,
  Relaxation,
  SpellingNotice,
  Suggestion,
} from "../../../routes/search/_lib/types.ts";
import SectionHead from "../../common/SectionHead/SectionHead.tsx";
import ResultArticle from "../ResultArticle/ResultArticle.tsx";
import styles from "./FilteredResults.module.css";

interface Props {
  spelling?: SpellingNotice;
  chips: Chip[];
  plainHref: string;
  relaxations: Relaxation[];
  suggestions: Suggestion[];
  links: Link[];
  tokens: string[];
  nextHref?: string;
}

function counted(n: number, one: string, many: string) {
  return (
    <>
      <strong>{n.toLocaleString("en-US")}</strong> {n === 1 ? one : many}
    </>
  );
}

export function FilteredCount({ counts }: { counts: LinkCounts }) {
  return (
    <>
      {counted(counts.total, "link", "links")} on{" "}
      {counted(counts.sites, "site", "sites")} ·{" "}
      {counted(counts.hosts, "host", "hosts")} ·{" "}
      {counted(counts.domains, "domain", "domains")}
    </>
  );
}

const LIST = new Intl.ListFormat("en-GB", { type: "conjunction" });

function Spelling({ notice }: { notice: SpellingNotice }) {
  return (
    <p class={styles.spelling} data-spelling-notice>
      Showing results for <strong>{LIST.format(notice.corrected)}</strong>, not
      {" "}
      {LIST.format(notice.typed)}.{" "}
      <a class="under" href={notice.literalHref} rel="nofollow">
        Search for what you typed instead
      </a>
      .
    </p>
  );
}

function Targets({ chips, plainHref }: { chips: Chip[]; plainHref: string }) {
  return (
    <div class={styles.targets}>
      {chips.map((chip) => (
        <a
          key={chip.href}
          class={styles.chip}
          href={chip.href}
          rel="nofollow"
          aria-label={`Remove ${chip.label}`}
        >
          {chip.label} <span aria-hidden="true">×</span>
        </a>
      ))}
      <a class={`under ${styles.plain}`} href={plainHref} rel="nofollow">
        Search the words instead
      </a>
    </div>
  );
}

function Suggested({ suggestions }: { suggestions: Suggestion[] }) {
  return (
    <>
      {suggestions.map((suggestion) => (
        <div
          key={suggestion.heading}
          class={styles.suggested}
          data-suggestion={suggestion.heading}
        >
          <span class="micro">{suggestion.heading}</span>
          {suggestion.chips.map((chip) => (
            <a
              key={chip.href}
              class={styles.chip}
              href={chip.href}
              rel="nofollow"
            >
              {chip.label}
            </a>
          ))}
        </div>
      ))}
    </>
  );
}

function NoMatch({ relaxations }: { relaxations: Relaxation[] }) {
  return (
    <div class="banner">
      <div>
        No links match all of these.
        {relaxations.length > 0
          ? (
            <ul class={styles.relaxations}>
              {relaxations.map((r) => (
                <li key={r.href}>
                  Without “{r.label}”:{" "}
                  <a href={r.href} rel="nofollow">
                    {r.links.toLocaleString("en-US")}{" "}
                    {r.links === 1 ? "link" : "links"}
                  </a>
                </li>
              ))}
            </ul>
          )
          : null}
      </div>
    </div>
  );
}

export default function FilteredResults(
  {
    spelling,
    chips,
    plainHref,
    relaxations,
    suggestions,
    links,
    tokens,
    nextHref,
  }: Props,
) {
  return (
    <section class="section">
      <div class="container">
        <div class="mb-24">
          <SectionHead num="01" topic="Listings" title="Matching links." />
        </div>
        {spelling ? <Spelling notice={spelling} /> : null}
        <Targets chips={chips} plainHref={plainHref} />
        <Suggested suggestions={suggestions} />
        {links.length === 0
          ? <NoMatch relaxations={relaxations} />
          : (
            <div class="cards fluid">
              {links.map((l) => (
                <ResultArticle key={l.id} link={l} tokens={tokens} />
              ))}
            </div>
          )}
        {nextHref
          ? (
            <div class="mt-32">
              <a class="btn" href={nextHref} rel="nofollow">Next page</a>
            </div>
          )
          : null}
      </div>
    </section>
  );
}
