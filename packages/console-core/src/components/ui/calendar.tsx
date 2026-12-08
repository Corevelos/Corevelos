import { DayPicker, type DayPickerProps } from '@daypicker/react'

import { cn } from '../../lib/utils'

import '@daypicker/react/style.css'
import './calendar.css'

export { TZDate } from '@daypicker/react'
export type { DateRange } from '@daypicker/react'
export type CalendarProps = DayPickerProps

/** Shared calendar appearance. Pass an explicit timeZone for reporting dates. */
export function Calendar({ className, showOutsideDays = true, fixedWeeks = true, navLayout = 'after', ...props }: CalendarProps) {
  return <DayPicker {...props} showOutsideDays={showOutsideDays} fixedWeeks={fixedWeeks} navLayout={navLayout} className={cn('corevelos-calendar', className)} />
}
