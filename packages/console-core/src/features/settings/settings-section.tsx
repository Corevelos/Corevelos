import { useId, type ReactNode } from 'react'

/** A shared section and row pattern: new settings inherit spacing and semantics. */
export function SettingsSection({
  title,
  description,
  children,
}: {
  title: string
  description?: string
  children: ReactNode
}) {
  const id = useId()
  return (
    <section
      aria-labelledby={id}
      className="overflow-hidden rounded-xl border border-border-subtle bg-surface-raised"
    >
      <div className="border-b border-border-subtle px-5 py-4 sm:px-6">
        <h3 id={id} className="text-sm font-semibold text-text-primary">
          {title}
        </h3>
        {description ? (
          <p className="mt-1 text-sm leading-relaxed text-text-muted">{description}</p>
        ) : null}
      </div>
      <div className="divide-y divide-border-subtle">{children}</div>
    </section>
  )
}

export function SettingRow({
  title,
  description,
  children,
}: {
  title: string
  description?: ReactNode
  children: ReactNode
}) {
  return (
    <div className="flex min-w-0 flex-col gap-3 px-5 py-5 sm:flex-row sm:items-center sm:justify-between sm:gap-8 sm:px-6">
      <div className="min-w-0 sm:max-w-md">
        <h4 className="text-sm font-medium text-text-primary">{title}</h4>
        {description ? (
          <p className="mt-1 text-sm leading-relaxed text-text-muted">{description}</p>
        ) : null}
      </div>
      <div className="min-w-0 shrink-0 sm:max-w-[50%]">{children}</div>
    </div>
  )
}
