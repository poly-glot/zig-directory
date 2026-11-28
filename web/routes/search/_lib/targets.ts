import {
  type LinkQuery,
  MATCH_NAME_MAX_BYTES,
  MATCH_NAMES_MAX,
  type NameMatch,
  type NeighbourKind,
} from "../../../lib/dmoz-client.ts";
import type { Religion } from "../../../lib/dmoz-protocol.gen.ts";
import type { QueryVocabulary } from "../../../lib/entities.ts";
import { MAX_SPELLED_WORDS } from "../../../lib/spelling.ts";
import { searchHref } from "./queryParams.ts";
import { correctRole, ROLE_CUES, roleCategories, roleOf } from "./roles.ts";
import type { Chip } from "./types.ts";

type TargetKind =
  | "site"
  | "country"
  | "category"
  | "religion"
  | "name"
  | "role";

export interface Target {
  kind: TargetKind;
  value: string;
  categoryId?: number;
}

export interface Correction {
  from: string;
  to: string;
  cued: boolean;
}

export interface Understanding {
  targets: Target[];
  words: string[];
  corrections?: Correction[];
  error?: string;
}

type SpellingMode = "off" | "cued" | "any";

interface Corrected {
  target: Target;
  length: number;
  correction: Correction;
}

interface Constraint {
  label: string;
  targets: Target[];
  words: string[];
}

interface Typed {
  targets: Target[];
  text: string;
  corrections?: Correction[];
  error?: string;
}

interface NeighbourRule {
  heading: string;
  kind: NeighbourKind;
}

export interface NeighbourAsk extends NeighbourRule {
  target: Target;
}

interface KindRule {
  operator: string;
  single: boolean;
  noun: string;
  example: string;
  neighbours?: NeighbourRule;
  cues?: ReadonlySet<string>;
  normalise(raw: string, vocabulary: QueryVocabulary): string | undefined;
  correct?(raw: string, vocabulary: QueryVocabulary): string | undefined;
  label(target: Target, categoryLabel: string): string;
}

