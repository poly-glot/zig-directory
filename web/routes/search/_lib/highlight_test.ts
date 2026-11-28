import { assertEquals } from "jsr:@std/assert@^1";
import { type ComponentChildren, Fragment, h } from "preact";
import { renderToString } from "preact-render-to-string";
import { highlight, HIGHLIGHT_TOKENS_MAX, tokensFor } from "./highlight.tsx";

function rendered(children: ComponentChildren): string {
  return renderToString(h(Fragment, null, children)).replace(
    "<mark >",
    "<mark>",
  );
}

Deno.test("highlight marks whole words of the content tokens, never stopwords inside other words", () => {
  const tokens = tokensFor("show me site about ali");
  assertEquals(tokens, ["ali"]);
  assertEquals(
    rendered(highlight("Ali's homepage from AskMen", tokens)),
    "<mark>Ali</mark>'s homepage from AskMen",
  );
  assertEquals(
    rendered(highlight("Alice in Wonderland", tokens)),
    "Alice in Wonderland",
  );
});

Deno.test("a long query never builds a highlight pattern wider than the token cap", () => {
  const longQuery = Array.from({ length: 5_000 }, (_, i) => `word${i}x`)
    .join(" ");

  assertEquals(tokensFor(longQuery).length, HIGHLIGHT_TOKENS_MAX);
});
