export function cleanSpokenText(raw: string): string {
  return raw
    .replace(/[*#_`~>[\]]+/g, '')
    .replace(/\s+/g, ' ')
    .trim()
}

const NOISE_HALLUCINATIONS = new Set([
  'no_speech',
  '[no_speech]',
  'silence',
  '[silence]',
  'noise',
  '[noise]',
  'uh',
  'um',
  'ah',
  'oh',
  'hmm',
  'mm',
  'huh',
  'thanks for watching',
])

export function isValidHeardSpeech(rawHeard: string, rms: number): string {
  const cleaned = rawHeard.replace(/^HEARD:\s*/i, '').trim()
  // Barge-in has already stopped playback. A pause alone needs no reply.
  // Match the whole transcript so a clarification starting with 嗯 stays intact.
  const spoken = cleanSpokenText(cleaned)
  if (/^[\s\p{P}]*嗯[嗯\s\p{P}]*$/u.test(spoken)) return ''
  const normalized = cleaned.toLowerCase().replace(/[.?!,]+$/g, '').trim()
  if (
    !normalized ||
    cleaned.toUpperCase().includes('NO_SPEECH') ||
    NOISE_HALLUCINATIONS.has(normalized) ||
    (normalized.length < 2 && rms < 0.02)
  ) {
    return ''
  }
  return spoken
}
