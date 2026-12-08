/**
 * The cron engine — five UTC fields, hand-rolled and owned.
 *
 * The contract (`@corevelos/contract` `CronExpressionSchema`) validates the
 * *structure* so a browser can reject garbage before a round trip; this
 * module owns the *semantics* — ranges, steps, the Vixie day-of-month /
 * day-of-week OR rule, and the never-fires detection that refuses a
 * schedule no occurrence of which exists inside the horizon.
 *
 * Why hand-rolled: the platform is dependency-light by design, the dialect
 * is deliberately tiny (no names, no macros, no seconds, no timezone but
 * UTC — DST is a non-issue in UTC, which is why UTC-only is a feature, not
 * a limitation), and a cron parser is ~150 testable lines, not a reason to
 * adopt a dependency whose changelog we would then own.
 */

export interface CronFields {
  readonly minutes: ReadonlySet<number>
  readonly hours: ReadonlySet<number>
  /** Null means the field was a bare `*` — unrestricted, which matters for the day rule. */
  readonly daysOfMonth: ReadonlySet<number> | null
  readonly months: ReadonlySet<number>
  readonly daysOfWeek: ReadonlySet<number> | null
}

/** The ranges and bounds of each field position. */
const FIELD_BOUNDS = [
  { name: 'minute', min: 0, max: 59 },
  { name: 'hour', min: 0, max: 23 },
  { name: 'day-of-month', min: 1, max: 31 },
  { name: 'month', min: 1, max: 12 },
  { name: 'day-of-week', min: 0, max: 7 },
] as const

/**
 * Parses one field into its set of matching values, or null when the field
 * is a bare `*` (unrestricted). The caller decides which positions treat
 * null as "everything" versus "the day rule needs to know you were a star".
 */
function parseField(
  text: string,
  position: number,
): Set<number> | null {
  const bounds = FIELD_BOUNDS[position]!
  if (text === '*') return null
  const values = new Set<number>()
  for (const item of text.split(',')) {
    const [rangeText, stepText] = item.split('/') as [string, string | undefined]
    const rangePart = rangeText
    const step = stepText === undefined ? 1 : Number(stepText)
    if (!Number.isInteger(step) || step < 1) {
      throw new Error(`cron ${bounds.name}: step must be a positive integer, got '${stepText}'`)
    }
    let low: number
    let high: number
    if (rangePart === '*') {
      low = bounds.min
      high = bounds.max
    } else if (rangePart.includes('-')) {
      const [lowText, highText] = rangePart.split('-') as [string, string | undefined]
      low = Number(lowText)
      high = Number(highText)
    } else {
      low = Number(rangePart)
      // `a` alone is one value; `a/n` (a single value with a step) means
      // "from a to the end of the range, every n" in Vixie cron — same as
      // `a-max/n`.
      high = stepText === undefined ? low : bounds.max
    }
    for (const value of [low, high]) {
      if (!Number.isInteger(value) || value < bounds.min || value > bounds.max) {
        throw new Error(
          `cron ${bounds.name}: '${item}' is out of range (${bounds.min}-${bounds.max})`,
        )
      }
    }
    if (low > high) {
      throw new Error(`cron ${bounds.name}: '${item}' has its range reversed`)
    }
    for (let value = low; value <= high; value += step) {
      // Day-of-week accepts both 0 and 7 as Sunday; normalize to 0 so the
      // day rule compares one representation.
      values.add(position === 4 && value === 7 ? 0 : value)
    }
  }
  return values
}

/**
 * What a bare `*` means in the positions that do not participate in the day
 * rule: every value in range. (The day rule keeps null — "unrestricted" and
 * "all values" must stay distinguishable there — so it never calls this.)
 */
function fullRange(position: number): Set<number> {
  const bounds = FIELD_BOUNDS[position]!
  const values = new Set<number>()
  for (let value: number = bounds.min; value <= bounds.max; value += 1) {
    values.add(position === 4 && value === 7 ? 0 : value)
  }
  return values
}

