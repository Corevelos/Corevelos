/**
 * Matching for the command palette.
 *
 * Separate from the palette component and pure, because ranking is the whole
 * experience: an operator types three letters and the right command has to be first,
 * every time, or they stop reaching for it and the palette becomes decoration.
 *
 * The rules, strongest first: a label that starts with the query, a word inside the
 * label that starts with it, a keyword that starts with it, then a subsequence of the
 * label (so `nsb` finds "New sandbox"). Ties keep the order the caller supplied, which
 * is how a curated group order survives an unhelpfully short query.
 */

export interface PaletteMatchable {
  label: string
  keywords?: readonly string[]
}

const PREFIX = 1000
const WORD = 700
const KEYWORD = 400
const SUBSEQUENCE = 100

function subsequenceScore(haystack: string, needle: string): number | null {
  let index = 0
  let gaps = 0
  for (const character of needle) {
    const found = haystack.indexOf(character, index)
    if (found === -1) return null
    gaps += found - index
    index = found + 1
  }
  // Fewer skipped characters is a tighter match; a long label is not penalised for
  // being long, only for the query being scattered through it.
  return SUBSEQUENCE - Math.min(SUBSEQUENCE - 1, gaps)
}

export function scoreEntry(query: string, entry: PaletteMatchable): number | null {
  const needle = query.trim().toLowerCase()
  if (needle === '') return 0
  const label = entry.label.toLowerCase()

  if (label.startsWith(needle)) return PREFIX + (100 - Math.min(100, label.length))
  const words = label.split(/[\s/·—-]+/).filter((word) => word !== '')
  if (words.some((word) => word.startsWith(needle))) return WORD
  if ((entry.keywords ?? []).some((keyword) => keyword.toLowerCase().startsWith(needle))) {
    return KEYWORD
  }
  if ((entry.keywords ?? []).some((keyword) => keyword.toLowerCase().includes(needle))) {
    return KEYWORD - 100
  }
  return subsequenceScore(label, needle)
}

/** Matching entries, best first, with the caller's order as the tie-break. */
export function filterEntries<T extends PaletteMatchable>(
  entries: readonly T[],
  query: string,
): readonly T[] {
  const scored: { entry: T; score: number; index: number }[] = []
  entries.forEach((entry, index) => {
    const score = scoreEntry(query, entry)
    if (score !== null) scored.push({ entry, score, index })
  })
  scored.sort((a, b) => (b.score === a.score ? a.index - b.index : b.score - a.score))
  return scored.map((row) => row.entry)
}
