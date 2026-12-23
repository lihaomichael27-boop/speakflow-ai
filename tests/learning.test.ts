import assert from 'node:assert/strict'
import { test } from 'node:test'
import { compareExpression, learn, type Evidence } from '../src/utils/learning.js'

const speech = (text: string, id = 'a', source: Evidence['source'] = 'voice'): Evidence => ({ text, id, source })
function suggestion(text: string, scene = 'interview') {
  const { suggestions } = learn(scene, [speech(text)])
  assert.equal(suggestions.length, 1, text)
  return suggestions[0]
}

test('empty or fragmentary evidence never produces invented quotations, success, or a grade', () => {
  for (const scene of ['interview', 'biz_pitch', 'daily_talk', 'unknown']) {
    for (const items of [[], [speech(' ')], [speech('Thank you.')], [speech('[NO_SPEECH]')]]) {
      const result = learn(scene, items)
      assert.deepEqual(result.suggestions, [])
      assert.equal(result.keep, undefined)
      assert.ok(result.goal.length)
      assert.doesNotMatch(result.goal, /等级|评分|百分比|%/)
    }
  }
  assert.equal(new Set(['interview', 'biz_pitch', 'daily_talk'].map(id => learn(id, []).goal)).size, 3)
})

test('review quotes an actual sentence, preserves formatting, numbers, names, provenance and evidence IDs', () => {
  const original = speech('  I was responsible of Flow’s launch in 2025, with a $12.5K budget.  ', 'fix', 'dictation')
  const keep = speech('We simplified the onboarding process.', 'contribution')
  const before = structuredClone([original, keep])
  const result = learn('interview', [original, keep])
  assert.deepEqual(result.keep, keep)
  assert.equal(result.suggestions.length, 1)
  const item = result.suggestions[0]
  assert.equal(item.original, original.text)
  assert.equal(item.recommended, '  I was responsible for Flow’s launch in 2025, with a $12.5K budget.  ')
  assert.equal(item.id, 'fix')
  assert.equal(item.source, 'dictation')
  assert.equal(item.target, 'responsible for')
  assert.match(item.reason, /负责/)
  assert.deepEqual([original, keep], before)
})

test('only one suggestion per target, up to three, prioritizing corrections over optional polishing', () => {
  const items = [
    speech('I helped to design the site.', 'style'),
    speech('I was responsible of onboarding.', 'first'),
    speech('I am responsible of the beta.', 'repeat'),
    speech('We discussed about the price.', 'price', 'text'),
    speech('I look forward to seeing you.', 'fine'),
    speech('I am looking forward to meet you.', 'meet'),
    speech('Can you explain me what happened?', 'extra'),
  ]
  const result = learn('interview', items)
  assert.deepEqual(result.suggestions.map(s => s.id), ['first', 'price', 'meet'])
  assert.equal(result.suggestions[1].source, 'text')
  for (const item of result.suggestions) assert.equal(item.original, items.find(e => e.id === item.id)?.text)
  assert.notEqual(result.keep?.id, 'repeat')
})

test('handles two independent corrections in a single utterance without suggesting remaining mistakes', () => {
  const item = suggestion('I was responsible of onboarding and we discussed about the launch.')
  assert.equal(item.recommended, 'I was responsible for onboarding and we discussed the launch.')
  assert.equal(compareExpression(item, item.recommended), 'adopted')
  assert.equal(compareExpression(item, 'I was responsible for onboarding and we discussed about the launch.'), 'uncertain')
})

test('common collocations in the three scenes have specific, bounded edits', () => {
  for (const [scene, original, expected] of [
    ['interview', 'I was responsible of onboarding.', 'I was responsible for onboarding.'],
    ['interview', 'We were mainly responsible of the pilot.', 'We were mainly responsible for the pilot.'],
    ['daily_talk', 'I am looking forward to see you.', 'I am looking forward to seeing you.'],
    ['daily_talk', 'I look forward to hear from you.', 'I look forward to hearing from you.'],
    ['daily_talk', 'Can you explain me how to get there?', 'Can you explain to me how to get there?'],
    ['biz_pitch', 'We discussed about the price.', 'We discussed the price.'],
    ['biz_pitch', 'Let’s discuss about payment terms.', 'Let’s discuss payment terms.'],
    ['biz_pitch', 'I look forward to work with your team.', 'I look forward to working with your team.'],
    ['biz_pitch', 'I am agree with your plan.', 'I agree with your plan.'],
  ]) {
    const item = suggestion(original, scene)
    assert.equal(item.recommended, expected)
    assert.equal(compareExpression(item, expected), 'adopted')
    assert.equal(compareExpression(item, original), 'retry')
  }
})

