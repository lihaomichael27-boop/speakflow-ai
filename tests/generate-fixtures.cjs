// Optional offline input generator. Use a separate installation of mespeak 2.0.2.
// NODE_PATH=/path/to/tts/node_modules node tests/generate-fixtures.cjs ../fixtures
const meSpeak = require('mespeak')
const fs = require('node:fs')
const path = require('node:path')
if (!process.argv[2]) throw Error('Supply an empty fixture directory')
const dir = path.resolve(process.argv[2])
const sentences = {
  original: 'I was responsible of onboarding.', corrected: 'I was responsible for onboarding.',
  thankyou: 'Thank you.',
  fern: 'I was responsible of onboarding for a notes app called Fern.',
  flow: 'Actually, let me correct that. The project was called Flow, not Fern.',
  echo: 'That sounds like a really interesting project. Could you tell me more about your contribution?',
  signup: 'We cut signup from five steps to three. Completion rose from forty to fifty percent.',
}
fs.mkdirSync(dir, { recursive: true })
meSpeak.loadConfig(require("mespeak/src/mespeak_config.json"))
meSpeak.loadVoice(require('mespeak/voices/en/en-us.json'))
for (const [name, sentence] of Object.entries(sentences)) {
  const data = meSpeak.speak(sentence, { speed: 165, rawdata: 'arraybuffer' })
  fs.writeFileSync(path.join(dir, name + '.wav'), Buffer.from(data), { flag: 'wx' })
}
