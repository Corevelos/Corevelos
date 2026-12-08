import { create } from 'zustand'

/**
 * Ephemeral shell state: what is open right now.
 *
 * In zustand rather than in the URL because none of it is worth linking to — a palette
 * someone else's link forces open is a nuisance, not a deep link (guardrail 2 is about
 * *state worth sharing*, and this is the complement of it).
 *
 * The creation dialogs live here so the palette can open exactly the dialog a
 * page's own button opens. That parity is the point: a command surface that reaches a
 * lesser version of the UI's own flows is a second implementation to keep in step.
 */

export type ShellDialog = 'build-template' | 'create-volume' | 'create-key'

interface UiState {
  paletteOpen: boolean
  shortcutsOpen: boolean
  /** The mobile navigation drawer. Irrelevant at `lg` and above, where the rail is fixed. */
  navOpen: boolean
  dialog: ShellDialog | null
  setPaletteOpen: (open: boolean) => void
  togglePalette: () => void
  setShortcutsOpen: (open: boolean) => void
  setNavOpen: (open: boolean) => void
  openDialog: (dialog: ShellDialog) => void
  closeDialog: () => void
}

export const useUiStore = create<UiState>((set) => ({
  paletteOpen: false,
  shortcutsOpen: false,
  navOpen: false,
  dialog: null,
  setPaletteOpen: (paletteOpen) => set({ paletteOpen }),
  togglePalette: () => set((state) => ({ paletteOpen: !state.paletteOpen })),
  setShortcutsOpen: (shortcutsOpen) => set({ shortcutsOpen }),
  setNavOpen: (navOpen) => set({ navOpen }),
  // One at a time, and opening one closes the palette that launched it — two stacked
  // modals share a focus trap and the second one wins, which is how a dialog ends up
  // unreachable behind an overlay.
  openDialog: (dialog) => set({ dialog, paletteOpen: false }),
  closeDialog: () => set({ dialog: null }),
}))
