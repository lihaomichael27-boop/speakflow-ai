// Never concatenate unvalidated values into upstream origins or public JSON.
export function credential(name: string) {
  const value = process.env[name]?.trim() || ''
  return /^(?:your[_-]|replace[_-]?me|<[^>]*>|changeme)/i.test(value) ? '' : value
}

function publicId(name: string) {
  const value = credential(name)
  if (!/^[a-z0-9][a-z0-9_.-]{0,127}$/i.test(value) || /^(sk-|AIza|Bearer)/i.test(value)) return ''
  for (const secret of ['SPATIUS_API_KEY','DASHSCOPE_API_KEY','GEMINI_API_KEY','DEEPSEEK_API_KEY']) {
    if (value === credential(secret)) return ''
  }
  return value
}

export function getDashScopeHost() {
  const host = (process.env.DASHSCOPE_API_HOST || '').trim().toLowerCase()
    .replace(/^(?:https|wss):\/\//, '').replace(/\/$/, '')
  if (!host && !process.env.DASHSCOPE_API_HOST?.trim()) return 'dashscope.aliyuncs.com'
  const workspace = /^(?:[a-z0-9][a-z0-9-]{0,62}\.){1,4}maas\.aliyuncs\.com$/
  const standard = /^dashscope(?:-intl|-us)?\.aliyuncs\.com$/
  if (!host.startsWith('your_') && (workspace.test(host) || standard.test(host))) return host
  throw new Error('DASHSCOPE_API_HOST 配置不正确')
}

export function getEnvConfig() {
  const region = process.env.SPATIUS_REGION?.trim().toLowerCase() || 'auto'
  const avatar = process.env.SPATIUS_AVATAR_ID?.trim()
  return {
    spatiusAppId: publicId('SPATIUS_APP_ID'),
    spatiusApiKey: credential('SPATIUS_API_KEY'),
    spatiusAvatarId: avatar ? publicId('SPATIUS_AVATAR_ID') : 'd51ab422-3db7-47cc-afa8-7273b02bc70b',
    spatiusRegion: /^(?:auto|[a-z]{2,10}(?:-[a-z0-9]{1,12}){1,3})$/.test(region) ? region : '',
    dashscopeKey: credential('DASHSCOPE_API_KEY'),
    geminiKey: credential('GEMINI_API_KEY'),
    deepseekKey: credential('DEEPSEEK_API_KEY'),
  }
}

export function readiness(invalidModels: string[], primaryOnly: boolean) {
  const cfg = getEnvConfig()
  const missing: string[] = []
  const invalid = [...invalidModels]
  if (!credential('SPATIUS_APP_ID')) missing.push('SPATIUS_APP_ID')
  else if (!cfg.spatiusAppId) invalid.push('SPATIUS_APP_ID')
  if (!cfg.spatiusApiKey) missing.push('SPATIUS_API_KEY')
  if (!cfg.spatiusAvatarId) invalid.push('SPATIUS_AVATAR_ID')
  if (!cfg.spatiusRegion) invalid.push('SPATIUS_REGION')
  if (!cfg.dashscopeKey && (primaryOnly || !cfg.geminiKey)) {
    missing.push(primaryOnly ? 'DASHSCOPE_API_KEY' : 'DASHSCOPE_API_KEY 或 GEMINI_API_KEY')
  }
  if (cfg.dashscopeKey) {
    try { getDashScopeHost() } catch { invalid.push('DASHSCOPE_API_HOST') }
  }
  return { ready: !missing.length && !invalid.length, missing, invalid }
}
