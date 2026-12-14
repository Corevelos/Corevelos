import { useQueryClient } from '@tanstack/react-query'
import { ArrowDownToLine, ArrowUpFromLine, Check, CircleAlert, X } from 'lucide-react'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'

import { Button } from '../../components/ui/button'
import { Spinner } from '../../components/ui/spinner'
import { Tooltip } from '../../components/ui/tooltip'
import { executeCoreIntent } from '../../lib/actions/core-execute'
import { coreApi as api } from '../../lib/api/core-endpoints'
import { describeError } from '../../lib/api/errors'
import {
  downloadName,
  planUpload,
  progressPercent,
  transferSizeLabel,
  type RefusedUpload,
} from '../../lib/file-transfers'
import { basename, joinPath } from '../../lib/format'
import { cn } from '../../lib/utils'

/**
 * Bytes in and out of the guest, and the strip that reports on them.
 *
 * Three decisions worth stating.
 *
 * **One row per file, kept after it finishes.** A batch of eleven uploads where the
 * fourth failed has to say *which* one failed, and a toast that has already faded
 * cannot. Rows persist until dismissed, so the outcome of every file in the batch is
 * still on screen when the batch ends.
 *
 * **Uploads run one at a time.** Six parallel requests to one sandbox share the same
 * uplink, so they all finish at roughly the moment the last one would have anyway —
 * while making every progress bar useless and multiplying the guest's concurrent
 * writes. Sequential is both honest and kinder to envd. Downloads are started on
 * demand and run as they come.
 *
 * **Progress is the transport's, not a timer's.** `onProgress` is fed by XHR's own
 * `loaded`/`total`, and an unknown total renders indeterminate rather than inventing
 * a denominator (see `progressPercent`).
 */

type TransferState = 'queued' | 'running' | 'done' | 'failed'

export interface Transfer {
  /** `up:<path>` / `down:<path>` — one in-flight transfer per direction per path. */
  id: string
  kind: 'upload' | 'download'
  path: string
  name: string
  state: TransferState
  loaded: number
  /** Absent until the transport reports one, which for a download is on first byte. */
  total: number | undefined
  /** Why it failed, or why it was never attempted. Only set on `failed`. */
  detail: string | undefined
}

export interface FileTransfers {
  transfers: readonly Transfer[]
  /** True while anything is queued or moving, for a header's own busy state. */
  busy: boolean
  /** Sends a picked or dropped batch into `directory`, refusing what cannot go. */
  upload: (files: readonly File[], directory: string) => void
  download: (path: string) => void
  dismiss: (id: string) => void
  /** Drops every finished row, keeping whatever is still moving. */
  clearFinished: () => void
}

/**
 * Hands the blob to the browser's own download machinery.
 *
 * An object URL rather than a data URL: a data URL puts the whole file through a
 * string, which for a 32 MiB download means a second copy in the JS heap plus a
 * base64 expansion. The URL is revoked on the next frame — revoking it in the same
 * tick can beat the navigation on some builds of WebKit.
 */
function saveBlob(blob: Blob, filename: string): void {
  const url = URL.createObjectURL(blob)
  const anchor = document.createElement('a')
  anchor.href = url
  anchor.download = filename
  anchor.rel = 'noopener'
  document.body.append(anchor)
  anchor.click()
  anchor.remove()
  requestAnimationFrame(() => {
    URL.revokeObjectURL(url)
  })
}

/**
 * A row for a file that was never sent, so a refusal is as visible as a failure.
 *
 * `loaded: 0` with the file's own size as the total: the bar reads empty, which is
 * exactly what happened.
 */
function refusedRow(id: string, directory: string, refusal: RefusedUpload): Transfer {
  const path = joinPath(directory, refusal.name || '(unnamed)')
  return {
    id,
    kind: 'upload',
    path,
    name: refusal.name,
    state: 'failed',
    loaded: 0,
    total: refusal.size,
    detail: refusal.reason,
  }
}

/**
 * @param maxUploadBytes the ceiling this deployment serves. Passed in rather than
 * read here so the caller and this hook cannot disagree about the number shown to
 * the user and the number enforced on a drop.
 */
