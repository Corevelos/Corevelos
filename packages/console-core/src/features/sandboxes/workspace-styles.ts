/** Shared third header level below the sandbox's primary title and tab navigation. */
export const workspaceToolbarClassName =
  'flex min-h-11 shrink-0 flex-wrap items-center gap-2 border-b border-border-subtle bg-secondary-bg px-4 py-1.5'

/** Fields keep one neutral boundary and the toolbar's fill through focus and typing. */
export const workspaceFieldClassName =
  'rounded-lg border border-border-default bg-secondary-bg ring-0 hover:ring-0 aria-invalid:border-danger-500'

/** Selects share field geometry; only non-text controls receive the elevated hover fill. */
export const workspaceSelectClassName =
  `${workspaceFieldClassName} hover:bg-secondary-bg-hover data-[state=open]:bg-secondary-bg-hover`
