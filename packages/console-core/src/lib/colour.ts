/**
 * Design tokens for the two surfaces that cannot read CSS.
 *
 * xterm renders to a canvas and Monaco keeps its own theme registry, so neither can
 * be handed `var(--surface-sunken)`. Both need a literal colour. Rather than
 * duplicating the palette as hex constants — which would drift the first time a token
 * changes — the value is read from the live stylesheet and converted here, so
 * `theme.css` stays the single source of truth.
 *
 * The conversion goes through a canvas 2D context because the tokens are OKLCH and
 * neither consumer parses it. Assigning to `fillStyle` makes the browser normalise
 * the colour to `#rrggbb` or `rgba(...)`; nothing is ever drawn.
 */

let context: CanvasRenderingContext2D | null | undefined

function probe(): CanvasRenderingContext2D | null {
  if (context === undefined) context = document.createElement('canvas').getContext('2d')
  return context
}

function channelHex(value: number): string {
  return Math.max(0, Math.min(255, Math.round(value))).toString(16).padStart(2, '0')
}

/**
 * A token's value as `#rrggbb`, or `#rrggbbaa` when it carries alpha.
 *
 * Returns `undefined` rather than a fallback colour when the token is missing or
 * unparseable: a consumer that substitutes its own default produces a readable
 * terminal, while a silent black would produce an invisible one.
 */
export function tokenHex(token: string): string | undefined {
  const raw = getComputedStyle(document.documentElement).getPropertyValue(token).trim()
  if (raw === '') return undefined

  const canvas = probe()
  if (canvas === null) return undefined

  let normalised: string
  try {
    // Assigning an unparseable colour leaves the previous value in place, so the
    // sentinel is what distinguishes "invalid" from "actually black".
    canvas.fillStyle = '#010101'
    canvas.fillStyle = raw
    normalised = canvas.fillStyle
    if (normalised === '#010101' && raw !== '#010101') return undefined
  } catch {
    return undefined
  }

  if (normalised.startsWith('#')) return normalised

  const parts = /^rgba?\(([^)]+)\)$/.exec(normalised)?.[1]
  if (parts === undefined) return undefined
  const [red, green, blue, alpha] = parts.split(/[,\s/]+/).map((part) => Number.parseFloat(part))
  if (red === undefined || green === undefined || blue === undefined) return undefined

  const base = `#${channelHex(red)}${channelHex(green)}${channelHex(blue)}`
  return alpha === undefined || alpha >= 1 ? base : `${base}${channelHex(alpha * 255)}`
}

/** Resolves several tokens at once, dropping the ones that are not available. */
export function tokenHexMap(tokens: Record<string, string>): Record<string, string> {
  const resolved: Record<string, string> = {}
  for (const [key, token] of Object.entries(tokens)) {
    const value = tokenHex(token)
    if (value !== undefined) resolved[key] = value
  }
  return resolved
}
