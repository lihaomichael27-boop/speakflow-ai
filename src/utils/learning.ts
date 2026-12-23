// Session-local coaching. No remote model, generated user quotation or score.
export interface Evidence {
  id: string
  text: string
  source: 'voice' | 'text' | 'dictation'
}

export interface Suggestion {
  id: string
  original: string
  recommended: string
  reason: string
  target: string
  source: Evidence['source']
}

export interface LearningReview {
  keep?: Evidence
  suggestions: Suggestion[]
  goal: string
  tip: string
}

type Extension = 'responsibility' | 'discussion'
interface Rule {
  find: RegExp
  replace: (match: RegExpExecArray) => string
  target: string | ((match: RegExpExecArray) => string)
  reason: string
  extension?: Extension
}

const gerunds: Record<string, string> = {
  meet: 'meeting', see: 'seeing', hear: 'hearing', discuss: 'discussing',
  join: 'joining', share: 'sharing', learn: 'learning', visit: 'visiting',
  receive: 'receiving', collaborate: 'collaborating', work: 'working',
}

const corrections: Rule[] = [
  {
    // Require a linking verb. "The most responsible of the group" is valid.
    find: /(?:\b(?:am|is|are|was|were|be|been)|['’](?:m|re|s))\s+(?:(?:primarily|personally|directly|mainly|also|solely|fully)\s+)?responsible\s+of(?=\s+[a-z0-9])/i,
    replace: m => m[0].replace(/of$/i, 'for'),
    target: 'responsible for',
    reason: '说明负责的工作时，responsible 后面用 for，再接名词或动名词。',
    extension: 'responsibility',
  },
  {
    // "About" can mean approximately. Do not delete it before a quantity.
    find: /\b(discuss(?:ed|es|ing)?)\s+about(?=\s+(?:the(?!\s+same\b)|this|that|these|those|our|my|your|their|his|her|how|why|what|whether|price|pricing|costs?|budget|delivery|payment|onboarding|marketing|sales|growth|design|strategy|feedback|retention|user|product|launch|risks?|next\s+steps|a\s+(?:new|project|plan|proposal))\b)/i,
    replace: m => m[1],
    target: m => m[1] + ' + 话题',
    reason: 'discuss 可以直接接讨论的话题，前面不用加 about。',
    extension: 'discussion',
  },
  {
    find: /\b(look(?:ing|s|ed)?\s+forward\s+to\s+)(meet|see|hear|discuss|join|share|learn|visit|receive|collaborate|work(?=\s+(?:with|on|for)\b))\b(?=\s+[a-z])/i,
    replace: m => m[1] + gerunds[m[2].toLowerCase()],
    target: m => 'look forward to ' + gerunds[m[2].toLowerCase()],
    reason: 'look forward to 里的 to 是介词，后面接动作时用动词的 -ing 形式。',
  },
  {
    find: /\b(explain(?:ed|s|ing)?)\s+(me|us|them|him|her)(?=\s+(?:why|how|what|whether|when|where|which)\b)/i,
    replace: m => m[1] + ' to ' + m[2],
    target: m => m[1] + ' to ' + m[2],
    reason: '说明向谁解释时，用 explain to someone，再接具体内容。',
  },
  {
    find: /\b(I\s+am|I['’]m|we\s+are|we['’]re)\s+agree\b(?![-a-z])/i,
    replace: m => m[1].split(/[\s'’]/)[0] + ' agree',
    target: 'agree',
    reason: 'agree 本身是动词，可以直接跟在主语后面，不用加 be。',
  },
]

// These are optional spoken alternatives, not corrections. Never infer an
// achievement, a customer, a result or a degree of ownership from a job title.
const conversational: Rule = {
  find: /\b(Can|can)\s+you(?=\s+(?:please|tell|show|help|send|share|give|recommend|confirm)\b)/,
  replace: m => m[1] === 'Can' ? 'Could you' : 'could you',
  target: 'Could you',
  reason: '想让请求更委婉，可以把原句中的 Can you 换成 Could you。',
}
const business: Rule = {
  find: /\b(I|We|we)\s+would\s+like\s+to(?=\s+[a-zA-Z])/,
  replace: m => m[1] + "'d like to",
  target: m => m[1] + '’d like to',
  reason: '口头介绍方案时，可以把原句中的 would 缩读成 ’d，节奏更自然。',
}
const concise: Rule[] = [
  {
    find: /\b(helped|help|helps)\s+to(?=\s+(?:improve|reduce|increase|design|build|create|develop|launch|manage|track|measure|simplify|solve|organize|support|grow|deliver|test|plan|save|make|find|understand)\b)/i,
    replace: m => m[1],
    target: 'help + 动词原形',
    reason: '可以省略原句中 help 后的 to，介绍具体行动时更简洁。',
  },
  {
    find: /\b(I|We|we)\s+made\s+a\s+decision\s+to(?=\s+[a-zA-Z])/,
    replace: m => m[1] + ' decided to',
    target: 'decided to',
    reason: '把原句中的 made a decision to 换成 decided to，句子更紧凑。',
  },
  {
    find: /\b(In|in)\s+order\s+to(?=\s+[a-zA-Z])/,
    replace: m => m[1] === 'In' ? 'To' : 'to',
    target: 'to + 动词原形',
    reason: '表示目的时，in order to 可以简化成 to，方便把重点放在行动上。',
  },
  {
    find: /\b(I|We|we)\s+think\s+that(?=\s+(?:I|we|you|it|he|she|they)\b)/,
    replace: m => m[1] + ' think',
    target: 'think + 从句',
    reason: '日常口语里可以省略原句中 think 后引出从句的 that。',
  },
  {
    find: /\b(I\s+am|We\s+are|we\s+are)(?=\s+[a-zA-Z])/,
    replace: m => m[1][0] === 'I' ? "I'm" : m[1].slice(0, 2) + "'re",
    target: m => m[1][0] === 'I' ? 'I’m' : m[1].slice(0, 2) + '’re',
    reason: '可以把原句中的主语和 be 动词缩读，让口语更自然。',
  },
]

function edit(text: string, rules: Rule[]) {
  for (const rule of rules) {
    const match = rule.find.exec(text)
    if (!match) continue
    const prefix = text.slice(0, match.index)
    const tail = text.slice(match.index + match[0].length)
    const revised = rule.replace(match)
    return {
      recommended: prefix + revised + tail,
      target: typeof rule.target === 'string' ? rule.target : rule.target(match),
      reason: rule.reason, extension: rule.extension,
      oldHead: prefix + match[0], newHead: prefix + revised, tail,
    }
  }
}

// Retain lexical distinctions such as didn't/did, +/- and decimal values.
// Never write this normalized form back to the user's original sentence.
function words(text: string): string[] {
  return text.normalize('NFKC').toLowerCase().replace(/[’‘]/g, "'")
    .match(/[+-]?\d+(?:\.\d+)?|\p{L}+(?:'\p{L}+)*|[%$€£¥+&/<>]/gu) ?? []
}

function keepScore(text: string, tokens: string[], scene: string) {
  if (tokens.length < 3 || !/\b(i|we|our|my|you|this|it)\b/i.test(text)) return 0
  // In an interview keep evidence of work, not questions addressed to the coach.
  if (scene === 'interview' && (/[?？]/.test(text) ||
    /^\s*(?:what|why|how|where|when|which|who|can|could|would|did|do|does)\b/i.test(text))) return 0
  const action = /\b(led|built|created|designed|developed|tested|launched|managed|improved|simplified|organized|implemented|reduced|increased|delivered|grew|achieved|solved|worked|helped|offer|provide|support|recommend|planned|enjoyed)\b/i.test(text)
  const structure = /\b(am|is|are|was|were|have|has|had|would|could|can|will|like|enjoy|think|need|want|prefer)\b/i.test(text)
  if (!action && (!structure || tokens.length < 4)) return 0
  const work = scene === 'interview' && /\b(?:responsible for|project|team|product|client|customers?|users?|role|results?|sales|revenue|costs?|launch|conversion|retention)\b/i.test(text)
  return (action ? 4 : 1) + (work ? 2 : 0) + Number(/\d|\bbecause\b/i.test(text)) + Number(tokens.length >= 5)
}

const meaningTarget = 'bored / boring'
const unfinishedSo = /([.!])\s+so(?:\.+|…)?\s*$/i

// Restrict the choice to a standalone adjective. "I'm boring a hole" is a verb.
function meaningChoices(text: string) {
  const match = /^\s*i(?:\s+am|['’]m)\s+boring(\s+(?:right now|now|today))?[.!]?\s*$/i.exec(text)
  if (!match) return
  return ['bored','boring'].map(word => "I'm " + word + (match[1] ?? '') + '.')
}

const goals: Record<string, string> = {
  interview: '用第一人称说清你亲自做了什么，再补一句可以验证的结果。',
  daily_talk: '用一句话自然回应对方，再问一个与当前话题有关的简短问题。',
  biz_pitch: '先说清产品能给客户带来什么好处，再用一个问题确认客户最关心的条件。',
}

// When a paraphrase would change the facts, coach the learner on how to
// extend their own answer. Never supply a made-up outcome or a target score.
function extensionTip(scene:string, keep?:Evidence) {
  if (!keep) return '这次还没有适合直接改写的句子。可以选一个具体细节，试着用完整的一句话说出来。'
  const text=keep.text
  if (scene==='daily_talk') return /\?\s*$/.test(text)
    ? '提问前可以先分享一件自己的小事，让对方更容易接话。'
    : '试着在这句话后面加一句 “How about you?”，把话题自然地交给对方。'
  if (scene==='biz_pitch') return /\b(price|pricing|cost|budget)\b/i.test(text)
    ? '谈完价格，可以再确认客户更关心预算、交付时间，还是服务范围。'
    : '接着说说这对客户有什么用。可以用 “That means you can…” 引出一个具体使用场景。'
  if (/^\s*we\b/i.test(text)) return '这句话说的是团队做了什么。下一句试着以 “I” 开头，说清其中哪一步由你负责。'
  if (/\d|\b(result|reduced|improved|increased)\b/i.test(text)) return '试着补充当时遇到的难点，解释你为什么选择这个做法。'
  return '接着讲讲行动带来的变化。可以用 “As a result, …” 引出一个你实际观察到的结果。'
}

export function learn(sceneId: string, evidence: Evidence[]): LearningReview {
  const optional = sceneId === 'daily_talk' ? [conversational, ...concise, business]
    : sceneId === 'biz_pitch' ? [business, ...concise, conversational] : [...concise, business, conversational]
  const fixes: Suggestion[] = []
  const alternatives: Suggestion[] = []
  const keepers: { entry: Evidence; score: number }[] = []
  const seen = new Set<string>()
  for (const entry of evidence) {
    if (!entry?.id || typeof entry.text !== 'string' || !['voice', 'text', 'dictation'].includes(entry.source)) continue
    const text = entry.text
    const tokens = words(text)
    if (/["“”]|\bNO_SPEECH\b/i.test(text) || seen.has(entry.id)) continue
    const sentence = text.replace(unfinishedSo, '$1')
    const choices = meaningChoices(sentence)
    // A complete contracted sentence like "I'm boring." has just two tokens.
    if (tokens.length < 3 && !choices) continue
    seen.add(entry.id)
    const fragment = sentence !== text
    const suffix = fragment ? ' 末尾的 So 没有引出后文。可先省略，或接着说出结果。' : ''
    if (choices) {
      if (!alternatives.some(s => s.target === meaningTarget)) alternatives.unshift({
        id: entry.id, source: entry.source, original: text, target: meaningTarget,
        recommended: choices.join(' / '),
        reason: '按你的意思选一句复练。自己感到无聊用 bored，自己让人觉得无聊用 boring。' + suffix,
      })
      continue
    }
    const correction = edit(sentence, corrections)
    if (!correction && !fragment) {
      const score = keepScore(text, tokens, sceneId)
      if (score) keepers.push({ entry, score })
    }
    const first = correction ?? edit(sentence, optional)
    if (!first && fragment && keepScore(sentence, words(sentence), sceneId) &&
        !alternatives.some(s => s.target === 'So')) {
      alternatives.push({ id:entry.id, source:entry.source, original:text,
        target:'So', recommended:sentence, reason:suffix.trim() })
    }
    if (!first) continue
    const second = correction && edit(first.recommended, corrections)
    // Avoid presenting an incomplete fix for a sentence full of mixed issues.
    if (second && edit(second.recommended, corrections)) continue
    const target = second && second.target !== first.target ? first.target + ' · ' + second.target : first.target
    const list = correction ? fixes : alternatives
    if (list.some(item => item.target.toLowerCase() === target.toLowerCase())) continue
    list.push({
      id: entry.id, original: text, source: entry.source, target,
      recommended: second?.recommended ?? first.recommended,
      reason: (second && second.reason !== first.reason ? first.reason + second.reason : first.reason) + suffix,
    })
  }
  const suggestions = fixes.length ? fixes.slice(0, 3) : alternatives.slice(0, 1)
  const keep = keepers.filter(k => !suggestions.some(s => s.id === k.entry.id))
    .sort((a, b) => b.score - a.score)[0]?.entry
  const goal = Object.hasOwn(goals, sceneId) ? goals[sceneId] : goals.interview
  return { ...(keep ? { keep } : {}), suggestions, goal, tip:extensionTip(sceneId,keep) }
}

const same = (a: string[], b: string[]) => a.length === b.length && a.every((token, i) => token === b[i])

// Permit a small set of elaborations while preserving the original topic.
// No token overlap score: a changed person, number, product, polarity or an
// additional clause must not earn credit just for repeating two target words.
function sameTopic(original: string[], retry: string[], extension: Extension) {
  const stripArticle = (list: string[]) => list[0] === 'the' ? list.slice(1) : list
  const topic = stripArticle(original)
  if (!topic.length || topic.some(t => !/^[a-z]+$/.test(t))) return false
  let candidate = stripArticle(retry)
  if (extension === 'responsibility' && candidate[0] !== topic[0] &&
      (!topic[0].endsWith('ing') || topic[0] === 'onboarding') &&
      /^(handling|managing|improving|coordinating|organizing|supporting|planning|overseeing)$/.test(candidate[0])) {
    candidate = stripArticle(candidate.slice(1))
  }
  if (topic[0] === 'onboarding' && /^(user|customer|client)$/.test(candidate[0])) candidate = candidate.slice(1)
  if (same(topic, candidate)) return true
  const extra = candidate.at(-1)
  if (!same(topic, candidate.slice(0, -1))) return false
  if (topic.at(-1) === 'onboarding') return /^(process|flow|experience)$/.test(extra ?? '')
  if (topic.at(-1) === 'launch') return /^(plan|timeline|details)$/.test(extra ?? '')
  if (topic.at(-1) === 'pricing') return /^(options|strategy|details)$/.test(extra ?? '')
  return false
}

export function compareExpression(item: Suggestion, transcript: string): 'adopted' | 'retry' | 'uncertain' {
  const said = words(transcript)
  const before = words(item.original)
  const after = words(item.recommended)
  if (!said.length || !before.length || !after.length || same(before, after)) return 'uncertain'
  if (item.target === meaningTarget) {
    const choices = meaningChoices(item.original.replace(unfinishedSo, '$1'))
    const spoken = words(transcript.replace(/^\s*i\s+am\b/i, "I'm"))
    if (choices?.some(choice => same(spoken, words(choice)))) return 'adopted'
    return same(said, before) ? 'retry' : 'uncertain'
  }
  if (same(said, after)) return 'adopted'
  if (same(said, before)) return 'retry'
  const change = edit(item.original, corrections)
  if (!change?.extension || change.recommended !== item.recommended) return 'uncertain'
  const matches = (head: string) => {
    const start = words(head)
    return same(start, said.slice(0, start.length)) &&
      sameTopic(words(change.tail), said.slice(start.length), change.extension!)
  }
  return matches(change.newHead) ? 'adopted' : matches(change.oldHead) ? 'retry' : 'uncertain'
}
