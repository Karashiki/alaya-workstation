// Match only inside one worker's eligible history. Order is oldest first and
// is used for explicit choices, never as an implicit relevance tiebreaker.
const norm=s=>(s||'').normalize('NFKC').replaceAll('\\','/').trim().toLowerCase();
const base=s=>s.split('/').at(-1);
const stem=s=>base(s).replace(/\.[^.]+$/u,'');
const image=/\.(?:png|jpe?g|gif|webp|svg|avif|bmp|tiff?|psd|kra|ora|ai)$/iu;
const visual=/颜色|色彩|色调|配色|亮|暗|深浅|对比度|饱和度|透明|阴影|背景色|尺寸|分辨率|风格|高光|线条|构图|外观|眼睛|头发|重画|重绘|改图|调色|\b(?:color|darker|brighter)\b/u;
const prior=/刚才|刚刚|上次|之前|上一|刚做|刚画|原来|原先|先前|那个|这个|这张|那张|这版|上版|它|继续|接着|再|刚交付|\b(?:it|again|previous|that)\b/u;
const any=(...parts)=>new RegExp(parts.map(r=>r.source).join('|'),'u');
const discuss=any(
  /先别|先不急|不(?:需要|用|要)?(?:修改|改|做|动|写|执行|实施|落地)|只(?:是|想)?(?:讨论|聊|问|分析)|暂不/,
  /觉得|认为|有什么|有.{0,8}建议|(?:改进|修改|优化)建议|怎么样|怎么(?:改|调|做|实现|设计|修|写|样)|如何|为什么|是否|要不要|聊聊|讨论一下|评价一下|解释一下/,
  /\b(?:discuss|what do you think|how (?:to|would|can)|do not|don't)\b/);
const fresh=any(
  /另(?:外)?(?:再)?(?:画|做|写|建|开|起|设计|创建|开发)|全新|从头开始|从零|(?<![更重])新(?:建|开|画|做|写|任务|项目|需求)/,
  /(?:设计|绘制|制作|创建|画|做|写|开发|实现|出)(?:一?[个张份幅套款项种])?新/,
  /\b(?:start over|from scratch|(?:create|design|draw|make|build|write) (?:a )?new)\b/);
const action=any(
  /修改|调整|更新|完善|优化|修(?:复|正|好|一下|一修)|替换|重构|重做|重写|重画|重绘|重新|改(?!天)|换|调(?:整|小|大|亮|暗|深|浅|低|高|成|为|一下|一调|色)/,
  /添加|增加|新增|加(?!油)|移除|删除|去掉|补(?:上|充|齐|全)|缩小|放大|变成|挪|移动|制作|创建|生成|绘制|设计|做|(?<!动)画|写/,
  /实现|开发|提交|合并|测试|验证|部署|落地|实施|执行|推进|开工|继续|接着|处理|完成|接入|支持|解决|排查|运行/,
  /\b(?:change|edit|modify|update|fix|replace|add|remove|delete|adjust|make|create|implement|build|design|draw|write|refactor|continue|deploy|test|run)\b/);

function intent(text) {
  // Preserve an explicit edit even when it ends with a boundary on other
  // files. This normalization is only for matching, never for execution.
  text=text.replace(/(?:不需要|不用|不要|不许|不能|请勿|禁止)(?:修改|改动?|写入?|动)(?:其[它他]|别的)[^。!;,\n]*/gu,'');
  // A new brief can contain a local restriction ("do not write the version
  // into the file"). Do not let that suffix pull an unrelated chat back in.
  const first=text.split(/[。!;\n]/u,1)[0];
  if(fresh.test(first) && !discuss.test(first) && !/[?吗呢]$/u.test(first) &&
      !/只(?:是|想)?讨论|先别|先不|暂不/u.test(text)) return 'new';
  if(!text || discuss.test(text) || /^(?:测试|设计|程序|开发|画面|插画|我支持|工作|代码)$/u.test(text)) return 'chat';
  if(/(?:真棒|真好看|不错|做得好|很好|很喜欢|辛苦了)[啊哦呢啦!。]*$/u.test(text)) return 'chat';
  if(/^(?:谢谢|感谢|你|这是我|我刚才|我已经)[^,。!\n]{0,8}(?:画|做|写|完成|修改)(?:了|的|过)[^,。!\n]*$/u.test(text)) return 'chat';
  if(/(?:吗|么|呢|[?？])\s*[?？]*$/u.test(text) && !/帮我|麻烦|请|能不能|能否|\b(?:could|can) you\b/u.test(text)) return 'chat';
  if(fresh.test(text)) return 'new';
  return action.test(text) || /(?:亮|暗|深|浅|大|小|细|粗|高|低|快|慢)(?:一?点|一些|些)/u.test(text)?'work':'chat';
}

function targets(candidates,text) {
  // One illustration may have source and export formats. Multiple different
  // illustrations in one delivery need a choice for a vague visual edit.
  const split=visual.test(text) && !/全部|一起|所有|都(?:要|改|调|换)|统一|\ball\b/u.test(text);
  return candidates.flatMap(c=>{
    const files=c.files||[],pictures=files.filter(s=>image.test(s));
    const groups=split?Map.groupBy(pictures,s=>norm(s).replace(/\.[^.]+$/u,'')):new Map();
    const item=(names,asset=false)=>({id:c.id,asset,names,files:names.map(norm),title:norm(c.title),summary:norm(c.summary),
      label:(c.title||c.summary||'未命名作品').replace(/\s+/gu,' ').slice(0,48)});
    if(groups.size>1) return Array.from(groups.values(),names=>item(names,true));
    return item(files);
  });
}

// Don't let "hero.png" select "other-hero.png" or "art/hero.png" when the
// user has actually supplied a different directory.
function mentions(text,name) {
  if(!name) return false;
  for(let i=text.indexOf(name);i!==-1;i=text.indexOf(name,i+1)) {
    const end=i+name.length;
    if(!/[a-z0-9_./-]/u.test(text.charAt(i-1)) && !/[a-z0-9_/-]/u.test(text.charAt(end)) &&
      !(text.charAt(end)==='.' && /[a-z0-9]/u.test(text.charAt(end+1)))) return true;
  }
  return false;
}

const filename=/\.[a-z][a-z0-9]{0,8}(?![a-z0-9])/u;
const detail=/^(?:眼睛|头发|发色|外观|高光|轮廓|线条|阴影|饱和度|对比度|色彩|字体|字号|速度|位置|大小|深浅|细节|暗点|亮点|darker|brighter|color)$/u;
const beforeChange=text=>text.split(/改成|改为|换成|换为|变成|调成|调为|替换为|\b(?:to|with)\b/u,1)[0];
const boundary=any(
  /[\p{P}\s]+|我指|我说|选|是|的|把|将|给|对|请|帮我|一下|一点|一些|稍微|再|先|刚才|刚刚|上次|之前|原来|原先|[那这上]一?[张个版份项]|最新|最早/u,
  /颜色|配色|色调|亮度|尺寸|透明度|风格|超时|无法|报错|异常|更|要|吗|吧|呢/);
function subjects(text) {
  // Keep compound nouns intact. Matching only "商店" from "商店图标" would
  // silently turn a new icon request into a revision of a shop background.
  const ignored=/^(?:麻烦|谢谢|感谢|辛苦了|一张|一个|版本|文件|附件里?|方案|图片|内容|一下子|任务|代码|功能|问题|the|it|please|again|that|previous)$/u;
  return text.split(action).flatMap(s=>s.split(boundary))
    .filter(s=>s.length>=2 && !ignored.test(s) && !detail.test(s));
}

const inRefs=(f,refs)=>refs.has(f)||refs.has(base(f));
const inText=(f,text)=>mentions(text,f)||mentions(text,base(f));
function named(items,text,terms,refs=new Set()) {
  const byRef=items.filter(t=>t.files.some(f=>inRefs(f,refs)));
  // A reference can also be an example. Never let an unrelated attachment
  // replace a named target, or pull an unrelated request into an old branch.
  const preferRefs=hits=>{
    const agreed=hits.filter(t=>byRef.includes(t));
    return agreed.length?agreed:hits;
  };
  const byFile=items.filter(t=>t.files.some(f=>inText(f,text)));
  if(byFile.length) return preferRefs(byFile);
  if(filename.test(text)) return []; // unknown explicit filename
  // Avoid cross-scoring whole documents against every historical delivery.
  if(!terms.length) return byRef;
  if(terms.length>32) return [];
  const score=t=>{
    const names=t.files.map(stem);
    let best=0;
    for(const term of terms) {
      const hit=s=>/^[a-z0-9]+$/u.test(term)?mentions(s,term):s.includes(term);
      if(names.some(hit)) best=Math.max(best,t.asset?4:3);
      else if(hit(t.title)) best=Math.max(best,3);
      else if(t.files.some(f=>f.split('/').includes(term))) best=Math.max(best,2);
      else if(hit(t.summary)) best=Math.max(best,1);
    }
    return best;
  };
  const scores=items.map(score),best=Math.max(0,...scores);
  return best?preferRefs(items.filter((_,i)=>scores[i]===best)):[];
}

function choice(items,text) {
  if(/最新|最近那|\blatest\b/u.test(text)) return items.at(-1)?.id!==items.at(-2)?.id?items.at(-1):undefined;
  if(/最早|最初/u.test(text)) return items[0]?.id!==items[1]?.id?items[0]:undefined;
  if(/最后一|后一个/u.test(text)) return items.at(-1);
  if(/第一个|前一个|\bfirst\b/u.test(text)) return items[0];
  const number=text.match(/(?:^|第|选|是|[:：\s])([1-9]\d*|[一二三四五六七八九])(?:[个项张幅号份款版]|$)/u)?.[1];
  return items[(Number(number)||'一二三四五六七八九'.indexOf(number)+1)-1];
}

function resolve(items,clarification,text,refs) {
  const match=(t,answer='')=>{
    if(!t.asset) return {kind:'match',id:t.id};
    // An ordinal reply alone means nothing outside the displayed list.
    const index=t.files.findIndex(f=>inRefs(f,refs)||inText(f,answer)||inText(f,text));
    return {kind:'match',id:t.id,objectName:t.names[Math.max(0,index)]};
  };
  if(items.length===1) return match(items[0]);
  const direct=choice(items,text);
  if(direct) return match(direct);
  for(const line of norm(clarification).split(/\r?\n/u).reverse()) {
    if(/都不是|不选|取消|先别|不要改/u.test(line) || fresh.test(line)) break;
    const answer=line.replace(/^不是[^,。]*?(?:而?是|[,。])/u,'').replace(/[,。]不是.*$/u,'');
    if(answer.startsWith('不是')) break;
    // "角色立绘。用一条命令…" names the object before the instructions.
    // A repeated phrase in those instructions must not outweigh the name.
    const subject=answer.split(/[。!;,，]/u,1)[0].trim();
    const first=subject && subject!==answer?named(items,subject,subjects(subject)):[];
    const hits=first.length?first:named(items,answer,subjects(answer));
    if(first.length===1 && filename.test(answer)) {
      const explicit=items.filter(t=>t.files.some(f=>inText(f,answer)));
      if(explicit.length && !explicit.includes(first[0])) break;
    }
    if(hits.length===1) return match(hits[0],answer);
    const selected=choice(hits.length?hits:items,answer);
    if(selected) return match(selected,answer);
  }
  const labels=items.map((t,i)=>{
    const files=t.names.slice(0,2).join('、')+(t.names.length>2?' 等':'');
    return (i+1)+'. '+t.label+(files?'（'+files+'）':'');
  });
  return {kind:'ambiguous',question:'你想修改的是哪一项？\n'+labels.join('\n')};
}

export function matchWork({text,candidates=[],references=[],clarification='',focusedId='',collaboration=false,explicitOnly=false}) {
  const value=norm(text),kind=intent(value);
  // An explicitly confirmed team can include an inspection-only assignment
  // for a named file. It still needs that employee's own execution context.
  const inspect=collaboration && kind==='chat' && filename.test(value);
  if((kind!=='work' && !inspect) || !candidates.length) return {kind};
  const items=targets(candidates,value);
  const source=beforeChange(value),refs=new Set(references.map(norm)),terms=subjects(source);
  const hits=named(items,source,terms,refs);
  if(hits.length) return resolve(hits,clarification,source,refs);
  if(explicitOnly) return {kind};
  if(inspect) return {kind};
  if(references.length || filename.test(value) || /讨论|方案|计划|意见|结论|决定|约定/u.test(value)) return {kind:'work'};
  if(terms.length || (!prior.test(value) && !visual.test(value))) return {kind:'work'};
  const focus=items.filter(t=>t.id===focusedId);
  return resolve(focus.length?focus:items,clarification,source,refs);
}