export function useFileTransfers(sandboxId: string, maxUploadBytes: number): FileTransfers {
  const queryClient = useQueryClient()
  const [transfers, setTransfers] = useState<readonly Transfer[]>([])

  /**
   * The tail of the upload chain. A ref rather than state because appending to it
   * must not re-render, and because a second drop landing mid-batch has to queue
   * behind the first — reading a promise out of state could read a stale tail.
   */
  const chain = useRef<Promise<void>>(Promise.resolve())
  const controllers = useRef<Map<string, AbortController>>(new Map())
  const seqRef = useRef(0)
  const generationRef = useRef(0)

  useEffect(() => {
    generationRef.current += 1
    for (const controller of controllers.current.values()) {
      controller.abort()
    }
    controllers.current.clear()
    chain.current = Promise.resolve()
    setTransfers([])
    return () => {
      generationRef.current += 1
      for (const controller of controllers.current.values()) {
        controller.abort()
      }
      controllers.current.clear()
    }
  }, [sandboxId])

  const patch = useCallback((id: string, changes: Partial<Transfer>) => {
    setTransfers((current) =>
      current.map((transfer) => (transfer.id === id ? { ...transfer, ...changes } : transfer)),
    )
  }, [])

  const put = useCallback((transfer: Transfer) => {
    setTransfers((current) => [...current.filter((item) => item.id !== transfer.id), transfer])
  }, [])

  const upload = useCallback(
    (files: readonly File[], directory: string) => {
      const generation = generationRef.current
      const plan = planUpload(files, directory, maxUploadBytes)
      for (const refusal of plan.refused) {
        seqRef.current += 1
        put(refusedRow(`up-refused:${seqRef.current}:${refusal.name}`, directory, refusal))
      }

      for (const { candidate, path } of plan.accepted) {
        seqRef.current += 1
        const id = `up:${seqRef.current}:${path}`
        put({
          id,
          kind: 'upload',
          path,
          name: candidate.name,
          state: 'queued',
          loaded: 0,
          total: candidate.size,
          detail: undefined,
        })
        chain.current = chain.current.then(async () => {
          if (generationRef.current !== generation) return
          const controller = new AbortController()
          controllers.current.set(id, controller)
          patch(id, { state: 'running', loaded: 0 })
          try {
            const result = await executeCoreIntent(
              queryClient,
              'file.upload',
              { sandboxId, path, file: candidate },
              {
                signal: controller.signal,
                onProgress: (progress) => {
                  if (generationRef.current !== generation) return
                  patch(id, { loaded: progress.loaded, total: progress.total })
                },
              },
            )
            if (generationRef.current !== generation) return
            patch(id, { state: 'done', loaded: result.bytesWritten, total: result.bytesWritten })
          } catch (error) {
            if (generationRef.current !== generation) return
            const { title, hint } = describeError(error)
            patch(id, { state: 'failed', detail: hint === undefined ? title : `${title} — ${hint}` })
          } finally {
            controllers.current.delete(id)
          }
        })
      }
    },
    [maxUploadBytes, patch, put, queryClient, sandboxId],
  )

  const download = useCallback(
    (path: string) => {
      const generation = generationRef.current
      seqRef.current += 1
      const id = `down:${seqRef.current}:${path}`
      const controller = new AbortController()
      controllers.current.set(id, controller)
      put({
        id,
        kind: 'download',
        path,
        name: basename(path),
        state: 'running',
        loaded: 0,
        total: undefined,
        detail: undefined,
      })
      void (async () => {
        try {
          const { blob, filename } = await api.downloadFile(sandboxId, path, {
            signal: controller.signal,
            onProgress: (progress) => {
              if (generationRef.current !== generation) return
              patch(id, { loaded: progress.loaded, total: progress.total })
            },
          })
          if (generationRef.current !== generation) return
          saveBlob(blob, downloadName(filename, path))
          patch(id, { state: 'done', loaded: blob.size, total: blob.size })
        } catch (error) {
          if (generationRef.current !== generation) return
          const { title, hint } = describeError(error)
          patch(id, { state: 'failed', detail: hint === undefined ? title : `${title} — ${hint}` })
        } finally {
          controllers.current.delete(id)
        }
      })()
    },
    [patch, put, sandboxId],
  )

  const dismiss = useCallback((id: string) => {
    setTransfers((current) => current.filter((transfer) => transfer.id !== id))
  }, [])

  const clearFinished = useCallback(() => {
    setTransfers((current) =>
      current.filter((transfer) => transfer.state === 'queued' || transfer.state === 'running'),
    )
  }, [])

  const busy = transfers.some(
    (transfer) => transfer.state === 'queued' || transfer.state === 'running',
  )

  return { transfers, busy, upload, download, dismiss, clearFinished }
}

/** The word for a state, so the row never signals its outcome with colour alone. */
const STATE_WORD: Record<TransferState, string> = {
  queued: 'Queued',
  running: 'Sending',
  done: 'Done',
  failed: 'Failed',
}

