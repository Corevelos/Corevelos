import { create } from 'zustand'

/**
 * Durable, per-browser preferences. Currently one: the theme.
 *
 * `localStorage` rather than the `sessionStorage` the session store uses, and the
 * difference is intentional — a bearer token that outlives the tab is a liability,
 * whereas a theme that resets every tab is an irritation. Nothing here is secret.
 *
 * The default is `system`, and `system` keeps *tracking* the OS rather than resolving
 * once at load: an operator whose machine flips to light at sunset gets a console that
 * flips with it, which is the behaviour they already expect from every other app.
 */

export type ThemePreference = 'system' | 'dark' | 'light'
export type ResolvedTheme = 'dark' | 'light'

const STORAGE_KEY = 'corevelos.theme'

function readStored(): ThemePreference {
  try {
    const raw = globalThis.localStorage?.getItem(STORAGE_KEY)
    return raw === 'dark' || raw === 'light' || raw === 'system' ? raw : 'system'
  } catch {
    // A browser with storage blocked still gets a working console, just not a
    // remembered one.
    return 'system'
  }
}

function lightQuery(): MediaQueryList | null {
  return typeof globalThis.matchMedia === 'function'
    ? globalThis.matchMedia('(prefers-color-scheme: light)')
    : null
}

export function resolveTheme(preference: ThemePreference): ResolvedTheme {
  if (preference !== 'system') return preference
  return lightQuery()?.matches === true ? 'light' : 'dark'
}

/**
 * The dark ramp is the stylesheet's default, so only `light` needs an attribute. That
 * keeps the first paint correct without a blocking inline script for the common case.
 */
function applyTheme(preference: ThemePreference): ResolvedTheme {
  const resolved = resolveTheme(preference)
  const root = globalThis.document?.documentElement
  if (root !== undefined) {
    if (resolved === 'light') root.dataset.theme = 'light'
    else delete root.dataset.theme
  }
  return resolved
}

interface PreferencesState {
  theme: ThemePreference
  resolved: ResolvedTheme
  setTheme: (theme: ThemePreference) => void
}

export const usePreferences = create<PreferencesState>((set) => {
  const initial = readStored()
  return {
    theme: initial,
    resolved: applyTheme(initial),
    setTheme: (theme) => {
      try {
        globalThis.localStorage?.setItem(STORAGE_KEY, theme)
      } catch {
        // Not remembering it is not a reason to refuse to apply it.
      }
      set({ theme, resolved: applyTheme(theme) })
    },
  }
})

/**
 * Keeps `system` honest. Registered once at module scope rather than in a hook because
 * the listener has nothing to do with any component's lifetime, and a re-render should
 * not be able to drop it.
 */
lightQuery()?.addEventListener('change', () => {
  const { theme } = usePreferences.getState()
  if (theme === 'system') usePreferences.setState({ resolved: applyTheme('system') })
})

/**
 * Called once at boot so a stored `light` applies to the sign-in screen too, not only
 * to pages that happen to import this store. Creating the store already applies the
 * theme; this exists so the dependency is explicit rather than a side effect of an
 * import that could be dropped as unused.
 */
export function initTheme(): ResolvedTheme {
  return usePreferences.getState().resolved
}

export const THEME_LABEL: Record<ThemePreference, string> = {
  system: 'System',
  dark: 'Dark',
  light: 'Light',
}
