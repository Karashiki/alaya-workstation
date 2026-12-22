// Opt-in desktop smoke test. Never read, run or edit an existing game.
import assert from 'node:assert/strict'
import {randomUUID} from 'node:crypto'
import {mkdtemp, mkdir, realpath, rm, stat, writeFile} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {basename,dirname,join} from 'node:path'
import {setTimeout as delay} from 'node:timers/promises'
import {createStore} from '../store.mjs'
import {createStudio} from '../studio.mjs'

assert.equal(process.platform,'win32')
const version=process.argv[2] || '2022.3.62f3'
assert.match(version,/^\d{4}\.\d+\.\d+f\d+$/)
const temp=await realpath(tmpdir())
const root=await mkdtemp(join(temp,'alaya-blank-unity-'))
const guid=randomUUID().replaceAll('-','')
const store=createStore(join(root,'data'))
const studio=createStudio(store,{availability:()=>({codex:true}),async runAgent(o) {
  const result=await o.unityBuild({})
  return {text:result.ok?'构建完成':result.error}
}})
const act=(action,fields)=>studio.action({action,...fields})
try {
  const project=act('project.create',{name:'AlayaBlank',settings:{sharedWorkspace:true},pm:{engine:'codex',name:'主持'}})
  const worker=act('worker.create',{projectId:project.id,engine:'codex',name:'SandboxTest',role:'开发'})
  const workspace=store.sharedWorkspace(project.id)
  assert.ok(workspace.startsWith(join(root,'data','Projects')+'\\'))
  for(const folder of ['Assets','Packages','ProjectSettings']) await mkdir(join(workspace,folder))
  const put=(name,text)=>writeFile(join(workspace,name),text,{flag:'wx'})
  await put('Packages/manifest.json','{"dependencies":{}}')
  await put('ProjectSettings/ProjectVersion.txt','m_EditorVersion: '+version+'\n')
  await put('ProjectSettings/EditorBuildSettings.asset',`%YAML 1.1
%TAG !u! tag:unity3d.com,2011:
--- !u!1045 &1
EditorBuildSettings:
  m_ObjectHideFlags: 0
  serializedVersion: 2
  m_Scenes:
  - enabled: 1
    path: Assets/Blank.unity
    guid: ${guid}
  m_configObjects: {}
`)
  await put('Assets/Blank.unity.meta','fileFormatVersion: 2\nguid: '+guid+'\nDefaultImporter:\n  externalObjects: {}\n')
  await put('Assets/Blank.unity',`%YAML 1.1
%TAG !u! tag:unity3d.com,2011:
--- !u!1 &101
GameObject:
  m_ObjectHideFlags: 0
  serializedVersion: 6
  m_Component:
  - component: {fileID: 102}
  m_Layer: 0
  m_Name: Blank
  m_TagString: Untagged
  m_IsActive: 1
--- !u!4 &102
Transform:
  m_ObjectHideFlags: 0
  m_GameObject: {fileID: 101}
  m_LocalRotation: {x: 0, y: 0, z: 0, w: 1}
  m_LocalPosition: {x: 0, y: 0, z: 0}
  m_LocalScale: {x: 1, y: 1, z: 1}
  m_Children: []
  m_Father: {fileID: 0}
`)
  const {id}=act('chat.send',{workerId:worker.id,text:'打包 Windows 版本',mode:'new'})
  let confirmed=false
  const deadline=Date.now()+6*60_000
  while(['queued','running','waiting'].includes(store.get('runs',id).status)) {
    assert.ok(Date.now()<deadline,'Blank Unity build timed out')
    const a=store.rows('approvals').find(a=>a.status==='pending')
    if(a) {
      assert.equal(confirmed,false)
      assert.equal(a.runId,id)
      assert.equal(a.kind,'unity-build')
      assert.ok(a.description.includes('AlayaBlank') && a.description.includes(version))
      assert.ok(a.description.includes('5 个文件'))
      confirmed=true
      console.log('Starting desktop Unity on the synthetic scene in the disposable test store.')
      act('approval.resolve',{approvalId:a.id,approved:true})
    }
    await delay(100)
  }
  const run=store.get('runs',id)
  assert.equal(run.status,'completed',run.error)
  const result=run.unityBuild
  assert.equal(result.ok,true,JSON.stringify(result))
  assert.equal(result.exitCode,0)
  assert.ok(confirmed)
  const artifacts=store.rows('artifacts').filter(a=>a.runId===id)
  assert.ok(artifacts.some(a=>a.shared && a.name===result.executable))
  assert.ok(artifacts.some(a=>a.name===result.output+'/UnityPlayer.dll'))
  assert.ok(artifacts.every(a=>a.name.startsWith(result.output+'/')))
  const exe=join(workspace,result.executable)
  assert.ok((await stat(exe)).size>0)
  assert.ok((await stat(join(workspace,result.output,'UnityPlayer.dll'))).size>0)
  assert.ok((await stat(exe.slice(0,-4)+'_Data')).isDirectory())
  console.log('Unity '+version+' Windows x64 smoke build verified, '+artifacts.length+' files collected.')
} finally {
  studio.shutdown()
  while(!studio.idle()) await delay(50)
  store.close()
  const target=await realpath(root)
  assert.equal(dirname(target),temp)
  assert.ok(basename(target).startsWith('alaya-blank-unity-'))
  await rm(target,{recursive:true,maxRetries:3})
}
