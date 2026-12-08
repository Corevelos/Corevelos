/** Fixed operator CLI adapter. Never pass caller-supplied flags, paths, or a shell. */
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { z } from 'zod'
import { AppError } from '../errors.js'
import type { CubeTemplateBuildJob } from './cubeApiClient.js'

export type TemplateCapture = (sandboxId: string) => Promise<CubeTemplateBuildJob>
const execute = promisify(execFile)
const accepted = z.object({
  template_id: z.string().regex(/^tpl-[a-zA-Z0-9_-]+$/),
  build_id: z.string().regex(/^[a-zA-Z0-9_-]+$/),
})

export function templateCaptureCli(binary: string): TemplateCapture {
  return async (sandboxId) => {
    // Defense in depth: this identifier comes from an authorized native VM.
    if (!/^[A-Za-z0-9][A-Za-z0-9_-]*$/.test(sandboxId)) throw new AppError(400, 'validation_failed', 'Invalid build sandbox ID.')
    try {
      const { stdout } = await execute(binary, ['tpl', 'commit', '--sandbox-id', sandboxId, '--detach', '--json'], {
        timeout: 30_000, maxBuffer: 64 * 1024, encoding: 'utf8',
      })
      const job = accepted.parse(JSON.parse(stdout))
      return { templateID: job.template_id, jobID: job.build_id, status: 'PENDING', phase: 'SNAPSHOTTING', progress: 0 }
    } catch {
      // CLI errors may contain operator configuration or credentials. A timeout
      // can follow admission: never automatically submit another capture here.
      throw new AppError(502, 'template_capture_unconfirmed', 'Template capture did not return a confirmed job. Do not retry blindly; ask the operator to reconcile the native build before another capture.')
    }
  }
}
