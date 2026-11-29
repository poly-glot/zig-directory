import { assertEquals } from "jsr:@std/assert@^1";
import type { Category } from "./dmoz-client.ts";
import { notFoundSuggestionsLoader } from "./not-found-data.ts";

const ARTS = { id: 2, name: "Arts" } as Category;

function listerThat(answer: () => Promise<Category[]>) {
  const lister = {
    calls: 0,
    listRootCategories() {
      lister.calls++;

      return answer();
    },
  };

  return lister;
}

Deno.test("a second 404 does not reach the backend", async () => {
  const suggestions = notFoundSuggestionsLoader();
  const lister = listerThat(() => Promise.resolve([ARTS]));

  assertEquals(await suggestions(lister), [ARTS]);
  assertEquals(await suggestions(lister), [ARTS]);
  assertEquals(lister.calls, 1);
});

Deno.test("with the backend down and nothing cached the page gets no suggestions", async () => {
  const suggestions = notFoundSuggestionsLoader();
  const originalError = console.error;
  console.error = () => {};
  try {
    const down = listerThat(() => Promise.reject(new Error("backend down")));

    assertEquals(await suggestions(down), []);
  } finally {
    console.error = originalError;
  }
});
