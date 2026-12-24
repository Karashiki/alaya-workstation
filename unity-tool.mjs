import { lstatSync } from 'node:fs'
import { join } from 'node:path'

export const unityBuildTool = {
  type: 'function',
  name: 'unity_build_windows',
  description: '申请构建当前共享 Unity 工程的 Windows x64 版本。工作站在用户批准后用本机编辑器构建源文件快照，返回新产物的工作区相对路径。无参数，仅在任务要求构建时调用。',
  inputSchema: { type: 'object', properties: {}, additionalProperties: false }
}

export const unityBuildInstructions = [
  '本轮可申请工作站插件 unity_build_windows。仅在本次任务要求重新编译 Unity 或制作 Windows 可玩版本时调用。先完成并保存本轮源文件。',
  '优先调用原生工具 unity_build_windows，参数为 {}。若工具列表没有此项，需要构建时仅回复 <unity-build/>，工作站会把结果交回给你。勿把这个标记放在普通回答、引用或代码块中。',
  '构建需要负责人在工位审批。工作站会用桌面 Unity 构建当前工程的独立副本，按构建设置中已启用的场景生成 Windows x64 Player。不要自行调用 Unity、修改授权或改用旧产物冒充新构建。',
  '按返回路径继续本轮工作。仅在确实完成时报告测试或压缩结果。被拒绝或失败时说明原因，不重复申请。'
].join('\n')

export function isUnityProject(root) {
  try {
    for (const name of ['Assets', 'Packages', 'ProjectSettings']) {
      if (!lstatSync(join(root,name)).isDirectory()) return false
    }
    const version = lstatSync(join(root,'ProjectSettings','ProjectVersion.txt'))
    return version.isFile() && version.nlink === 1
  } catch { return false }
}

export function canBuildUnity(run,worker) {
  if (!run.shared || run.adjustment || run.comicStep || !['work','room-work','handoff'].includes(run.kind)) return false
  if (worker.engine === 'codex') return true
  return worker.engine === 'gemini' && worker.toolProfile === 'development' && worker.executionMode !== 'files'
}

export function buildReceipt(result) {
  return result.ok
    ? '工作站已构建 Windows x64 版本。启动文件为 '+result.executable+'，完整目录为 '+result.output+'。'
    : '工作站未生成新版本。'+result.error
}

// The caller supplies the project, workspace and cancellation lifecycle.
// Neither the model nor an HTTP request can choose a process or a path.
// Only the editor process needs exclusive access. Do not hold the slot
// while preparing a snapshot, waiting for approval or publishing outputs.
let editorBusy=false
const editorWaiters=new Set()
async function withEditor(signal,onEvent,build) {
  signal.throwIfAborted()
  if(editorBusy) {
    onEvent('等待其他构建释放 Unity 编辑器')
    const waiter=Promise.withResolvers()
    const cancel=()=>{ if(editorWaiters.delete(waiter)) waiter.reject(signal.reason) }
    editorWaiters.add(waiter)
    signal.addEventListener('abort',cancel,{once:true})
    if(signal.aborted) cancel()
    try { await waiter.promise }
    finally { signal.removeEventListener('abort',cancel) }
  } else editorBusy=true
  try {
    signal.throwIfAborted()
    return await build()
  } finally {
    const next=editorWaiters.values().next().value
    if(next) { editorWaiters.delete(next); next.resolve() }
    else editorBusy=false
  }
}

export function unityBuildSession({workspace, projectName, workerName, signal, approve, onEvent, editorDriver, checkToolGrant, logPublication}) {
  const controller = new AbortController()
  const active = AbortSignal.any([signal,controller.signal])
  let pending, lastResult, refused=false
  const failed = error => ({ok:false,error})

  async function build() {
    active.throwIfAborted()
    const staging = await import('./unity-stage.mjs')
    const editorApi = await import('./unity-editor.mjs')
    const driver = editorDriver || editorApi
    let stage
    try {
      onEvent('正在为 Unity 构建准备独立工程快照')
      stage = await staging.stageUnityProject(workspace,active)
      const {sourceHash,version,fileCount,projectDir,root} = stage
      active.throwIfAborted()
      const editor = await driver.resolveUnityEditor(version)
      active.throwIfAborted()
      const description = [
        'Unity Windows x64 构建申请 · '+projectName+' · '+workerName,
        'Unity '+version+'，共享工程快照 '+fileCount+' 个文件，SHA-256 '+sourceHash,
        '批准后将以当前 Windows 桌面账号在员工沙箱外运行 Unity。工程中的编辑器脚本、插件和依赖可能访问本机文件及网络。仅在信任该工程时批准。',
        '仅授权本次快照。新产物保存至 Shared/Workspace/Builds/Windows-x64 下的独立目录。'
      ].join('\n')
      if (!checkToolGrant) onEvent('Unity 构建申请已提交，等待负责人在员工工位审批')
      const allowed = checkToolGrant ? await checkToolGrant() : await approve(description,active)
      active.throwIfAborted()
      if (allowed !== true) {
        refused = true
        return failed('负责人未批准本次 Unity 构建。')
      }
      const outputDir = join(root,'player')
      const result = await withEditor(active,onEvent,async()=>{
        await staging.verifyUnityStage(stage,active)
        active.throwIfAborted()
        if (checkToolGrant && !await checkToolGrant()) return failed('构建授权已失效。')
        return driver.runUnityEditor({editor,projectDir,outputDir,signal:active,onEvent})
      })
      active.throwIfAborted()
      if (!result.ok) return {...failed(result.error || 'Unity 构建未成功。'),exitCode:result.exitCode,sourceHash}
      if (checkToolGrant && !await checkToolGrant()) return failed('构建授权已失效。')
      onEvent('正在发布 Windows x64 构建产物')
      let output
      try {
        output=await staging.publishUnityBuild(workspace,outputDir,active,onEvent)
      } catch(error) {
        active.throwIfAborted()
        if(!error.diagnostic) throw error
        let log=''
        if(logPublication) {
          try { log=' 本机诊断文件 '+await logPublication(error.diagnostic) }
          catch { log=' 本机诊断文件写入失败。' }
        }
        return {...failed(error.message+log),sourceHash,exitCode:result.exitCode}
      }
      return {ok:true,sourceHash,output,executable:output+'/'+result.executable,summary:result.summary,exitCode:result.exitCode}
    } catch (error) {
      active.throwIfAborted()
      if (error instanceof staging.UnityStageError || error instanceof editorApi.UnityEditorError) return failed(error.message)
      return failed('Unity 构建未能完成，请检查编辑器安装、工程文件和磁盘空间。')
    } finally {
      if (stage) await stage.cleanup().catch(()=>onEvent('Unity 构建临时目录未能完全清理，请检查文件占用。'))
    }
  }
  async function invoke(args) {
    if (!args || typeof args !== 'object' || Array.isArray(args) || Object.keys(args).length) return failed('此工具仅接受空对象。')
    if (active.aborted) return failed('本轮任务已结束。')
    if (refused) return lastResult
    if (pending) return pending
    pending = build().then(result=>{
      lastResult=result
      onEvent(buildReceipt(result))
      return result
    }).finally(()=>{ pending=undefined })
    return pending
  }
  return {
    invoke,
    get result() { return lastResult },
    async close() {
      controller.abort()
      // Wait for our editor process and isolated tree before any workspace rollback.
      if (pending) await pending.catch(()=>{})
    }
  }
}
