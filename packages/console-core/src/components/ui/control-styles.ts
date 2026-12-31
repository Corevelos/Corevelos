/** Brand standard for grouped controls and compact counters. Use a real 1px border. */
export const controlGroupClassName = 'rounded-lg border border-border-default bg-surface-base'

/** Dialog fields match their parent surface and use the standard single 1px border. */
export const dialogTextFieldClassName =
  'in-data-[dialog-content]:rounded-lg in-data-[dialog-content]:border in-data-[dialog-content]:border-border-default in-data-[dialog-content]:bg-secondary-bg in-data-[dialog-content]:ring-0 in-data-[dialog-content]:hover:ring-0 in-data-[dialog-content]:aria-invalid:border-danger-500'

/** Flat non-text toolbar actions share the neutral elevated hover treatment. Do not apply to text fields. */
export const toolbarControlClassName =
  'border-0 shadow-none ring-0 hover:ring-0 hover:bg-secondary-bg-hover active:bg-secondary-bg-hover data-[state=open]:bg-secondary-bg-hover focus-visible:outline-none focus-visible:bg-secondary-bg-hover'
