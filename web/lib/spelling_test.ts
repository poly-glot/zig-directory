import { assertEquals } from "jsr:@std/assert@^1";
import {
  createSpeller,
  editDistance,
  editLimit,
  LONG_NAME_LETTERS,
  MIN_CORRECTED_LETTERS,
} from "./spelling.ts";

const speller = createSpeller([
  { name: "pakistan", key: "country:PK" },
  { name: "pakistani", key: "country:PK" },
  { name: "islam", key: "religion:islam" },
  { name: "turkey", key: "country:TR" },
  { name: "turkish", key: "country:TR" },
  { name: "sikhism", key: "religion:sikhism" },
  { name: "jainism", key: "religion:jainism" },
  { name: "panama", key: "country:PA" },
  { name: "bahamas", key: "country:BS" },
  { name: "cuba", key: "country:CU" },
  { name: "bolivia", key: "country:BO" },
  { name: "slovakia", key: "country:SK" },
  { name: "slovenia", key: "country:SI" },
]);

Deno.test("a transposition is one edit, an insertion, deletion or substitution is one each", () => {
  assertEquals(editDistance("islam", "islma", 2), 1);
  assertEquals(editDistance("islam", "islem", 2), 1);
  assertEquals(editDistance("islam", "isam", 2), 1);
  assertEquals(editDistance("islam", "islaam", 2), 1);
  assertEquals(editDistance("islam", "islam", 2), 0);
  assertEquals(editDistance("ca", "abc", 3), 3);
});

Deno.test("a distance beyond the limit is reported as limit plus one", () => {
  assertEquals(editDistance("pakistan", "pakiztn", 1), 2);
  assertEquals(editDistance("pakistan", "india", 2), 3);
  assertEquals(editDistance("islam", "islamabad", 2), 3);
});

Deno.test("the edit limit grows with the length of the word", () => {
  assertEquals(editLimit(MIN_CORRECTED_LETTERS - 1), 0);
  assertEquals(editLimit(MIN_CORRECTED_LETTERS), 1);
  assertEquals(editLimit(LONG_NAME_LETTERS - 1), 1);
  assertEquals(editLimit(LONG_NAME_LETTERS), 2);
});

Deno.test("a word within the limit of exactly one name is corrected to it", () => {
  assertEquals(speller.correct("pakiztan"), "pakistan");
  assertEquals(speller.correct("islem"), "islam");
  assertEquals(speller.correct("islma"), "islam");
  assertEquals(speller.correct("turkei"), "turkey");
});

Deno.test("an exact name is never corrected, even when another name is one edit away", () => {
  assertEquals(speller.correct("turkey"), undefined);
  assertEquals(speller.correct("pakistan"), undefined);
  assertEquals(speller.correct("pakistani"), undefined);
});

Deno.test("a word under the minimum length is left alone", () => {
  assertEquals(speller.correct("cuab"), undefined);
  assertEquals(speller.correct("cbua"), undefined);
});

Deno.test("five to seven letters allow one edit and eight or more allow two", () => {
  assertEquals(speller.correct("islaam"), "islam");
  assertEquals(speller.correct("isllaamm"), undefined);
  assertEquals(speller.correct("panaama"), "panama");
  assertEquals(speller.correct("pnaaama"), undefined);
  assertEquals(speller.correct("pakstaan"), "pakistan");
  assertEquals(speller.correct("pkistaan"), "pakistan");
  assertEquals(speller.correct("pkstaan"), undefined);
});

Deno.test("two different names at the same distance leave the word as typed", () => {
  assertEquals(speller.correct("slovania"), undefined);
  assertEquals(speller.correct("slovakia"), undefined);
  assertEquals(speller.correct("slovakja"), "slovakia");
});

Deno.test("two names for the same thing at the same distance are not a tie", () => {
  assertEquals(speller.correct("pakistany"), "pakistan");
});

Deno.test("a misspelt name is found among others that share its first letters", () => {
  assertEquals(speller.correct("bahamaz"), "bahamas");
  assertEquals(speller.correct("sikhizm"), "sikhism");
  assertEquals(speller.correct("jainizm"), "jainism");
});

Deno.test("a name of another length is found within the limit and not beyond it", () => {
  assertEquals(speller.correct("boliviaa"), "bolivia");
  assertEquals(speller.correct("bliva"), undefined);
});
