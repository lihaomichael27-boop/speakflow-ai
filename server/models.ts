import { credential } from './config.js'

// This is the single source for both configuration reporting and request order.
// Read lazily so the entry point can load the environment once before first use.
const settings = {
  DASHSCOPE_ASR_MODEL: ['qwen3-asr-flash', /^qwen[\d.]*-asr-/i],
  DASHSCOPE_LLM_MODEL: ['deepseek-v4.1-flash', /^(?!.*-(?:tts|asr)(?:-|$))(?:deepseek|qwen|qwq|qvq|glm|kimi|moonshot|minimax|llama|baichuan|tongyi|yi)(?:\d|[._-])/i],
  DASHSCOPE_TTS_MODEL: ['cosyvoice-v3-flash', /^cosyvoice-/i],
  DEEPSEEK_MODEL: ['deepseek-chat', /^deepseek-/i],
  GEMINI_LLM_MODEL: ['gemini-3.1-flash-lite', /^gemini-(?!.*-tts(?:-|$))/i],
  GEMINI_TTS_MODEL: ['gemini-3.8-flash-tts', /^gemini-.+-tts(?:-|$)/i],
} as const

type Field = keyof typeof settings
type Provider = 'dashscope' | 'deepseek' | 'gemini' | 'translate'
export type ModelChoice = {
  provider: Provider
  model: string
  enabled: boolean
  fallback: boolean
}

function readModel(field: Field): string | undefined {
  const [standard, family] = settings[field]
  const id = process.env[field]?.trim()
  if (!id) return standard
  // These identifiers are displayed in the browser. Never relay a URL,
  // credential, or arbitrary free text accidentally placed in a model field.
  if (!family.test(id) || !/^[a-z][a-z0-9._-]{1,95}$/i.test(id) || /(?:sk-|AIza|Bearer|api[_-]?key)/i.test(id)) return
  for (const key of ['DASHSCOPE_API_KEY', 'GEMINI_API_KEY', 'DEEPSEEK_API_KEY', 'SPATIUS_API_KEY', 'SPATIUS_APP_ID']) {
    const value = process.env[key]?.trim()
    if (value && (value === id || (value.length >= 8 && id.includes(value)))) return
  }
  return id
}

export function getInvalidModelFields(): string[] {
  return (Object.keys(settings) as Field[]).filter(key => !readModel(key))
}

export function getModelPlan() {
  const primaryOnly = process.env.SPEAKFLOW_PRIMARY_ONLY === '1'
  const available = {
    dashscope: !!credential('DASHSCOPE_API_KEY'),
    gemini: !!credential('GEMINI_API_KEY'),
    deepseek: !!credential('DEEPSEEK_API_KEY'),
    translate: true,
  }
  function order(...groups: [Provider, (string | undefined)[]][]) {
    const choices: ModelChoice[] = []
    const seen = new Set<string>()
    for (const [provider, names] of groups) {
      if (primaryOnly && provider !== 'dashscope') continue
      for (const model of primaryOnly ? names.slice(0, 1) : names) {
        if (!model || seen.has(model)) continue
        const enabled = available[provider]
        if (enabled) seen.add(model)
        choices.push({ provider, model, enabled, fallback: choices.some(choice => choice.enabled) })
      }
    }
    return choices
  }
  const gemini = [readModel('GEMINI_LLM_MODEL'), 'gemini-3.5-flash-lite']
  const asr = order(['dashscope', [readModel('DASHSCOPE_ASR_MODEL')]], ['gemini', gemini])
  const llm = order(
    ['dashscope', [readModel('DASHSCOPE_LLM_MODEL'), settings.DASHSCOPE_LLM_MODEL[0], 'qwen-plus', 'qwen3.8-flash']],
    ['deepseek', [readModel('DEEPSEEK_MODEL')]],
    ['gemini', gemini],
  )
  const tts = order(
    ['dashscope', [readModel('DASHSCOPE_TTS_MODEL')]],
    ['translate', ['Google-Translate']],
    ['gemini', [readModel('GEMINI_TTS_MODEL'), 'gemini-3.1-flash-tts-preview']],
  )
  return { primaryOnly, asr, llm, tts }
}

export function getModelSummary() {
  const plan = getModelPlan()
  const names = (choices: ModelChoice[]) => choices.filter(c => c.enabled).map(c => c.model)
  const candidateModels = { asr: names(plan.asr), llm: names(plan.llm), tts: names(plan.tts) }
  const asrModel = candidateModels.asr[0] ?? null
  const llmModel = candidateModels.llm[0] ?? null
  const ttsModel = candidateModels.tts[0] ?? null
  return {
    asrModel, llmModel, ttsModel, primaryOnly: plan.primaryOnly, candidateModels,
    preferredModels: { asr: asrModel, llm: llmModel, tts: ttsModel },
  }
}
