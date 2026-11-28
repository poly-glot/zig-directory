import { isTooBroad } from "../../../lib/dmoz-client.ts";

const TOO_BROAD_MESSAGE =
  "Narrow your search: a word in it matches too many links to rank. " +
  "Try rarer words, or add a category or a country.";

export function searchFailureMessage(e: unknown): string {
  if (isTooBroad(e)) return TOO_BROAD_MESSAGE;

  console.error("Search failed:", e);
  return "Search unavailable";
}