/**
 * The transfer list, above the tree.
 *
 * `aria-live="polite"` on the list rather than on each row: a screen reader should
 * hear "report.pdf done" once, not every percent. Percentages are deliberately not
 * in the live region for the same reason — the bar carries them visually and
 * `aria-valuenow` carries them on demand.
 */
export function TransferStrip({
  transfers,
  onDismiss,
  onClearFinished,
}: {
  transfers: readonly Transfer[]
  onDismiss: (id: string) => void
  onClearFinished: () => void
}) {
  const finished = useMemo(
    () => transfers.filter((transfer) => transfer.state === 'done' || transfer.state === 'failed'),
    [transfers],
  )
  if (transfers.length === 0) return null

  return (
    <div className="shrink-0 border-t border-border-default bg-surface-raised">
      <div className="flex h-7 items-center gap-2 px-2">
        <span className="text-xs font-medium text-text-secondary">
          Transfers
          <span className="ml-1 text-text-faint">{transfers.length}</span>
        </span>
        <span className="flex-1" />
        {finished.length > 0 && (
          <Button variant="ghost" size="xs" onClick={onClearFinished}>
            Clear finished
          </Button>
        )}
      </div>
      <ul aria-live="polite" className="max-h-32 overflow-auto pb-1">
        {transfers.map((transfer) => (
          <TransferRow key={transfer.id} transfer={transfer} onDismiss={onDismiss} />
        ))}
      </ul>
    </div>
  )
}

function TransferRow({
  transfer,
  onDismiss,
}: {
  transfer: Transfer
  onDismiss: (id: string) => void
}) {
  const percent =
    transfer.state === 'done'
      ? 100
      : transfer.state === 'running' && transfer.total === undefined
        ? undefined
        : progressPercent(transfer.loaded, transfer.total)
  const running = transfer.state === 'running' || transfer.state === 'queued'
  const Direction = transfer.kind === 'upload' ? ArrowUpFromLine : ArrowDownToLine
  const word = STATE_WORD[transfer.state]

  return (
    <li className="flex h-7 items-center gap-2 px-2 text-xs">
      <Direction className="size-3 shrink-0 text-text-faint" aria-hidden />
      <Tooltip content={transfer.path}>
        <span className="min-w-0 max-w-48 shrink truncate font-mono text-text-primary">
          {transfer.name}
        </span>
      </Tooltip>

      <div
        role="progressbar"
        aria-label={`${transfer.kind === 'upload' ? 'Upload' : 'Download'} of ${transfer.name}`}
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={percent}
        aria-valuetext={
          transfer.state === 'done' || transfer.state === 'failed'
            ? word
            : percent === undefined
              ? transferSizeLabel(transfer.loaded, transfer.total)
              : `${String(percent)}%`
        }
        className="h-1 min-w-8 flex-1 overflow-hidden rounded-xs bg-surface-active"
      >
        <div
          className={cn(
            'h-full rounded-xs transition-[width] duration-150',
            transfer.state === 'failed'
              ? 'bg-state-error'
              : transfer.state === 'done'
                ? 'bg-state-running'
                : 'bg-brand-500',
            // An unknown total means an honest "moving, size unknown" rather than 0%.
            percent === undefined && running && 'w-1/3 animate-pulse',
          )}
          style={percent === undefined ? undefined : { width: `${String(percent)}%` }}
        />
      </div>

      <span
        className={cn(
          'flex w-40 shrink-0 items-center gap-1',
          transfer.state === 'failed' ? 'text-state-error' : 'text-text-secondary',
        )}
      >
        {transfer.state === 'running' ? (
          <Spinner className="size-3 border" />
        ) : transfer.state === 'done' ? (
          <Check className="size-3 shrink-0 text-state-running" aria-hidden />
        ) : transfer.state === 'failed' ? (
          <CircleAlert className="size-3 shrink-0" aria-hidden />
        ) : null}
        <Tooltip content={transfer.detail}>
          <span className="truncate">
            {transfer.state === 'failed'
              ? (transfer.detail ?? word)
              : transfer.state === 'done'
                ? `${word} · ${transferSizeLabel(transfer.loaded, transfer.total)}`
                : running && transfer.state === 'queued'
                  ? word
                  : transferSizeLabel(transfer.loaded, transfer.total)}
          </span>
        </Tooltip>
      </span>

      <Button
        variant="ghost"
        size="icon-xs"
        aria-label={`Dismiss ${transfer.name}`}
        disabled={running}
        onClick={() => {
          onDismiss(transfer.id)
        }}
      >
        <X aria-hidden />
      </Button>
    </li>
  )
}
