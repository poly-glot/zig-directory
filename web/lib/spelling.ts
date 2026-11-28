export const MIN_CORRECTED_LETTERS = 5;
export const MAX_SPELLED_WORDS = 4;
export const LONG_NAME_LETTERS = 8;
export const SHORT_NAME_EDITS = 1;
export const LONG_NAME_EDITS = 2;

export interface SpellEntry {
  name: string;
  key: string;
}

export interface Speller {
  correct(span: string): string | undefined;
}

export function editLimit(letters: number): number {
  if (letters < MIN_CORRECTED_LETTERS) return 0;
  return letters < LONG_NAME_LETTERS ? SHORT_NAME_EDITS : LONG_NAME_EDITS;
}

export function editDistance(
  left: string,
  right: string,
  limit: number,
): number {
  const beyond = limit + 1;
  if (Math.abs(left.length - right.length) > limit) return beyond;

  let beforePrevious: number[] = [];
  let previous = Array.from({ length: right.length + 1 }, (_, j) => j);

  for (let i = 1; i <= left.length; i++) {
    const current = [i];
    let rowBest = i;

    for (let j = 1; j <= right.length; j++) {
      const cost = left[i - 1] === right[j - 1] ? 0 : 1;
      let distance = Math.min(
        previous[j] + 1,
        current[j - 1] + 1,
        previous[j - 1] + cost,
      );
      const swapped = i > 1 && j > 1 && left[i - 1] === right[j - 2] &&
        left[i - 2] === right[j - 1];
      if (swapped) distance = Math.min(distance, beforePrevious[j - 2] + 1);

      current.push(distance);
      rowBest = Math.min(rowBest, distance);
    }

    if (rowBest > limit) return beyond;
    beforePrevious = previous;
    previous = current;
  }
  return Math.min(previous[right.length], beyond);
}

export function createSpeller(entries: readonly SpellEntry[]): Speller {
  const exact = new Set(entries.map((entry) => entry.name));
  const byLength = new Map<number, SpellEntry[]>();
  for (const entry of entries) {
    const bucket = byLength.get(entry.name.length) ?? [];
    bucket.push(entry);
    byLength.set(entry.name.length, bucket);
  }

  return {
    correct(span) {
      const limit = editLimit(span.length);
      if (limit === 0 || exact.has(span)) return undefined;

      let best = limit;
      let nearest: SpellEntry[] = [];
      for (
        let length = span.length - limit;
        length <= span.length + limit;
        length++
      ) {
        for (const entry of byLength.get(length) ?? []) {
          const distance = editDistance(span, entry.name, best);
          if (distance > best) continue;
          if (distance < best) nearest = [];
          best = distance;
          nearest.push(entry);
        }
      }

      const keys = new Set(nearest.map((entry) => entry.key));
      return keys.size === 1 ? nearest[0].name : undefined;
    },
  };
}
