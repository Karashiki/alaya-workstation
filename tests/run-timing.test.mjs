import assert from 'node:assert/strict'
import {mkdirSync, mkdtempSync, rmSync, writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import test from 'node:test'
import {firstTokenMs, runClock} from '../run-timing.mjs'

test('Codex 首 Token 仅匹配本机对应线程的已完成回合，缺失和不完整记录不影响执行',async t=>{
  const home = mkdtempSync(join(tmpdir(),'alaya-timing-'))
  const previous = process.env.CODEX_HOME
  process.env.CODEX_HOME = home
  t.after(()=>{
    if (previous === undefined) delete process.env.CODEX_HOME
    else process.env.CODEX_HOME = previous
    rmSync(home,{recursive:true,force:true})
  })
  const dir = join(home,'sessions','2026','01','01')
  mkdirSync(dir,{recursive:true})
  const name = 'rollout-2026-01-01T10-20-30-worker.jsonl'
  const file = join(dir,name)
  const event = (turn_id,ms)=>JSON.stringify({type:'event_msg',payload:{type:'task_complete',turn_id,time_to_first_token_ms:ms}})
  const text=[event('old',1),' '.repeat(70000),event('expected',222),event('other',777),event('negative',-1),event('bad','bad'),'{'].join('\n')
  writeFileSync(file,text)
  writeFileSync(join(home,name),text)
  assert.equal(await firstTokenMs(file,'worker','expected'),222)
  for (const turn of ['old','negative','bad','missing']) assert.equal(await firstTokenMs(file,'worker',turn),undefined)
  assert.equal(await firstTokenMs(file,'someoneElse','expected'),undefined)
  assert.equal(await firstTokenMs(join(home,name),'worker','expected'),undefined)
  assert.equal(await firstTokenMs(undefined,'worker','expected'),undefined)
})

test('计时区分排队与恢复，记录失败的快照耗时及追加回合',()=>{
  const now=Date.now()
  const clock=runClock({createdAt:new Date(now-60000),queuedAt:new Date(now-1500)})
  assert.throws(()=>clock.measure('beforeMs',()=>{throw new Error('失败')}),/失败/)
  clock.onTiming({warm:false})
  clock.onTiming({warm:true})
  const record=clock.finish()
  assert.ok(record.queueMs>=1500 && record.queueMs<60000)
  assert.ok(record.beforeMs>=0 && record.totalMs>=record.beforeMs)
  assert.deepEqual(record.turns,[{warm:false},{warm:true}])
})
