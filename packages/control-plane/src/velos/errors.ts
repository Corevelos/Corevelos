/** Typed domain errors for Velos; routes map these to HTTP status codes. */

export class VelosNotFoundError extends Error {
  readonly code = 'not_found' as const
  constructor(message = 'conversation not found') {
    super(message)
    this.name = 'VelosNotFoundError'
  }
}

export class VelosValidationError extends Error {
  readonly code = 'validation_failed' as const
  constructor(message: string) {
    super(message)
    this.name = 'VelosValidationError'
  }
}

export class VelosConflictError extends Error {
  readonly code = 'conflict' as const
  constructor(message: string) {
    super(message)
    this.name = 'VelosConflictError'
  }
}

export class VelosUpstreamError extends Error {
  readonly code = 'upstream_error' as const
  constructor(message: string) {
    super(message)
    this.name = 'VelosUpstreamError'
  }
}
