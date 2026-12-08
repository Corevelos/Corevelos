import type { VelosMessage, VelosTurnSummary } from '@corevelos/contract'
import type { VelosPart } from './store'

export interface DisplayMessage {
  id: string
  role: string
  parts: VelosPart[]
  seq?: number
  info?: unknown
  requestMessageId?: string
  streaming?: boolean
  entrance?: boolean
  interrupted?: boolean
  mode?: 'answer' | 'final-activity'
  presentation?: VelosMessage['presentation']
  work?: VelosWorkGroup
}

export interface VelosWorkGroup {
  requestMessageId: string
  durationMs: number | null
  outcome: NonNullable<VelosTurnSummary['outcome']>
  finalMessageId: string | null
  persisted: boolean
  messages: DisplayMessage[]
}
