import { assertEquals } from "jsr:@std/assert@^1";
import type { NameMatch } from "../../../lib/dmoz-client.ts";
import { queryVocabulary } from "../../../lib/entities.ts";
import {
  recognise,
  recogniseTolerantly,
  type Target,
  typedTargets,
} from "./targets.ts";

const vocabulary = await queryVocabulary();
const ARTS = 3;
const CHILI = 4;

function known(entries: Record<string, Partial<NameMatch>>) {
  return new Map(
    Object.entries(entries).map(([phrase, match]) => [phrase, {
      categoryId: 0,
      namesSomeone: false,
      ...match,
    }]),
  );
}

const names = known({
  art: { categoryId: ARTS },
  chili: { categoryId: CHILI },
});

function tolerant(query: string) {
  return recogniseTolerantly(
    typedTargets(query, vocabulary, true),
    vocabulary,
    names,
  );
}

function literal(query: string) {
  const typed = typedTargets(query, vocabulary);
  return recognise(typed.text, typed.targets, vocabulary, names);
}

function country(value: string): Target {
  return { kind: "country", value };
}

function religion(value: Target["value"]): Target {
  return { kind: "religion", value };
}

Deno.test("the owner's question with two misspelt names is understood as Arts, Pakistan and Islam", () => {
  const typed = "show me links in art category under pakiztan for islem";
  const spelt = "show me links in art category under pakistan for islam";

  assertEquals(tolerant(typed).targets, literal(spelt).targets);
  assertEquals(tolerant(typed), {
    targets: [
      { kind: "category", value: "", categoryId: ARTS },
      country("PK"),
      religion("islam"),
    ],
    words: [],
    corrections: [
      { from: "pakiztan", to: "pakistan", cued: true },
      { from: "islem", to: "islam", cued: false },
    ],
  });
  assertEquals(literal(typed).words, ["pakiztan", "islem"]);
});

Deno.test("two misspelt names with nothing else in the question are understood", () => {
  assertEquals(tolerant("pakiztan islem").targets, [
    country("PK"),
    religion("islam"),
  ]);
});

const MUST_STAY_AS_TYPED = [
  "chill music",
  "chill out music",
  "indie music",
  "indie films from the nineties",
  "tips in indie music",
  "best chill playlists",
  "slam poetry",
  "spin class near me",
  "samba dance lessons",
  "cube puzzles",
  "trench coats",
  "walsh family history",
  "dominion voting systems",
  "sedan cars for sale",
  "inland empire news",
  "granada television archive",
  "muslin fabric suppliers",
  "whales in the pacific",
  "wages in the trade",
  "greed and money",
  "finish carpentry",
  "vanish into thin air",
  "tiger conservation",
  "stain removal guides",
  "roman history",
  "polished stone",
  "benign tumours",
  "begin again",
  "iron ore in iron",
  "links in iron",
  "pakistani cricket",
  "turkey recipes",
  "india travel",
  "chile wine",
  "jersey shore",
  "show me links in art category",
  "poets from pakistan",
  "pakiztan",
  "pakiztan cricket",
  "cbua",
  "chilly",
  "ordinary words about nothing at all",
];

Deno.test("an ordinary query keeps its meaning whether or not a word sits one edit from a name", () => {
  for (const query of MUST_STAY_AS_TYPED) {
    assertEquals(tolerant(query), literal(query), query);
  }
});

const COUNTRY_TYPOS: Array<[string, string]> = [
  ["pakiztan", "PK"],
  ["pakistna", "PK"],
  ["pakisthan", "PK"],
  ["itally", "IT"],
  ["gremany", "DE"],
  ["germnay", "DE"],
  ["fraance", "FR"],
  ["indai", "IN"],
  ["bangaldesh", "BD"],
  ["afganistan", "AF"],
  ["egpyt", "EG"],
  ["swedan", "SE"],
  ["norwey", "NO"],
  ["austrailia", "AU"],
  ["brazl", "BR"],
  ["indonesai", "ID"],
  ["malaysai", "MY"],
  ["singapor", "SG"],
  ["phillipines", "PH"],
  ["polnad", "PL"],
  ["portugl", "PT"],
  ["argentia", "AR"],
  ["pakistany", "PK"],
  ["iranain", "IR"],
];

const RELIGION_TYPOS: Array<[string, string]> = [
  ["islem", "islam"],
  ["islmic", "islam"],
  ["muslem", "islam"],
  ["cristian", "christianity"],
  ["christianty", "christianity"],
  ["budhism", "buddhism"],
  ["hinduim", "hinduism"],
  ["jewsh", "judaism"],
  ["sihkism", "sikhism"],
  ["taiosm", "taoism"],
];

Deno.test("a misspelt country after a cue is corrected to the country", () => {
  for (const [typo, code] of COUNTRY_TYPOS) {
    assertEquals(tolerant(`links in ${typo}`).targets, [country(code)], typo);
  }
});

Deno.test("a misspelt religion after a cue is corrected to the religion", () => {
  for (const [typo, value] of RELIGION_TYPOS) {
    assertEquals(tolerant(`links in ${typo}`).targets, [religion(value)], typo);
  }
});

Deno.test("a misspelt nationality, a multi-word name and a role are corrected", () => {
  assertEquals(tolerant("links from pakistany").targets, [country("PK")]);
  assertEquals(tolerant("links in untied states").targets, [country("US")]);
  assertEquals(tolerant("links in sri lanca").targets, [country("LK")]);
  assertEquals(tolerant("links in south afrika").targets, [country("ZA")]);
  assertEquals(tolerant("polititians from pakistan").targets, [
    country("PK"),
    { kind: "role", value: "politicians" },
  ]);
});

Deno.test("a misspelt operator value is corrected, an unknown one still explains itself", () => {
  assertEquals(tolerant("country:pakiztan").targets, [country("PK")]);
  assertEquals(tolerant("religion:islem").targets, [religion("islam")]);
  assertEquals(tolerant("role:polititians").targets, [
    { kind: "role", value: "politicians" },
  ]);
  assertEquals(
    typedTargets("country:atlantis", vocabulary, true).error,
    "Nothing matches country:atlantis. It takes a country, such as country:pk",
  );
});

Deno.test("a category the backend matched exactly wins over a country one edit away", () => {
  assertEquals(tolerant("links in chili").targets, [
    { kind: "category", value: "", categoryId: CHILI },
  ]);
  assertEquals(tolerant("links in chili").corrections, undefined);
});

Deno.test("a name that is a second country is not corrected into a conflict", () => {
  assertEquals(tolerant("links in india and pakiztan").targets, [
    country("IN"),
  ]);
});

Deno.test("a word equally close to two countries is left as typed", () => {
  assertEquals(tolerant("links in polland"), literal("links in polland"));
});

Deno.test("a question that says nothing was corrected carries no corrections", () => {
  assertEquals(tolerant("links in pakistan").corrections, undefined);
  assertEquals(literal("pakiztan islem").corrections, undefined);
});

Deno.test("a word one edit from a name, away from a cue and beside free words, stays a word", () => {
  assertEquals(tolerant("pakiztan recipes").words, ["pakiztan", "recipes"]);
  assertEquals(tolerant("recipes from itally pizza").targets, []);
  assertEquals(tolerant("recipes from itally").targets, [country("IT")]);
});
