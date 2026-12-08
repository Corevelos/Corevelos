import { Toaster as SonnerToaster } from 'sonner'

/**
 * The toast host, mounted once at the root.
 *
 * Colours come from the console's semantic tokens through `classNames` rather than
 * from sonner's built-in themes, so a `data-theme` swap re-themes toasts with no
 * change here. Bottom-right, because the top-right corner belongs to the header's
 * own actions and a toast that covers them blocks the next thing an operator clicks.
 */
export function Toaster() {
  return (
    <SonnerToaster
      position="bottom-right"
      // Long enough to read a failure hint, and errors carry a close button.
      duration={6_000}
      gap={8}
      closeButton
      toastOptions={{
        classNames: {
          toast:
            'group flex w-full items-start gap-3 rounded-md bg-surface-overlay p-3 text-sm shadow-overlay ring-1 ring-border-default',
          title: 'text-sm font-medium text-text-primary',
          description: 'text-xs text-text-secondary',
          actionButton: 'rounded-sm bg-primary px-2 py-1 text-xs text-text-on-brand font-semibold tracking-[-0.01em] hover:bg-primary-hover active:bg-primary-active',
          cancelButton: 'rounded-sm bg-surface-hover px-2 py-1 text-xs text-text-secondary',
          closeButton:
            'border-border-default bg-surface-overlay text-text-muted hover:text-text-primary',
          error: 'ring-danger-500/35 [&_[data-icon]]:text-state-error',
          success: 'ring-brand-500/35 [&_[data-icon]]:text-brand-500',
          warning: 'ring-warn-500/35 [&_[data-icon]]:text-state-paused',
          info: 'ring-info-500/35 [&_[data-icon]]:text-tone-info',
          icon: 'shrink-0',
        },
      }}
    />
  )
}
