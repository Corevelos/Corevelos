import { isCronStructure, type ScheduleRunStatus } from '@corevelos/contract'

/**
 * Schedule vocabulary for humans: the cron dialect in one sentence, and the
 * states a run settles between.
 *
 * Pure data, no React, so the test suite covers it the way it covers every
 * other mapping this console owns — and so the create dialog's field, the
 * table's run column, and the detail panel all render from one spelling.
 *
 * The structural cron check reuses the contract's own `isCronStructure`
 * rather than restating a regex here: the browser's reject-early job and the
 * service's body validation must agree about *syntax*, and the only way to
 * guarantee that is one implementation. Semantics — ranges, the day OR rule,
 * never-fires detection — stay server-side, where the engine lives.
 */

/** What the dialog shows under the cron field, and what its error repeats. */
export const CRON_DIALECT_HINT =
  'Five UTC fields — minute hour day-of-month month day-of-week — using *, a, a-b, a-b/n or comma lists. Digits only; no names, no macros, no seconds.'

/** The dialect's structural verdict, as a field error or undefined. */
export function cronStructureError(cron: string): string | undefined {
  return isCronStructure(cron) ? undefined : CRON_DIALECT_HINT
}

export interface ScheduleRunStatusMeta {
  /** The badge variant the table renders — colour never travels alone. */
  variant: 'running' | 'paused' | 'error'
  /** One line on what the state means for an operator watching the table. */
  hint: string
}

/**
 * Run states, mapped once. `firing` is deliberately visible rather than
 * hidden: a row stuck in it is the honest record that the process died
 * mid-run, and the operator who sees it knows to check the audit log rather
 * than assume the schedule is fine.
 */
export function scheduleRunStatusMeta(status: ScheduleRunStatus): ScheduleRunStatusMeta {
  switch (status) {
    case 'firing':
      return {
        variant: 'paused',
        hint: 'The tick claimed this run and the create has not settled yet. A row that stays here outlived its process — check the audit log.',
      }
    case 'fired':
      return {
        variant: 'running',
        hint: 'The scheduled create succeeded. The machine id went to the webhook endpoints as schedule.fired.',
      }
    case 'failed':
      return {
        variant: 'error',
        hint: 'The scheduled create was refused — quota, spend or template ownership. The reason is in the row; the schedule stays enabled for its next run.',
      }
  }
}
