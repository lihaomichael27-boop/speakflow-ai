import { test, beforeEach, afterEach, mock } from 'node:test'
import assert from 'node:assert/strict'
import { setImmediate as tick } from 'node:timers/promises'
import { PracticeTranslations, translationKey } from '../src/utils/translations.js'

const base={role:'assistant' as const, id:'m', turnId:'t', teacher:'Halima', text:'How are you?', timestamp:'12:00'}
const requests:{text:string;signal:AbortSignal;resolve:(response:Response)=>void}[]=[]
let store:PracticeTranslations
beforeEach(()=>{
  requests.length=0
  store=new PracticeTranslations()
  mock.method(globalThis,'fetch',(url:string,init:RequestInit)=>{
    assert.equal(url,'/api/translate')
    assert.equal(init.method,'POST')
    const json=JSON.parse(String(init.body))
    assert.deepEqual(Object.keys(json),['text'])
    // Intentionally return responses even after abort to exercise stale callbacks.
    return new Promise<Response>(resolve=>requests.push({text:json.text,signal:init.signal!,resolve}))
  })
})
afterEach(()=>{store.cancel();mock.restoreAll()})
async function resolve(i:number,translation:string){
  requests[i].resolve(Response.json({translation}))
  await tick()
}
test('translation identity includes session, message, teacher, turn and original text',()=>{
  const key=translationKey(base,'s1')
  assert.notEqual(key,translationKey(base,'s2'))
  for(const field of ['teacher','id','turnId','text']){
    assert.notEqual(key,translationKey({...base,[field]:'changed'},'s1'))
  }
})
test('one in-flight request and one result for all readers in a single practice',async()=>{
  const off=store.watch('1',base.text,'single')
  await tick()
  off()
  const close=store.watch('1',base.text,'caption')
  const hide=store.watch('1',base.text,'history')
  await tick()
  assert.equal(requests.length,1)
  assert.equal(requests[0].signal.aborted,false)
  await resolve(0,'你好吗？')
  close();hide()
  await tick()
  store.watch('1',base.text,'single')
  await tick()
  assert.equal(requests.length,1)
  assert.deepEqual(store.read('1'),{kind:'ready',text:'你好吗？'})
  assert.equal(new PracticeTranslations().read('1'),undefined)
})
test('current captions and explicitly selected rows take priority over history',async()=>{
  store.watch('old','Old','history')
  store.watch('chosen','Chosen','single')
  store.watch('now','Current','caption')
  await tick()
  assert.deepEqual(requests.map(r=>r.text),['Current'])
  await resolve(0,'当前')
  assert.deepEqual(requests.map(r=>r.text),['Current','Chosen'])
  await resolve(1,'已选')
  assert.equal(requests[2].text,'Old')
  await resolve(2,'过去')
})
test('closing translation removes queued and ongoing requests even when the provider returns late',async()=>{
  const off=store.watch('1','Old','caption')
  const hide=store.watch('2','Hidden','history')
  await tick()
  off();hide()
  await tick()
  assert.equal(requests[0].signal.aborted,true)
  assert.equal(requests.length,1)
  store.watch('1','Old','caption')
  await tick()
  await resolve(0,'迟到的响应')
  assert.equal(store.read('1'),undefined)
  await resolve(1,'明确的新请求')
  assert.deepEqual(store.read('1'),{kind:'ready',text:'明确的新请求'})
})
test('a service outage pauses the queue until an explicit retry, no automatic repeat',async()=>{
  store.watch('1','A','caption')
  store.watch('2','B','history')
  await tick()
  requests[0].resolve(Response.json({code:'quota'},{status:402}))
  await tick()
  assert.deepEqual(store.read('1'),{kind:'failed',reason:'quota'})
  assert.deepEqual(store.read('2'),{kind:'failed',reason:'paused'})
  assert.equal(requests.length,1)
  store.retry('1');store.retry('1')
  await tick()
  assert.equal(requests.length,2)
  await resolve(1,'恢复成功')
  assert.equal(requests[2].text,'B')
  await resolve(2,'历史')
})
test('ending a practice aborts work and ignores unrequested retries',async()=>{
  const release=store.watch('1','One','single')
  release()
  await tick()
  assert.equal(requests.length,0)
  store.watch('2','Two','history')
  await tick()
  store.cancel()
  assert.equal(requests[0].signal.aborted,true)
  await resolve(0,'不可采纳')
  store.retry('2')
  await tick()
  assert.equal(store.read('2'),undefined)
  assert.equal(requests.length,1)
})
