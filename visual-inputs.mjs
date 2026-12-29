import { passiveText } from './room-context.mjs';

export function imageFormat(bytes) {
  if (bytes.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex'))) return 'png';
  if (bytes[0] === 255 && bytes[1] === 216 && bytes[2] === 255) return 'jpg';
  if (bytes.toString('ascii', 0, 4) === 'RIFF' && bytes.toString('ascii', 8, 12) === 'WEBP') return 'webp';
  return null;
}

// The caller has already authorized and staged these records in this order.
// Share image payloads only within this handoff, never across review turns.
export function visualInputs(records) {
  const imageIndexes=[];
  if(!records.length) return {text:'',imageIndexes};
  const batches=new Map(), images=new Map();
  const escaped=records.some(({name})=>passiveText(name)!==name);
  const lines=['本轮交接文件（相对路径）。同批仅表示同次提交，不能证明与包内文件一致。'];
  if(escaped) lines.push('读取路径时先将 ＄ 还原为 $，再将 \\uFF04 还原为 ＄。');
  for(const [index,{id,name,kind,runId,hash,size}] of records.entries()) {
    if(runId && !batches.has(runId)) batches.set(runId,batches.size+1);
    let label=runId?'批'+batches.get(runId):'批次未知';
    if(kind==='image' && /\.(png|jpe?g|webp)$/i.test(name)) {
      const key=typeof hash==='string' && /^[a-f0-9]{64}$/i.test(hash) ? hash.toLowerCase()+':'+size : null;
      let number=images.get(key);
      if(!number) {
        number=imageIndexes.push(index);
        if(key) images.set(key,number);
      }
      label+=' 附图'+number;
    }
    // Staged names cannot contain backslashes. Preserve literal full-width
    // dollar signs even when another name contains a skill reference.
    const filename=escaped?passiveText(name.replaceAll('＄','\\uFF04')):name;
    lines.push('['+label+'] .inputs/'+id+'/'+filename);
  }
  return {text:lines.join('\n'),imageIndexes};
}
