// Only complete, affirmative instructions with two distinct, unique names
// can change ownership without asking the host. Never search inside a brief.
const compact=text=>text.normalize('NFKC').replace(/\s+/gu,'').toLowerCase();
const task='(?:的)?(?:这项|当前|原来|原先|手上|负责)?(?:的)?(?:策划|文案|程序|美术|开发|设计|测试|审核|审阅|编程|绘图|绘画|代码|编写)?(?:工作|任务|分工|部分)?';
const reason='(?:(?:好像|似乎)?(?:有(?:一)?点儿?问题|有问题|出错了?|失败了?|没(?:有)?返回文字|无法继续|不能用了?)[,。]?)?';

export function namedTransfer(text,runs,workers) {
  if(!text || text.length>220) return;
  const value=compact(text).replace(/[。!.]+$/u,'');
  if(/[?？]/u.test(value)) return;
  const mentioned=workers.filter(w=>value.includes(compact(w.name)));
  if(mentioned.length!==2 || compact(mentioned[0].name)===compact(mentioned[1].name)) return;
  const matches=[];
  for(const old of mentioned) {
    const next=mentioned.find(w=>w!==old);
    const from='@?'+RegExp.escape(compact(old.name)),to='@?'+RegExp.escape(compact(next.name));
    const give=from+reason+task+'(?:先|改|现在|暂时)?(?:转交给|交给|改派给|转给|换成|换为|由)'+to+'(?:来)?(?:做|负责|处理|接手|接替|完成|继续)?';
    const take='(?:让|由|换成|改由)?'+to+'(?:来|先)?(?:接手|接替|接管|替代|代替)'+from+task;
    if(!new RegExp('^(?:请|麻烦)?(?:把|将)?(?:'+give+'|'+take+')(?:吧|了)?$','u').test(value)) continue;
    const choices=runs.filter(r=>r.workerId===old.id);
    if(choices.length===1) matches.push({runId:choices[0].id,workerId:next.id});
  }
  if(matches.length===1) return matches[0];
}
