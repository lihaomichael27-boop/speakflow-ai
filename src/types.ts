export interface CharacterInfo {
  id: string
  name: string
  role: string
  style?: string
  gender: 'female' | 'male'
}

export interface ScenarioInfo {
  id: string
  title: string
  badge: string
  description: string
  greeting: string
  quickPrompts: string[]
}

type ModelStage = 'asr' | 'llm' | 'tts'
type PreferredModels = Record<ModelStage, string | null>
type ModelLists = Record<ModelStage, string[]>

export interface BackendConfig {
  ready?: boolean
  missing?: string[]
  invalid?: string[]
  appId: string
  avatarId: string
  region: string
  sampleRate: number
  serverPort: number
  asrModel?: string | null
  llmModel: string | null
  ttsModel: string | null
  preferredModels?: PreferredModels
  candidateModels?: ModelLists
  primaryOnly?: boolean
  characters: CharacterInfo[]
  scenarios: ScenarioInfo[]
}

export type TurnKind = 'voice' | 'text' | 'dictation' | 'greeting' | 'replay'
export type TurnOutcome = 'pending' | 'completed' | 'interrupted' | 'failed' | 'ignored'
export interface TurnMetrics {
  turnId: string
  sessionId: string
  kind: TurnKind
  teacher: string
  scenario: string
  outcome: TurnOutcome
  quick?: boolean
  transcribed?: boolean
  answered?: boolean
  capped?: boolean
  reason?: string
  submittedAt: number
  lastVoiceAt?: number
  receivedAt?: number
  playingAt?: number
  stoppedAt?: number
  submitToPlayMs?: number
  voiceToPlayMs?: number
  asrMs?: number
  llmFirstTokenMs?: number
  llmFirstSentenceMs?: number
  ttsFirstChunkMs?: number
  totalServerMs?: number
  asrModel?: string
  llmModel?: string
  ttsModel?: string
  ttsEngine?: string
  preferredModels?: PreferredModels
  attemptedModels?: ModelLists
  succeededModels?: Partial<Record<ModelStage, string>>
  fallback?: boolean
  cached?: boolean
  serverMarks?: Record<string, number>
  attempts?: { stage: string; model: string; status: string; reason?: string; fallback: boolean; atMs: number; sentence?: number }[]
}

export interface ChatTurn {
  id: string
  turnId: string
  role: 'user' | 'assistant'
  text: string
  timestamp: string
  teacher?: string
  interrupted?: boolean
  failed?: boolean
  canReplay?: boolean
  completeCaption?: boolean
  cues?: import('./utils/captionPages').CaptionCue[]
}
