import { HttpError, page } from "fresh";
import { define, NOINDEX_FOLLOW } from "../utils.ts";
import { UNAVAILABLE } from "../lib/page-status.ts";
import Eyebrow from "../components/common/Eyebrow/Eyebrow.tsx";
import styles from "./_404.module.css";

interface Data {
  status: number;
}

const UNEXPECTED = 500;

const COPY = {
  unavailable: {
    label: "Temporarily unavailable",
    heading: "The directory can't answer right now.",
    lede: "The index is busy or restarting. Nothing is lost; try again in " +
      "half a minute.",
  },
  failed: {
    label: "Something went wrong",
    heading: "We couldn't show that page.",
    lede: "The request failed on our side. Try again, or head back to the " +
      "directory.",
  },
};

export const handler = define.handlers<Data>((ctx) => {
  const status = ctx.error instanceof HttpError ? ctx.error.status : UNEXPECTED;
  if (status >= UNEXPECTED) console.error("request failed:", ctx.error);

  ctx.state.title = status === UNAVAILABLE.status
    ? COPY.unavailable.label
    : COPY.failed.label;
  ctx.state.robots = NOINDEX_FOLLOW;

  if (status === UNAVAILABLE.status) return page({ status }, UNAVAILABLE);

  return page({ status }, {
    status,
    headers: { "Cache-Control": "no-store" },
  });
});

export default define.page<typeof handler>(function ErrorPage(props) {
  const status = props.data?.status ?? UNEXPECTED;
  const copy = status === UNAVAILABLE.status ? COPY.unavailable : COPY.failed;

  return (
    <section class="section empty">
      <div class="container">
        <div class={`${styles.layout} notfound`}>
          <div class={`${styles.big} big`}>{status}</div>
          <div class={`${styles.copy} copy`}>
            <Eyebrow muted label={copy.label} />
            <h1 class="display mt-16">{copy.heading}</h1>
            <p class="lede">{copy.lede}</p>
            <div class="row mt-32">
              <a class="btn" href="/">← Back to directory</a>
            </div>
          </div>
        </div>
      </div>
    </section>
  );
});
