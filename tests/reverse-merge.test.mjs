import test from 'node:test';
import assert from 'node:assert/strict';
import {mergeLines,reverseLines} from '../versions.mjs';

test('多段独立修改可按任意顺序撤销，保留其余段落和末行',()=>{
  const original='First\na\nb\nc\nd\nlast';
  const a='FIRST\na\nB\nc\nd\nLAST';
  const ab='FIRST\nA\nB\nc\nD\nLAST';
  const b='First\nA\nb\nc\nD\nlast';
  assert.equal(reverseLines(a,ab,original),b);
  assert.equal(reverseLines(b,ab,original),a);
  assert.equal(reverseLines(b,b,original),original);
  assert.equal(reverseLines(a,a,original),original);
  assert.equal(reverseLines(original,ab,original),ab);
  // The existing forward merger intentionally retains its single-range rule.
  assert.equal(mergeLines(original,a,b),null);
});

test('相邻的两行独立，连续段内只要有一行重叠就整次拒绝',()=>{
  const base='a\nb\nc\nd\n';
  assert.equal(reverseLines(base,'A\nb\nc\nd\n','a\nB\nc\nd\n'),'A\nB\nc\nd\n');
  assert.equal(reverseLines(base,'A\nB\nc\nd\n','a\nX\nc\nd\n'),null);
  assert.equal(reverseLines(base,'a\nc\nd\n','a\nX\nc\nd\n'),null);
  assert.equal(reverseLines(base,'a\nc\nd\n','a\nc\nd\n'),null);
  assert.equal(reverseLines(base,'a\nX\nc\nd\n','a\nX\nc\nd\n'),null);
});

test('独立插入、删除和替换可混合，插入到同一间隙或区间内部则拒绝',()=>{
  assert.equal(reverseLines('head\nmiddle\nadded\ntail\n','HEAD\nmiddle\nadded\ntail\npost\n',
    'head\noriginal\nmiddle\ntail\n'),'HEAD\noriginal\nmiddle\ntail\npost\n');
  assert.equal(reverseLines('a\nb\nc\n','a\nx\nb\nc\n','a\nc\n'),'a\nx\nc\n');
  assert.equal(reverseLines('a\nb\nc\n','a\nb\nx\nc\n','a\nc\n'),'a\nx\nc\n');
  assert.equal(reverseLines('a\nb\n','a\nx\nb\n','a\ny\nb\n'),null);
  assert.equal(reverseLines('a\nb\n','a\nx\nb\n','A\nB\n'),null);
  assert.equal(reverseLines('a\nb\n','b\n','a\n'),'');
  assert.equal(reverseLines('a\n','a\n',''),'');
  assert.equal(reverseLines('','','restored'),'restored');
  assert.equal(reverseLines('','other','restored'),null);
});

test('后续编辑补回被删行并修改相邻行，撤销不得重复插入该行',()=>{
  const after='head\ntail\n',before='head\nvictim\ntail\n';
  for(const [current,original] of [
    ['head\nvictim\nnewtail\n',before],
    ['newhead\nvictim\ntail\n',before],
    ['head\nvictim\nnewtail\n','oldhead\nvictim\ntail\n'],
    ['head\nother\nnewtail\n',before],
    ['head\nvictim\n',before],
    ['head\nvictim','head\nvictim\r\ntail\n']
  ]) {
    assert.equal(reverseLines(after,current,original),null);
    assert.equal(reverseLines(after,original,current),null);
  }
  assert.equal(reverseLines(after,'HEAD\ntail\n',before),'HEAD\nvictim\ntail\n');
  assert.equal(reverseLines(after,'head\nTAIL\n',before),'head\nvictim\nTAIL\n');
  assert.equal(reverseLines(after,'HEAD\ntail\n','head\nTAIL\n'),'HEAD\nTAIL\n');
});

test('有唯一上下文时保留重复行，前后缀或中间重复导致多个对齐方式时拒绝',()=>{
  assert.equal(reverseLines('x\n\nb\n\ny\n','X\n\nb\n\ny\n','x\n\nb\n\nY\n'),'X\n\nb\n\nY\n');
  for(const [base,left,right] of [
    ['x\nx\ny\n','x\ny\n','x\nx\nY\n'],
    ['y\nx\nx\n','y\nx\n','Y\nx\nx\n'],
    ['a\nx\nx\nb\n','a\nx\nb\n','a\nx\nx\nB\n'],
    ['a\nx\nb\n','a\nx\nx\nb\n','a\nx\nB\n'],
    ['a\nb\nc\n','b\na\nc\n','a\nb\nC\n']
  ]) {
    assert.equal(reverseLines(base,left,right),null);
    assert.equal(reverseLines(base,right,left),null);
  }
});

test('保留 BOM、混合换行和无换行末尾，拒绝会将两行意外拼接的操作',()=>{
  const bom='\uFEFF';
  assert.equal(reverseLines(bom+'甲\r\n乙\n丙',bom+'甲\r\n乙\n新丙',bom+'旧甲\r\n乙\n丙'),
    bom+'旧甲\r\n乙\n新丙');
  assert.equal(reverseLines('a\r\nb\r\n','a\r\nB\r\n','A\r\nb\r\n'),'A\r\nB\r\n');
  assert.equal(reverseLines('a\nb\n','A\nb\n','a\nb'),'A\nb');
  assert.equal(reverseLines('x\n','x\npost\n','x'),null);
  assert.equal(reverseLines('x\n','x','x\npost\n'),null);
  assert.equal(reverseLines('x\ny\n',bom+'X\ny\n','x\nY\n'),null);
});

test('按 UTF-8 字节限制输入及结果，拒绝无效文本与过于密集的行匹配',()=>{
  for(const invalid of [null,undefined,[],Buffer.from('a'),'x\0y','\ud800','\ufffd','界'.repeat(90000)]) {
    assert.equal(reverseLines(invalid,'x','y'),null);
    assert.equal(reverseLines('x',invalid,'y'),null);
    assert.equal(reverseLines('x','x',invalid),null);
  }
  const exact='🙂'.repeat(65536);
  assert.equal(reverseLines('a','a',exact),exact);
  const long='x'.repeat(135000);
  assert.equal(reverseLines('a\nb\n','a\n'+long+'\n',long+'\nb\n'),null);
  const repeated='z\n'.repeat(1024);
  assert.equal(reverseLines('a\n'+repeated+'b','A\n'+repeated+'b','a\n'+repeated+'B'),null);
  assert.equal(reverseLines(repeated,repeated,'before'),'before');
});

test('数千行文本的少量独立修改无需构造全尺寸差异矩阵',()=>{
  const lines=Array.from({length:12000},(_,i)=>'line '+i+'\n');
  const change=indices=>lines.map((line,i)=>indices.includes(i)?'updated '+line:line).join('');
  assert.equal(reverseLines(lines.join(''),change([0,4000,11999]),change([1,3999,9000])),
    change([0,1,3999,4000,9000,11999]));
});
