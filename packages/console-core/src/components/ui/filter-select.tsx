import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from './select'

const ANY = '__any__'

export function FilterSelect<T extends string>({
  label,
  value,
  options,
  onChange,
  allowAny = true,
}: {
  label: string
  value: T | undefined
  options: readonly { value: T; label: string }[]
  onChange: (value: T | undefined) => void
  allowAny?: boolean
}) {
  return (
    <div className="flex flex-col gap-1">
      <span className="text-xs text-text-faint">{label}</span>
      <Select
        value={value ?? ANY}
        onValueChange={(next) => onChange(next === ANY ? undefined : (next as T))}
      >
        <SelectTrigger aria-label={label} className="h-7 min-w-36 text-xs">
          <SelectValue />
        </SelectTrigger>
        <SelectContent>
          {allowAny ? <SelectItem value={ANY}>Any</SelectItem> : null}
          {options.map((option) => (
            <SelectItem key={option.value} value={option.value}>
              {option.label}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
    </div>
  )
}
