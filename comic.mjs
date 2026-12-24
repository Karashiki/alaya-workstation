import { randomUUID } from 'node:crypto';
import { resolve } from 'node:path';

const planSchema = {
  type: 'object', additionalProperties: false, required: ['title', 'storyboard'],
  properties: {title:{type:'string'}, storyboard:{type:'string'}}
};
const reviewSchema = {
  type: 'object', additionalProperties: false, required: ['verdict', 'note'],
  properties: {verdict:{type:'string',enum:['pass','revise']}, note:{type:'string'}}
};
export const comicSchema = kind => kind === 'comic-plan' ? planSchema : kind === 'comic-review' ? reviewSchema : undefined;

function parseResult(text) {
  try { return JSON.parse(text.trim().replace(/^```(?:json)?\s*|\s*```$/gi,'')); }
  catch { throw new Error('策划返回的数据格式无效'); }
}
function description(value, limit, name) {
  if(typeof value!=='string' || !value.trim() || value.length>limit) throw new Error(name+'为空或过长');
  return value.trim();
}

// Existing comic tickets keep their versioned review and acceptance history.
// New creative work starts in the general meeting room.
export function createComicWorkflow({store,schedule,row,invalid}) {
  const patchTask=(task,fields)=>store.patch('tasks',task.id,fields);
  const hasDismissedStaff=task=>[task.comic.plannerId,task.comic.artistId].some(id=>row('workers',id).dismissedAt);
  function requireStaff(task) {
    if(hasDismissedStaff(task)) throw invalid('原漫画工单的员工已离职，请在会议室交接已有稿件，安排在岗员工继续工作',409);
  }
  function queue(task,kind,workerId,brief,prompt,comic,inputIds=[]) {
    const itemId=randomUUID();
    const run=schedule(row('workers',workerId),kind,prompt,{
      taskId:task.id,itemId,artifactIds:inputIds,displayPrompt:brief,comicStep:true,attempt:1
    });
    const item={id:itemId,workerId,brief,kind,runId:run.id,status:'queued'};
    return patchTask(task,{items:[...task.items,item],status:'running',comic:{...comic,currentRunId:run.id}});
  }
  function requirements(comic) {
    return comic.directions.length ? '\n负责人对成品的追加要求：\n'+comic.directions.join('\n') : '';
  }
  function draw(task,changes) {
    const comic={...task.comic,...changes,phase:'drawing'};
    comic.round++; comic.drawsInCycle++;
    const brief='绘制第 '+comic.round+' 版漫画';
    const prompt='使用内置图像生成工具绘制一张完整的单页漫画成品。按分镜确定的顺序与台词绘制，角色造型、空间和视线连续，台词清晰。成品只包含漫画页面。\n完整分镜与台词：\n'+comic.storyboard+requirements(comic)+
      (comic.feedback?'\n这次提供上一版实际图片。基于该图修改下列问题，保留已经成立的格子、角色和情绪：\n'+comic.feedback:'');
    return queue(task,'art',comic.artistId,brief,prompt,comic,comic.imageId?[comic.imageId]:[]);
  }
  function advance(run,result,artifacts,cwd) {
    let task=row('tasks',run.taskId);
    const comic=task.comic;
    if(comic.currentRunId!==run.id) throw new Error('此漫画步骤已被替换');
    if(run.kind==='comic-plan') {
      const data=parseResult(result.text);
      const storyboard=description(data.storyboard,16000,'分镜');
      task=patchTask(task,{title:description(data.title,150,'作品标题')});
      return draw(task,{storyboard});
    }
    if(run.kind==='art') {
      const outputs=new Set((result.imagePaths || []).map(p=>resolve(cwd,p)));
      const image=artifacts.find(a=>!a.deleted && a.kind==='image' && outputs.has(resolve(cwd,a.name)));
      if(!image) throw new Error('未找到本轮出图工具交付的新画稿');
      return queue(task,'comic-review',comic.plannerId,'看图审查第 '+comic.round+' 版',
        '你是本页的分镜策划。请直接查看本轮附上的实际画稿，结合原始故事、分镜和负责人追加要求审查。按格核查关键动作、人物关系、视线方向、情节顺序和气泡是否可读。允许合理的绘画诠释。影响故事理解的问题需要修改。按 JSON 返回 verdict（pass 或 revise）和 note。note 须描述画面中实际观察到的细节，返修时说明哪格哪里要改。不要仅复述分镜。\n分镜：\n'+comic.storyboard+requirements(comic),
        {...comic,phase:'checking',imageId:image.id,reviewNote:''},[image.id]);
    }
    if(run.kind!=='comic-review') throw new Error('未知漫画步骤');
    const data=parseResult(result.text);
    const reviewNote=description(data.note,8000,'看图审查意见');
    if(!['pass','revise'].includes(data.verdict)) throw new Error('策划尚未给出有效的审查结论');
    if(data.verdict==='pass') return patchTask(task,{status:'review',comic:{...comic,phase:'ready',reviewNote,reviewedImageId:comic.imageId}});
    if(comic.drawsInCycle<3) return draw(task,{feedback:reviewNote,reviewNote});
    return patchTask(task,{status:'changes',comic:{...comic,phase:'needs_changes',reviewNote,feedback:reviewNote}});
  }
  function checkVersion(task,imageId) {
    if(!imageId || imageId!==task.comic.imageId) throw invalid('画稿版本已更新，请刷新后再验收或反馈',409);
  }
  function accept(task,imageId) {
    checkVersion(task,imageId);
    if(task.status!=='review' || task.comic.phase!=='ready' || task.comic.reviewedImageId!==imageId) throw invalid('这版画稿还没有通过策划审查',409);
    store.adopt(imageId);
    store.recordDelivery(task.id,{artifactIds:[imageId]});
    return patchTask(task,{status:'completed',comic:{...task.comic,phase:'accepted'}});
  }
  function revise(task,imageId,feedback) {
    if(task.workflow!=='comic' || !['ready','needs_changes'].includes(task.comic.phase)) throw invalid('当前工单无法提交成品修改意见',409);
    checkVersion(task,imageId);
    requireStaff(task);
    const comic=task.comic;
    const instructions=comic.phase==='needs_changes' ? comic.reviewNote+'\n'+feedback : feedback;
    return draw(task,{directions:[...comic.directions,feedback],drawsInCycle:0,feedback:instructions,reviewedImageId:null});
  }
  return {advance,accept,revise,requireStaff,hasDismissedStaff};
}
