import test from 'node:test'
import assert from 'node:assert/strict'
import { createMeetingSessions } from '../meeting-sessions.mjs'

function session(threadId, roomId='room') {
  const calls=[]
  const client={
    listen(handler) { assert.equal(handler,null) },
    async request(method,params) {
      calls.push(method)
      if (method==='thread/unsubscribe') assert.equal(params.threadId,threadId)
      else if (method==='thread/loaded/list') return {data:[threadId]}
      else assert.fail(method)
    },
    async stop() { calls.push('stop') }
  }
  return {client,calls,threadId,roomId,key:roomId}
}

test('resume waits for the retiring writer of this thread alone',async()=>{
  const pool=createMeetingSessions()
  const gate=Promise.withResolvers(),old=session('old'),timing={}
  old.client.stop=()=>gate.promise
  pool.park(old)
  pool.releaseRoom('room')
  let returned=false
  const take=pool.take('old','room',timing).then(entry=>{returned=true;return entry})
  assert.equal(pool.park(session('old')),false)
  assert.equal(await pool.take('other','room'),undefined)
  await new Promise(resolve=>setImmediate(resolve))
  assert.equal(returned,false)
  assert.equal(pool.draining,true)
  gate.resolve()
  assert.equal(await take,undefined)
  assert.ok(timing.releaseWaitMs>=0)
  assert.equal(pool.draining,false)
  assert.equal(pool.park(session('old')),true)
  pool.shutdown()
})

test('a failed idle shutdown does not strand a future resume',async()=>{
  const pool=createMeetingSessions(),item=session('old')
  item.client.stop=async()=>{throw new Error('closed')}
  pool.park(item)
  pool.releaseRoom('room')
  assert.equal(await pool.take('old','room'),undefined)
  assert.equal(pool.draining,false)
  pool.shutdown()
})

test('a full employee cache keeps the current host across a wave and releases dismissed workers',async()=>{
  const pool=createMeetingSessions({limit:2})
  const host={...session('p'),topic:'coordinator',workerId:'pm'}
  const a={...session('a'),workerId:'a'}, b={...session('b'),workerId:'b'}
  pool.park(host)
  pool.park(a)
  pool.park(b)
  assert.equal(await pool.take('a','room'),undefined)
  pool.releaseWorker('b')
  assert.equal(await pool.take('b','room'),undefined)
  const lease=await pool.take('p','room')
  assert.equal(lease.client,host.client)
  assert.deepEqual(a.calls,['thread/unsubscribe','stop'])
  assert.deepEqual(b.calls,['thread/unsubscribe','stop'])
  pool.park(lease)
  pool.shutdown()
})

test('meeting connection limit evicts only idle clients and never lends a thread to a different room',async()=>{
  const pool=createMeetingSessions({limit:2})
  const a=session('a'),b=session('b'),c=session('c','other')
  assert.ok(pool.park(a) && pool.park(b) && pool.park(c))
  assert.equal(await pool.take('a','room'),undefined)
  assert.deepEqual(a.calls,['thread/unsubscribe','stop'])
  const active=await pool.take('b','room')
  assert.equal(active.client,b.client)
  assert.equal(await pool.take('c','room'),undefined)
  assert.deepEqual(c.calls,['thread/unsubscribe','stop'])
  pool.shutdown()
  assert.equal(pool.park(active),false)
  assert.deepEqual(b.calls,['thread/loaded/list'])
})

test('a borrowed client has no idle timer and expires only after it returns',async t=>{
  t.mock.timers.enable({apis:['setTimeout']})
  const pool=createMeetingSessions({idleMs:300})
  const item=session('a')
  pool.park(item)
  t.mock.timers.tick(200)
  const lease=await pool.take('a','room')
  t.mock.timers.tick(500)
  assert.deepEqual(item.calls,['thread/loaded/list'])
  pool.park(lease)
  t.mock.timers.tick(300)
  assert.ok(pool.draining)
  assert.equal(await pool.take('a','room'),undefined)
  assert.deepEqual(item.calls,['thread/loaded/list','thread/unsubscribe','stop'])
  pool.shutdown()
  await new Promise(resolve=>setImmediate(resolve))
  assert.equal(pool.draining,false)
})