test('correct language can receive an optional, natural alternative without inventing details', () => {
  for (const [scene, original, expected] of [
    ['interview', 'I helped to improve signup.', 'I helped improve signup.'],
    ['interview', 'I made a decision to launch Flow.', 'I decided to launch Flow.'],
    ['interview', 'I am a product analyst.', "I'm a product analyst."],
    ['daily_talk', 'Can you tell me where the station is?', 'Could you tell me where the station is?'],
    ['biz_pitch', 'We would like to share the pricing options.', "We'd like to share the pricing options."],
  ]) {
    const item = suggestion(original, scene)
    assert.equal(item.recommended, expected)
    assert.match(item.reason, /原句/)
    assert.equal(compareExpression(item, expected.replace("'", '’')), 'adopted')
    assert.equal(compareExpression(item, expected.replace(/\s+\w+[.?]$/, ' something.')), 'uncertain')
  }
})

test('does not overcorrect quotations, approximations, comparatives or valid prepositions', () => {
  for (const text of [
    'We discussed about 20 designs.', 'We discussed about a dozen proposals.',
    'We discussed about the same number of bids.', 'We discussed the launch.',
    'She was the most responsible of the group.', 'I was responsible to the director.',
    'I was responsible for development.', 'I look forward to meeting you.',
    'They said “we discussed about the launch” was incorrect.',
  ]) assert.equal(learn('interview', [speech(text)]).suggestions.length, 0, text)
})

test('practice credits the intended phrase in context, including conservative topic elaboration', () => {
  const item = suggestion('I was responsible of onboarding.')
  for (const said of [
    'i WAS responsible for ONBOARDING!', 'I was responsible for improving onboarding.',
    'I was responsible for the user onboarding process.', 'I was responsible for customer onboarding.',
  ]) assert.equal(compareExpression(item, said), 'adopted', said)
  assert.equal(compareExpression(item, 'I was responsible of user onboarding.'), 'retry')
  const discussion = suggestion('We discussed about the launch.', 'biz_pitch')
  assert.equal(compareExpression(discussion, 'we discussed the launch timeline'), 'adopted')
  assert.equal(compareExpression(discussion, 'we discussed about the launch timeline'), 'retry')
})

test('rejects isolated words, competing errors, shifted subjects, negative or conflicting claims', () => {
  const item = suggestion('I was responsible of onboarding.')
  for (const said of [
    '', '  ', 'responsible for', 'I was responsible for', 'We were responsible for onboarding.',
    'I was not responsible for onboarding.', 'I was never responsible for onboarding.',
    'I was responsible for not onboarding.', 'I was responsible for offboarding.',
    'I was responsible for sales.', 'I was responsible for onboarding in 2019.',
    'I was responsible of onboarding but she was responsible for training.',
    'I was responsible for onboarding and responsible of marketing.',
    'I was responsible for onboarding. No, I was not.', 'I am responsible for onboarding.',
  ]) assert.equal(compareExpression(item, said), 'uncertain', said)
})

test('a changed product, sign, quantity or unit cannot be rescued by the correct collocation', () => {
  const item = suggestion('I was responsible of Flow and reduced costs by 12.5%.')
  assert.equal(compareExpression(item, 'i was responsible for flow and reduced costs by 12.5%'), 'adopted')
  for (const changed of [
    ['Flow', 'Fern'], ['12.5', '125'], ['12.5', '-12.5'], ['%', ''], ['12.5', '15.2'],
    ['reduced', 'increased'], ['I was', 'He was'], ['costs', 'revenue'],
  ]) assert.equal(compareExpression(item, item.recommended.replace(changed[0], changed[1])), 'uncertain')
})

