import { assertEquals } from "jsr:@std/assert@^1";
import { decodeHtmlEntities } from "./buffer.ts";
import { countInWords, listingsLede } from "./format.ts";

Deno.test("the listings lede counts editor-approved links", () => {
  assertEquals(
    listingsLede(2, 50, 1234, 50),
    "Showing 51–100 of 1,234 editor-approved links.",
  );
});

Deno.test("a count is spelled out up to twenty and written in digits beyond", () => {
  assertEquals(countInWords(13), "Thirteen");
  assertEquals(countInWords(16), "Sixteen");
  assertEquals(countInWords(21), "21");
});

Deno.test("stored HTML entities are decoded once", () => {
  assertEquals(
    decodeHtmlEntities("Ragtime &amp; Jazz &lt;live&gt;"),
    "Ragtime & Jazz <live>",
  );
  assertEquals(decodeHtmlEntities("&amp;amp;"), "&amp;");
  assertEquals(decodeHtmlEntities("AT&T"), "AT&T");
});
