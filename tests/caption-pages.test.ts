import {test} from 'node:test'
import assert from 'node:assert/strict'
import {captionPages, pageIndex} from '../src/utils/captionPages.ts'

const first='We started by asking new users what slowed them down.'
const second='We simplified sign-up, and completion rose by twelve percentage points.'
const last='What change would you test next?'
const en=[first,second,last].join(' ')
const cues=[{end:first.length,endMs:5400},{end:en.indexOf(last)-1,endMs:12500},{end:en.length,endMs:15000}]
const fit=(n:number)=>(s:string)=>Array.from(s).length<=n
const dense=(s:string)=>s.replace(/\s/g,'')
test('A short caption stays on one page, including the full second sentence',()=>{
  assert.deepEqual(captionPages(en,en,cues,fit(240)),[{text:en,startMs:0}])
})
test('Show all three spoken sentences and stop on the final page after playback',()=>{
  const pages=captionPages(en,en,cues,fit(78))
  assert.deepEqual(pages.map(p=>p.text),[first,second,last])
  assert.deepEqual(pages.map(p=>p.startMs),[0,5400,12500])
  assert.equal(pageIndex(pages,5399,false),0)
  assert.equal(pageIndex(pages,5400,false),1)
  assert.equal(pageIndex(pages,12499,false),1)
  assert.equal(pageIndex(pages,12500,false),2)
  assert.equal(pageIndex(pages,0,true),2)
})
test('Translated sentences with different lengths share the same boundaries when aligned',()=>{
  const zh='我们先找出注册时最费时间的环节。我们简化了注册，完成率提高了十二个百分点。你下次想试什么改动？'
  const pages=captionPages(zh,en,cues,fit(22))
  assert.deepEqual(pages.map(p=>p.startMs),[0,5400,12500])
  assert.equal(pages.map(p=>p.text).join(''),zh)
})
test('A very long single sentence, partial timings and a differently split translation retain all text',()=>{
  for(const width of [9,18,27,42])for(const text of [en,second,'实际播放中遇到超长的句子也应该显示到最后一个字，不应因为切换显示宽度丢失字幕。',
      'AlphaBetaGammaDeltaEpsilon'.repeat(5)+' ✨🧑‍💻']) {
    for (const path of [undefined,[],[{end:2,endMs:20}], [{end:en.length,endMs:-1}], cues]) {
      const pages=captionPages(text,en,path,fit(width))
      assert.equal(dense(pages.map(p=>p.text).join('')),dense(text))
      assert.ok(pages.every((p,i)=>p.text && fit(width)(p.text) && Number.isFinite(p.startMs) &&
        (!i || p.startMs>=pages[i-1].startMs)))
      assert.equal(pageIndex(pages,0,true),pages.length-1)
    }
  }
})
test('An answer without sentence timestamps still advances beyond its opening words',()=>{
  const pages=captionPages(en,en,undefined,fit(60))
  assert.equal(pages[0].startMs,0)
  assert.ok(pages.length>1)
  assert.ok(pages.at(-1)?.text.endsWith('next?'))
  assert.equal(pageIndex(pages,25000,false),pages.length-1)
})

test('A short preface and main clause share their real clip boundary in both languages',()=>{
  const phrases=['Sure. We saw a problem.','We simplified the form.','How did you help?']
  const source=phrases.join(' ')
  const marks=phrases.map((s,i)=>({end:source.indexOf(s)+s.length,endMs:[5100,12000,15000][i]}))
  const translated='当然。我们发现了一个问题。我们简化了表格。你帮了什么忙？'
  const pages=captionPages(translated,source,marks,fit(70),true)
  assert.deepEqual(pages,[
    {text:'当然。我们发现了一个问题。',startMs:0},
    {text:'我们简化了表格。',startMs:5100},
    {text:'你帮了什么忙？',startMs:12000}
  ])
  assert.equal(pages.map(p=>p.text).join(''),translated)
  assert.equal(captionPages(translated,source,marks,fit(70)).length,1)
})
