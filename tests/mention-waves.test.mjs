import assert from 'node:assert/strict';
import test from 'node:test';
import {createRoomWorkflow} from '../room.mjs';
import {maxAssignmentsPerWave} from '../room-context.mjs';

// Keep the real scheduling and progress checks, replacing only storage and the
// worker queue. Every batch deliberately has the same instructions and answers.
function fixture(size) {
  const tables=Object.fromEntries(['projects','workers','tasks','meetings','runs','artifacts'].map(k=>[k,new Map()]));
  const row=(table,id)=>tables[table].get(id);
  let serial=0;
  const store={
    rows:table=>[...tables[table].values()],
    add(table,fields) {
      const record={id:String(++serial),...fields};
      tables[table].set(record.id,record);
      return record;
    },
    patch(table,id,fields) {
      const record={...row(table,id),...fields};
      tables[table].set(id,record);
      return record;
    }
  };
  const projectId='project';
  const worker=name=>store.add('workers',{projectId,name,engine:'codex',role:'评议'});
  const pm=worker('项目经理');
  store.add('projects',{id:projectId,pmId:pm.id});
  const members=Array.from({length:size},(_,i)=>worker('评议员'+(i+1)));
  const memberIds=members.map(w=>w.id);
  const mentions=members.map(w=>({workerId:w.id,label:w.name}));
  const rooms=createRoomWorkflow({
    store,row,workers:()=>store.rows('workers'),availability:()=>({codex:true}),isAvailable:()=>true,
    invalid:message=>new Error(message),
    schedule:(w,kind,prompt,fields)=>store.add('runs',{workerId:w.id,engine:w.engine,kind,prompt,status:'queued',...fields})
  });
  let room=rooms.open(projectId,mentions.map(m=>'@'+m.label).join('、')+' 请依次表态。',{memberIds,mentions,inputIds:[]});
  function complete(runId,text) {
    const run=store.patch('runs',runId,{status:'completed'});
    room=rooms.success(run,{text},[]);
  }
  function host() {
    if(room.pendingCoordination) room=rooms.advance(room);
    assert.equal(room.status,'planning');
    const run=row('runs',room.activeRunIds[0]);
    assert.equal(run.workerId,pm.id);
    const record=JSON.parse(run.prompt.split('会议记录：').at(-1));
    return {run,record,schema:rooms.options(run).outputSchema};
  }
  function decide(run,ids=[],answer='同意') {
    const assignments=ids.map(workerId=>({workerId,kind:'work',phase:'work',instruction:'请表态',artifactIds:[]}));
    complete(run.id,JSON.stringify({action:ids.length?'dispatch':'deliver',title:'评议',summary:'汇总意见',
      deliveryType:'conversation',assignments,reviewerIds:[],artifactIds:[]}));
    if(ids.length) {
      const jobs=room.activeRunIds;
      assert.deepEqual(jobs.map(id=>row('runs',id).workerId),ids);
      for(const id of jobs) complete(id,answer);
    }
    return room;
  }
  return {memberIds,host,decide};
}

test('37 位点名员工分四轮表态，不同组回答相同也能全部参与并提交验收',()=>{
  const {memberIds,host,decide}=fixture(3*maxAssignmentsPerWave+1);
  const batches=[];
  for(let i=0;i<memberIds.length;i+=maxAssignmentsPerWave) {
    const {run,record,schema}=host();
    assert.deepEqual(record.pendingMentions,memberIds.slice(i));
    assert.equal(schema.properties.assignments.maxItems,maxAssignmentsPerWave);
    const batch=record.pendingMentions.slice(0,maxAssignmentsPerWave);
    batches.push(batch.length);
    assert.equal(decide(run,batch).pendingCoordination,true);
  }
  assert.deepEqual(batches,[12,12,12,1]);
  const {run,record}=host();
  assert.deepEqual(record.pendingMentions,[]);
  const result=decide(run);
  assert.equal(result.status,'review');
  assert.deepEqual(result.workerIds,memberIds);
});

test('同一批点名员工连续三轮重复答复仍会暂停',()=>{
  const {memberIds,host,decide}=fixture(2);
  let room;
  for(let i=0;i<3;i++) room=decide(host().run,memberIds);
  assert.equal(room.status,'clarify');
  assert.equal(room.pendingCoordination,false);
  assert.match(room.entries.at(-1).text,/员工反馈重复/);
});

test('空回复不计入已参与，提醒后仍无进展则等待用户调整',()=>{
  const {memberIds,host,decide}=fixture(2);
  decide(host().run,memberIds,'');
  const {run,record}=host();
  assert.deepEqual(record.pendingMentions,memberIds);
  assert.equal(decide(run).pendingCoordination,true);
  const paused=decide(host().run);
  assert.equal(paused.status,'clarify');
  assert.equal(paused.pendingCoordination,false);
});