/** Parses a five-field cron expression. Throws `Error` with a field-named message. */
export function parseCron(expression: string): CronFields {
  const fields = expression.trim().split(/\s+/)
  if (fields.length !== 5) {
    throw new Error('cron must have exactly five fields: minute hour day-of-month month day-of-week')
  }
  return {
    minutes: parseField(fields[0]!, 0) ?? fullRange(0),
    hours: parseField(fields[1]!, 1) ?? fullRange(1),
    daysOfMonth: parseField(fields[2]!, 2),
    months: parseField(fields[3]!, 3) ?? fullRange(3),
    daysOfWeek: parseField(fields[4]!, 4),
  }
}

/**
 * How far ahead `nextRun` will search before declaring the expression
 * unsatisfiable. Five years covers every calendar-day pattern that can ever
 * fire (leap-day schedules need four), with a year of margin.
 */
const HORIZON_DAYS = 366 * 5

const daysInMonth = (year: number, month: number): number => new Date(Date.UTC(year, month + 1, 0)).getUTCDate()

const dayOfWeek = (year: number, month: number, day: number): number =>
  new Date(Date.UTC(year, month, day)).getUTCDay()

/**
 * The Vixie day rule, which is the classic cron gotcha: when BOTH
 * day-of-month and day-of-week are restricted (neither was a bare `*`), a
 * day matches if EITHER matches — `0 0 13 * 5` fires on the 13th AND on
 * every Friday, not only Friday the 13th. When only one is restricted, it
 * must match (plain AND).
 */
function dayMatches(fields: CronFields, year: number, month: number, day: number): boolean {
  if (!fields.months.has(month + 1)) return false
  const domRestricted = fields.daysOfMonth !== null
  const dowRestricted = fields.daysOfWeek !== null
  const domMatches = fields.daysOfMonth?.has(day) ?? false
  const dowMatches = fields.daysOfWeek?.has(dayOfWeek(year, month, day)) ?? false
  if (domRestricted && dowRestricted) return domMatches || dowMatches
  if (domRestricted) return domMatches
  if (dowRestricted) return dowMatches
  return true
}

/**
 * The next minute this expression matches, strictly after `afterMs`, or null
 * when nothing matches inside the horizon (a Feb-31 schedule, a
 * day-of-week of 8 after range validation has already refused it).
 *
 * Walks candidate days and, per day, the Cartesian product of matching
 * hours × minutes — never minute-by-minute, so an unsatisfiable expression
 * costs at most a few thousand day checks, not two million minute scans.
 */
export function nextRun(expression: string, afterMs: number): number | null {
  const fields = parseCron(expression)
  const hours = [...fields.hours].sort((a, b) => a - b)
  const minutes = [...fields.minutes].sort((a, b) => a - b)
  if (hours.length === 0 || minutes.length === 0) return null

  // The first candidate minute is the one after `after`, floored to the
  // minute: a fire due "now" must not match now, or a tick that lands exactly
  // on the boundary would consider a run it should have already consumed.
  const start = Math.floor(afterMs / 60_000) * 60_000 + 60_000
  const startDate = new Date(start)

  for (let offsetDays = 0; offsetDays <= HORIZON_DAYS; offsetDays += 1) {
    const probe = new Date(Date.UTC(startDate.getUTCFullYear(), startDate.getUTCMonth(), startDate.getUTCDate() + offsetDays))
    const year = probe.getUTCFullYear()
    const month = probe.getUTCMonth()
    const day = probe.getUTCDate()
    if (!dayMatches(fields, year, month, day)) continue
    const midnight = Date.UTC(year, month, day)
    for (const hour of hours) {
      for (const minute of minutes) {
        const at = midnight + hour * 3_600_000 + minute * 60_000
        if (at >= start) return at
      }
    }
  }
  return null
}
