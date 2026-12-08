import { useMutation, useQueryClient, type UseMutationResult } from '@tanstack/react-query'
import { toast } from 'sonner'

import type { TransferProgress } from '../api/client'
import { describeError } from '../api/errors'

import { executeCoreIntent } from './core-execute'
import type { CoreIntentInput, CoreIntentName, CoreIntentResult } from './core-intents'

export interface UseCoreActionOptions<N extends CoreIntentName> {
  notifyErrors?: boolean
  onProgress?: (progress: TransferProgress, input: CoreIntentInput<N>) => void
  successMessage?: (result: CoreIntentResult<N>, input: CoreIntentInput<N>) => string
  onSuccess?: (result: CoreIntentResult<N>, input: CoreIntentInput<N>) => void
  onError?: (error: unknown, input: CoreIntentInput<N>) => void
}

export function useCoreAction<N extends CoreIntentName>(
  name: N,
  options: UseCoreActionOptions<N> = {},
): UseMutationResult<CoreIntentResult<N>, unknown, CoreIntentInput<N>> {
  const queryClient = useQueryClient()
  const notifyErrors = options.notifyErrors ?? true

  return useMutation<CoreIntentResult<N>, unknown, CoreIntentInput<N>>({
    mutationKey: ['intent', name],
    mutationFn: (input) =>
      executeCoreIntent(queryClient, name, input, {
        onProgress:
          options.onProgress === undefined
            ? undefined
            : (progress) => options.onProgress?.(progress, input),
      }),
    onSuccess: (result, input) => {
      const message = options.successMessage?.(result, input)
      if (message !== undefined) toast.success(message)
      options.onSuccess?.(result, input)
    },
    onError: (error, input) => {
      if (notifyErrors) {
        const { title, hint } = describeError(error)
        toast.error(title, hint === undefined ? undefined : { description: hint })
      }
      options.onError?.(error, input)
    },
  })
}
