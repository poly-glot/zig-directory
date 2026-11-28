import { assertEquals } from "jsr:@std/assert@^1";
import { renderToString } from "preact-render-to-string";
import { highlight } from "./highlight.tsx";

Deno.test("an ampersand beside a highlighted word is escaped once", () => {
  const title = highlight("Ragtime & Jazz", ["ragtime"]);

  assertEquals(
    renderToString(<div>{title}</div>).replace("<mark >", "<mark>"),
    "<div><mark>Ragtime</mark> &amp; Jazz</div>",
  );
});