const HOST_SUFFIX = /^[a-z0-9-]+(\.[a-z0-9-]+)*$/;
const DOMAIN = /^[a-z0-9-]+(\.[a-z0-9-]+)*\.[a-z]{2,}$/;
const COUNTRY_CODE = /^[a-z]{2}$/i;
const EDGE_DOTS = /^\.+|\.+$/g;
const EDGE_SLASHES = /^\/+|\/+$/g;
const EDGE_PUNCTUATION = /^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu;
const POSSESSIVE = /['’]s$/;
const QUOTES = /^"|"$/g;
const MAX_HOST_BYTES = 64;
const MAX_NAME_WORDS = 4;
const MAX_PLACE_WORDS = 8;
const MIN_UNCUED_TARGETS = 2;
const REGION = new Intl.DisplayNames(["en"], { type: "region" });

const STOPWORDS = new Set(
  "a about all alongside an and any are as at be by can categories category count do does everything find for from get give how i in inside into is it link links list many me my number of on or page pages please section show site sites some subdomain subdomains that the there these this those to under website websites what where which who with within"
    .split(" "),
);
const NEIGHBOUR_CUES = new Set(
  "alternative alternatives like named organisation organisations organization organizations people related similar"
    .split(" "),
);
const PERSON_CUES = new Set([...NEIGHBOUR_CUES, ...ROLE_CUES]);
const CUE_BEFORE = new Set(["in", "under", "within", "inside", "into"]);
const CUE_AFTER = new Set(["category", "categories", "section"]);
const SPELLING_CUE_BEFORE = new Set([...CUE_BEFORE, "from"]);

function isHostSuffix(site: string): boolean {
  return site.length <= MAX_HOST_BYTES && HOST_SUFFIX.test(site);
}

export function capitalised(words: string): string {
  return words.replace(
    /(^|\s)(\p{L})/gu,
    (_, gap, first) => gap + first.toUpperCase(),
  );
}

const KINDS: Record<TargetKind, KindRule> = {
  site: {
    operator: "site",
    single: true,
    noun: "domain",
    example: "site:tripod.com",
    neighbours: { heading: "Similar sites", kind: "site" },
    cues: NEIGHBOUR_CUES,
    normalise: (raw) => {
      const site = raw.toLowerCase().replace(EDGE_DOTS, "");
      return isHostSuffix(site) ? site : undefined;
    },
    label: (target) => `On ${target.value}`,
  },
  country: {
    operator: "country",
    single: true,
    noun: "country",
    example: "country:pk",
    normalise: (raw, vocabulary) =>
      COUNTRY_CODE.test(raw) ? raw.toUpperCase() : vocabulary.countryOf(raw),
    correct: (raw, vocabulary) => vocabulary.correct(raw),
    label: (target) => `Tied to ${REGION.of(target.value) ?? target.value}`,
  },
  category: {
    operator: "in",
    single: true,
    noun: "category path",
    example: "in:arts/literature",
    neighbours: { heading: "Related categories", kind: "category" },
    cues: NEIGHBOUR_CUES,
    normalise: (raw) =>
      raw.toLowerCase().replace(EDGE_SLASHES, "") || undefined,
    label: (_, categoryLabel) => `In ${categoryLabel}`,
  },
  religion: {
    operator: "religion",
    single: false,
    noun: "religion",
    example: "religion:islam",
    normalise: (raw, vocabulary) => vocabulary.religionOf(raw),
    correct: (raw, vocabulary) => vocabulary.correct(raw),
    label: (target) => `About ${capitalised(target.value)}`,
  },
  name: {
    operator: "name",
    single: true,
    noun: "person or organisation",
    example: 'name:"moniza alvi"',
    neighbours: { heading: "Named alongside", kind: "entity" },
    cues: PERSON_CUES,
    normalise: (raw) => raw.trim() || undefined,
    label: (target) => `Naming ${capitalised(target.value)}`,
  },
  role: {
    operator: "role",
    single: true,
    noun: "kind of person",
    example: "role:politicians",
    normalise: (raw) => roleOf(raw),
    correct: (raw) => correctRole(raw.toLowerCase()),
    label: (target) => `People filed as ${capitalised(target.value)}`,
  },
};

const KIND_OF_OPERATOR = new Map(
  (Object.entries(KINDS) as Array<[TargetKind, KindRule]>).map((
    [kind, rule],
  ) => [rule.operator, kind]),
);
const OPERATOR = new RegExp(
  `(?<=^|\\s)(${[...KIND_OF_OPERATOR.keys()].join("|")}):("[^"]*"|\\S*)`,
  "gi",
);

export function unmatched(kind: TargetKind, raw: string): string {
  const rule = KINDS[kind];
  return `Nothing matches ${rule.operator}:${raw}. It takes a ${rule.noun}, such as ${rule.example}`;
}

function targetLabel(target: Target, categoryLabel = ""): string {
  return KINDS[target.kind].label(target, categoryLabel);
}

function typedValue(
  kind: TargetKind,
  raw: string,
  vocabulary: QueryVocabulary,
  tolerant: boolean,
): { value: string; correction?: Correction } | undefined {
  const rule = KINDS[kind];
  const value = rule.normalise(raw, vocabulary);
  if (value !== undefined) return { value };
  if (!tolerant) return undefined;

  const name = rule.correct?.(raw, vocabulary);
  const corrected = name === undefined
    ? undefined
    : rule.normalise(name, vocabulary);
  if (name === undefined || corrected === undefined) return undefined;

  return { value: corrected, correction: { from: raw, to: name, cued: true } };
}

export function typedTargets(
  query: string,
  vocabulary: QueryVocabulary,
  tolerant = false,
): Typed {
  const targets: Target[] = [];
  const corrections: Correction[] = [];
  for (const [, operator, quoted] of query.matchAll(OPERATOR)) {
    const kind = KIND_OF_OPERATOR.get(operator.toLowerCase())!;
    const raw = quoted.replace(QUOTES, "");
    const typed = typedValue(kind, raw, vocabulary, tolerant);
    if (!typed) return { targets, text: query, error: unmatched(kind, raw) };

    targets.push({ kind, value: typed.value });
    if (typed.correction) corrections.push(typed.correction);
  }

  const text = query.replace(OPERATOR, " ");
  return corrections.length > 0
    ? { targets, text, corrections }
    : { targets, text };
}

function wordsOf(text: string): string[] {
  return text.split(/\s+/)
    .map((word) =>
      word.replace(EDGE_PUNCTUATION, "").replace(POSSESSIVE, "").toLowerCase()
    )
    .filter(Boolean);
}

function isContentWord(word: string): boolean {
  return word.length > 1 && !STOPWORDS.has(word);
}

export function contentWords(text: string): string[] {
  return [...new Set(wordsOf(text).filter(isContentWord))];
}

export function rankedQuery(text: string): string {
  const words = contentWords(text);
  return words.length > 0 ? words.join(" ") : text;
}

function cued(
  words: readonly string[],
  start: number,
  end: number,
  cuesBefore: ReadonlySet<string> = CUE_BEFORE,
): boolean {
  const before = words[start - 1] === "the"
    ? words[start - 2]
    : words[start - 1];
  return cuesBefore.has(before ?? "") || CUE_AFTER.has(words[end] ?? "");
}

function nameShaped(phrase: readonly string[]): boolean {
  return !STOPWORDS.has(phrase[0]) && !STOPWORDS.has(phrase.at(-1)!) &&
    !phrase.some((word) => DOMAIN.test(word));
}

function distinctive(
  phrase: readonly string[],
  vocabulary: QueryVocabulary,
): boolean {
  return phrase.length > 1 &&
    phrase.some((word) => !vocabulary.isCommon(word));
}

export function namePhrases(
  text: string,
  vocabulary: QueryVocabulary,
): string[] {
  const words = wordsOf(text);
  const encoder = new TextEncoder();
  const phrases = new Set<string>();
  for (let length = 1; length <= MAX_NAME_WORDS; length++) {
    for (let start = 0; start + length <= words.length; start++) {
      const phrase = words.slice(start, start + length);
      const worthAsking = cued(words, start, start + length) ||
        distinctive(phrase, vocabulary);
      if (!nameShaped(phrase) || !worthAsking) continue;

      const joined = phrase.join(" ");
      if (encoder.encode(joined).length <= MATCH_NAME_MAX_BYTES) {
        phrases.add(joined);
      }
    }
  }
  return [...phrases].slice(0, MATCH_NAMES_MAX);
}

function targetFor(
  words: readonly string[],
  start: number,
  end: number,
  vocabulary: QueryVocabulary,
  names: ReadonlyMap<string, NameMatch>,
): Target | undefined {
  const span = words.slice(start, end);
  const phrase = span.join(" ");
  const single = span.length === 1;
  if (single && DOMAIN.test(phrase)) return { kind: "site", value: phrase };

  const country = vocabulary.countryOf(phrase);
  if (country) return { kind: "country", value: country };

  const religion = single ? vocabulary.religionOf(phrase) : undefined;
  if (religion) return { kind: "religion", value: religion };

  const match = names.get(phrase);
  if (!match) return undefined;

  const distinct = distinctive(span, vocabulary);
  if (match.categoryId && (distinct || cued(words, start, end))) {
    return { kind: "category", value: "", categoryId: match.categoryId };
  }
  if (match.namesSomeone && distinct) return { kind: "name", value: phrase };
  return undefined;
}

function closesPhrase(words: readonly string[], end: number): boolean {
  return end === words.length || STOPWORDS.has(words[end]);
}

function spellable(
  span: readonly string[],
  vocabulary: QueryVocabulary,
): boolean {
  const worded = isContentWord(span[0]) && nameShaped(span);
  return worded && (span.length > 1 || !vocabulary.isCommon(span[0]));
}

function correctedTargetAt(
  words: readonly string[],
  start: number,
  vocabulary: QueryVocabulary,
  taken: ReadonlySet<TargetKind>,
  mode: SpellingMode,
): Corrected | undefined {
  if (mode === "off") return undefined;

  const longest = Math.min(MAX_SPELLED_WORDS, words.length - start);
  for (let length = longest; length >= 1; length--) {
    const span = words.slice(start, start + length);
    const end = start + length;
    const isCued = cued(words, start, end, SPELLING_CUE_BEFORE) &&
      closesPhrase(words, end);
    if ((mode === "cued" && !isCued) || !spellable(span, vocabulary)) continue;

    const from = span.join(" ");
    const to = vocabulary.correct(from);
    if (to === undefined) continue;

    const spelt = to.split(" ");
    const target = targetFor(spelt, 0, spelt.length, vocabulary, new Map());
    if (target && !taken.has(target.kind)) {
      return { target, length, correction: { from, to, cued: isCued } };
    }
  }
  return undefined;
}

function longestTargetAt(
  words: readonly string[],
  start: number,
  vocabulary: QueryVocabulary,
  names: ReadonlyMap<string, NameMatch>,
  taken: ReadonlySet<TargetKind>,
  mode: SpellingMode,
): { target: Target; length: number; correction?: Correction } | undefined {
  const longest = Math.min(MAX_PLACE_WORDS, words.length - start);
  for (let length = longest; length >= 1; length--) {
    const target = targetFor(words, start, start + length, vocabulary, names);
    if (target && !taken.has(target.kind)) return { target, length };
  }
  return correctedTargetAt(words, start, vocabulary, taken, mode);
}

function guessedRole(
  kept: readonly string[],
  hasTargets: boolean,
  mode: SpellingMode,
): { role: string; correction?: Correction } | undefined {
  const residual = kept.filter((word) => !ROLE_CUES.has(word)).join(" ");
  const role = roleOf(residual);
  if (role) return { role };
  if (mode !== "any" || !hasTargets) return undefined;

  const to = correctRole(residual);
  const corrected = to === undefined ? undefined : roleOf(to);
  if (to === undefined || corrected === undefined) return undefined;

  return { role: corrected, correction: { from: residual, to, cued: false } };
}

function withCorrections(
  understanding: Understanding,
  corrections: readonly Correction[],
): Understanding {
  return corrections.length > 0
    ? { ...understanding, corrections: [...corrections] }
    : understanding;
}

export function recognise(
  text: string,
  typed: readonly Target[],
  vocabulary: QueryVocabulary,
  names: ReadonlyMap<string, NameMatch>,
  mode: SpellingMode = "off",
): Understanding {
  const words = wordsOf(text);
  const targets = [...typed];
  const corrections: Correction[] = [];
  const taken = new Set(
    targets.filter((t) => KINDS[t.kind].single).map((t) => t.kind),
  );
  const rest: string[] = [];

  for (let start = 0; start < words.length;) {
    const found = longestTargetAt(
      words,
      start,
      vocabulary,
      names,
      taken,
      mode,
    );
    if (!found) {
      rest.push(words[start]);
      start += 1;
      continue;
    }

    targets.push(found.target);
    if (found.correction) corrections.push(found.correction);
    if (KINDS[found.target.kind].single) taken.add(found.target.kind);
    start += found.length;
  }

  const cues = new Set(targets.flatMap((t) => [...(KINDS[t.kind].cues ?? [])]));
  const kept = rest.filter((word) => isContentWord(word) && !cues.has(word));

  const guessed = taken.has("role")
    ? undefined
    : guessedRole(kept, targets.length > 0, mode);
  if (guessed) {
    if (guessed.correction) corrections.push(guessed.correction);
    const role: Target = { kind: "role", value: guessed.role };
    return withCorrections(
      { targets: [...targets, role], words: [] },
      corrections,
    );
  }

  return withCorrections({ targets, words: [...new Set(kept)] }, corrections);
}

function acceptable(understanding: Understanding): boolean {
  const corrections = understanding.corrections ?? [];
  const wholeQuestionNamed = understanding.words.length === 0 &&
    understanding.targets.length >= MIN_UNCUED_TARGETS;
  return wholeQuestionNamed || corrections.every((c) => c.cued);
}

export function recogniseTolerantly(
  typed: Typed,
  vocabulary: QueryVocabulary,
  names: ReadonlyMap<string, NameMatch>,
): Understanding {
  const attempt = (mode: SpellingMode) =>
    recognise(typed.text, typed.targets, vocabulary, names, mode);
  const loose = attempt("any");
  const understanding = acceptable(loose) ? loose : attempt("cued");

  const corrections = [
    ...(typed.corrections ?? []),
    ...(understanding.corrections ?? []),
  ];
  return withCorrections(
    { targets: understanding.targets, words: understanding.words },
    corrections,
  );
}

export function isOnlyAGuessedRole(
  query: string,
  targets: readonly Target[],
): boolean {
  const typed = new RegExp(`(^|\\s)${KINDS.role.operator}:`, "i").test(query);
  return !typed && targets.length === 1 && targets[0].kind === "role";
}

export function neighbourAsks(targets: readonly Target[]): NeighbourAsk[] {
  return targets.flatMap((target) => {
    const rule = KINDS[target.kind].neighbours;
    return rule ? [{ ...rule, target }] : [];
  });
}

export function neighbourChip(
  ask: NeighbourAsk,
  neighbour: { label: string; raw: string },
  vocabulary: QueryVocabulary,
): Chip | undefined {
  const { kind } = ask.target;
  const value = KINDS[kind].normalise(neighbour.raw, vocabulary);
  if (value === undefined) return undefined;

  return {
    label: neighbour.label,
    href: searchHref({ q: canonicalQuery([{ kind, value }], []) }),
  };
}

export function constraintsOf(
  targets: readonly Target[],
  words: readonly string[],
  categoryLabel: string,
): Constraint[] {
  const byTarget = targets.map((target, i) => ({
    label: targetLabel(target, categoryLabel),
    targets: targets.toSpliced(i, 1),
    words: [...words],
  }));
  if (words.length === 0) return byTarget;
  return [...byTarget, {
    label: `Mentioning ${words.join(" ")}`,
    targets: [...targets],
    words: [],
  }];
}

export function linkQueryFor(
  targets: readonly Target[],
  words: readonly string[],
): LinkQuery {
  const valueOf = (kind: TargetKind) =>
    targets.find((target) => target.kind === kind)?.value ?? "";
  return {
    categoryId: targets.find((target) => target.kind === "category")
      ?.categoryId ?? 0,
    domain: valueOf("site"),
    country: valueOf("country"),
    religions: targets.filter((target) => target.kind === "religion")
      .map((target) => target.value as Religion),
    entity: valueOf("name"),
    categoryNames: roleCategories(valueOf("role")),
    words: words.join(" "),
    allWords: true,
  };
}

function operatorText(target: Target): string {
  const value = /\s/.test(target.value) ? `"${target.value}"` : target.value;
  return `${KINDS[target.kind].operator}:${value}`;
}

export function canonicalQuery(
  targets: readonly Target[],
  words: readonly string[],
): string {
  return [...targets.map(operatorText), ...words].join(" ");
}

export function siteSearchHref(site: string): string | undefined {
  if (!isHostSuffix(site)) return undefined;
  return searchHref({
    q: canonicalQuery([{ kind: "site", value: site }], []),
  });
}
