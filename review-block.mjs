export const environmentBlockNotice =
  '当前环境无法完成审阅，已暂停自动补测，本次审阅尚未通过。可在会议里查看现有成果和审阅记录。请换到可用的环境后留言复测，或明确要求先预览当前版本。';

// Older reviewers only knew pass/revise. A failed product test or a missing
// test alone is not evidence that running the same review here would be futile.
const stalled = /(?:实机|真机|实玩|浏览器|环境)(?:验收|测试|复审|审阅)?(?:仍然?|暂时)?(?:受阻|阻塞|无法完成)/;
const unavailable = /GPU(?:进程)?(?:不可用|致命错误|崩溃|启动失败)|(?:Chrome|Edge|浏览器)(?:进程)?(?:无法启动|启动失败|启动超时|不可用)|最小Canvas(?:对照)?页(?:也|同样)?(?:复现|失败)/i;
const requestChanges = /(?:^|[，。！？；：]|(?:请|需|应|必须|建议|要求|先|待)[^，。！？；]{0,18})(?:修复|修正|修订|返修|修改|重做|改动|调整|重写|改为)/;

// Older drivers only have blocked for both unavailable evidence and unavailable tools.
export function reviewVerdict(verdict,note) {
  if(verdict==='pass' || verdict==='missing') return verdict;
  if(verdict==='blocked' && /(?:节选|截断|缺少.{0,12}(?:证据|原文|资料|文件)|(?:资料|记录|证据|附件|原文).{0,8}(?:不全|不足|缺失|未提供)|补充.{0,16}(?:证据|核对项|原文))/.test(note)
    && !unavailable.test(note) && !/(?:请|必须|需要)(?:修复|修正|重做|重绘)/.test(note)) return 'missing';
  return isEnvironmentBlock(verdict,note)?'blocked':'revise';
}

export function isEnvironmentBlock(verdict, note) {
  if (typeof note !== 'string' || !note.trim()) return false;
  const text = note.replace(/\s+/g,'');
  // Requests to fix the test environment do not call for a new product version.
  const instructions = text.replace(/无需|不需要?|请勿|是否需要?/g,'不')
    .replace(/(?:修复|修改|调整)(?:当前|工位|测试|运行|浏览器)?环境/g,'');
  if (requestChanges.test(instructions)) return false;
  return verdict === 'blocked' || (verdict === 'revise' && stalled.test(text) && unavailable.test(text));
}
