import {
  ResizeSandboxBodySchema,
  type ResizeSandboxBody,
  type SandboxDto,
} from '@corevelos/contract'

/** Editable target fields, as typed into the resize dialog. */
export interface ResizeSandboxValues {
  cpu: string
  memory: string
}

export interface ResizeSandboxErrors {
  cpu?: string
  memory?: string
  form?: string
}

export interface ResizeSandboxValidation {
  /** Present only when the values validate; changed dimensions only. */
  body?: ResizeSandboxBody
  errors: ResizeSandboxErrors
}

export function initialResizeValues(
  sandbox: Pick<SandboxDto, 'cpuCount' | 'memoryMB'>,
): ResizeSandboxValues {
  return {
    cpu: sandbox.cpuCount === undefined ? '' : String(sandbox.cpuCount),
    memory: sandbox.memoryMB === undefined ? '' : String(sandbox.memoryMB),
  }
}

function parseWholeNumber(value: string): number | undefined {
  if (!/^\d+$/.test(value)) return undefined
  const parsed = Number(value)
  return Number.isSafeInteger(parsed) ? parsed : undefined
}

/**
 * Turn the dialog's target strings into the API's absolute target body.
 *
 * CPU is entered as whole vCPUs and sent as millicores; memory is MiB. A target
 * equal to the current allocation is omitted so changing one dimension cannot
 * accidentally re-assert the other; scale-down is refused here. The contract
 * schema remains the source for bounds and steps.
 */
export function validateResizeValues(
  current: Pick<SandboxDto, 'cpuCount' | 'memoryMB'>,
  values: ResizeSandboxValues,
): ResizeSandboxValidation {
  const errors: ResizeSandboxErrors = {}
  const cpuText = values.cpu.trim()
  const memoryText = values.memory.trim()

  let cpu: number | undefined
  if (cpuText.length > 0) {
    const target = parseWholeNumber(cpuText)
    if (target === undefined || target < 1) {
      errors.cpu = 'Enter a whole number of vCPUs, 1 or more.'
    } else if (current.cpuCount !== undefined && target < current.cpuCount) {
      errors.cpu = `Scale-up only: this machine already has ${current.cpuCount} vCPU${current.cpuCount === 1 ? '' : 's'}.`
    } else if (current.cpuCount === undefined || target > current.cpuCount) {
      if (target * 1000 > 64000) {
        errors.cpu = 'CPU cannot exceed 64 vCPUs.'
      } else {
        cpu = target
      }
    }
  }

  let memory: number | undefined
  if (memoryText.length > 0) {
    const target = parseWholeNumber(memoryText)
    if (target === undefined || target < 1 || target % 128 !== 0) {
      errors.memory = 'Enter a positive whole number of MiB in 128 MiB steps.'
    } else if (current.memoryMB !== undefined && target < current.memoryMB) {
      errors.memory = `Scale-up only: this machine already has ${current.memoryMB} MiB.`
    } else if (current.memoryMB === undefined || target > current.memoryMB) {
      if (target > 262144) {
        errors.memory = 'Memory cannot exceed 262144 MiB.'
      } else {
        memory = target
      }
    }
  }

  if (errors.cpu !== undefined || errors.memory !== undefined) {
    return { errors }
  }

  const candidate: ResizeSandboxBody = {
    ...(cpu === undefined ? {} : { cpu: cpu * 1000 }),
    ...(memory === undefined ? {} : { memory }),
  }

  if (candidate.cpu === undefined && candidate.memory === undefined) {
    return {
      errors: {
        form:
          cpuText.length === 0 && memoryText.length === 0
            ? 'Enter a higher CPU or memory target.'
            : 'Change CPU or memory to a higher target; live resize is scale-up only.',
      },
    }
  }

  const parsed = ResizeSandboxBodySchema.safeParse(candidate)
  if (!parsed.success) {
    for (const issue of parsed.error.issues) {
      const field = issue.path[0]
      if (field === 'cpu' && errors.cpu === undefined) {
        errors.cpu = issue.message
      } else if (field === 'memory' && errors.memory === undefined) {
        errors.memory = issue.message
      } else if (errors.form === undefined) {
        errors.form = issue.message
      }
    }
    return { errors }
  }

  return { body: parsed.data, errors }
}