test('a clear answer can be extended without fabricating a correction, a fact or a result',()=>{
  for (const [scene,text,match] of [
    ['interview','We simplified the onboarding process.',/团队/],
    ['interview','I increased activation by 5%.',/为什么/],
    ['daily_talk','I enjoyed the concert.',/How about you/],
    ['biz_pitch','Our pricing is flexible.',/预算/],
  ] as const) {
    const result=learn(scene,[speech(text)])
    assert.equal(result.keep?.text,text)
    assert.equal(result.suggestions.length,0)
    assert.match(result.tip,match)
    assert.doesNotMatch(result.tip,/\d|%/)
  }
})

test('choose the intended sense of boring without endorsing a fragment or requiring both readings', () => {
  const original = 'I am boring now. So.'
  const item = suggestion(original, 'daily_talk')
  assert.equal(item.original, original)
  assert.equal(item.recommended, "I'm bored now. / I'm boring now.")
  assert.match(item.reason, /选一句/)
  assert.match(item.reason, /自己感到无聊用 bored/)
  assert.match(item.reason, /让人觉得无聊用 boring/)
  assert.match(item.reason, /末尾的 So/)
  assert.doesNotMatch(item.reason, /原句.*正确/)
  for (const text of ["I'm bored now.", "I’m boring now.", 'I am bored now.', 'I am boring now.']) {
    assert.equal(compareExpression(item, text), 'adopted')
  }
  assert.equal(compareExpression(item, original), 'retry')
  for (const text of [item.recommended, 'I was bored now.', 'We are boring now.', "I'm not bored now.", 'I am bored today.']) {
    assert.equal(compareExpression(item, text), 'uncertain')
  }
})

test('the short contracted sentence still gets both meanings without allowing general fragments', () => {
  for (const text of ["I'm boring.", 'I’m boring.', 'I am boring.']) {
    const item = suggestion(text, 'daily_talk')
    assert.equal(item.recommended, "I'm bored. / I'm boring.")
    assert.equal(compareExpression(item, "I'm bored."), 'adopted')
    assert.equal(compareExpression(item, 'I am boring.'), 'adopted')
  }
  assert.equal(learn('daily_talk', [speech('I am')]).suggestions.length, 0)
})

test('do not infer a feeling from a verb, another subject, or an extended statement', () => {
  for (const text of ['I am boring a hole.', 'I am boring the audience.', 'I am bored.', 'We are boring today.']) {
    const item = suggestion(text, 'daily_talk')
    assert.doesNotMatch(item.reason, /整句|原句也正确|选一句/)
    assert.doesNotMatch(item.recommended, /\//)
  }
  const choice = suggestion('I’m boring right now.', 'daily_talk')
  assert.match(choice.recommended, /bored right now/)
  assert.doesNotMatch(choice.reason, /末尾的 So/)
})

test('preserve the original quote but practice a complete sentence without an isolated trailing So', () => {
  const item = suggestion('I enjoyed the concert. So.', 'daily_talk')
  assert.equal(item.original, 'I enjoyed the concert. So.')
  assert.equal(item.recommended, 'I enjoyed the concert.')
  assert.equal(compareExpression(item, item.recommended), 'adopted')
  assert.equal(compareExpression(item, item.original), 'retry')
  assert.equal(suggestion('I am free. So I can come.', 'daily_talk').recommended, "I'm free. So I can come.")
  assert.equal(suggestion('I am free. So?', 'daily_talk').recommended, "I'm free. So?")
})

test('interview review keeps a work statement ahead of questions and unrelated conversational details', () => {
  const question = speech('What did I say I was planning for the weekend?', 'q')
  const work = speech('I was responsible for customer support.', 'w')
  const personal = speech('I enjoyed the show because I love music.', 'p')
  assert.equal(learn('interview', [question]).keep, undefined)
  assert.equal(learn('interview', [question, personal, work]).keep?.id, work.id)
  assert.equal(learn('daily_talk', [question]).keep?.id, question.id)
})
