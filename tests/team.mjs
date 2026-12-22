export const lead={name:'执行编辑',engine:'codex',role:'规划文件和内容'};
export function team(studio,name) {
  const p=studio.action({action:'project.create',name,pm:lead});
  studio.action({action:'worker.create',projectId:p.id,name:'美术设计',role:'制作素材',engine:'codex'});
  studio.action({action:'worker.create',projectId:p.id,name:'项目策划',role:'拆分任务',engine:'deepseek'});
  return p;
}
