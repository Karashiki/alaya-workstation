import assert from 'node:assert/strict';
import test from 'node:test';
import {environmentBlockNotice,isEnvironmentBlock} from '../review-block.mjs';

test('a blocked verdict covers environments beyond browsers and never claims approval',()=>{
  assert.ok(isEnvironmentBlock('blocked','工位缺少指定真机，无法实测触屏操作。'));
  assert.ok(isEnvironmentBlock('blocked','需要修复测试环境后复测，无需修改游戏。'));
  assert.match(environmentBlockNotice,/尚未通过/);
  assert.match(environmentBlockNotice,/复测/);
  assert.match(environmentBlockNotice,/预览/);
});

test('legacy review notes from both V2 checks describe a browser environment block',()=>{
  const initial='实机验收受阻，需补测。V2 哈希前缀匹配，本轮独立复跑 8 组逻辑用例全部通过。Chrome 普通窗口打开后显示无标题，日志报 GPU 进程不可用。请在可正常渲染的桌面复测相同版本，补录两种路线、胜负重开及末段帧时间，再决定是否调整难度。未修改交接文件。';
  const followUp='复审结论：实机验收仍受阻，暂缓交件。HTML 与证据包哈希前缀均匹配。最小 Canvas 对照页独立复现 Chrome GPU 致命错误，Edge 查询超时。建议保留原难度，待授权桌面通过 CANVAS_OK 和键盘对照后，补测两种打法。未修改交接件。';
  for (const note of [initial,followUp]) {
    assert.ok(isEnvironmentBlock('revise',note));
    assert.equal(isEnvironmentBlock('pass',note),false);
    assert.equal(isEnvironmentBlock('invalid',note),false);
  }
});

test('an explicit request for a product fix takes priority even with a blocked verdict',()=>{
  for (const verdict of ['blocked','revise']) {
    const note='实机验收受阻，Chrome 启动失败。另发现角色碰撞错误，请程序修复后交回。';
    assert.equal(isEnvironmentBlock(verdict,note),false);
    assert.equal(isEnvironmentBlock(verdict,'实机验收受阻，Chrome 启动失败。修正伤害计算后再次提交。'),false);
  }
});

test('missing coverage, product failures and generic browser mentions do not stop revision',()=>{
  for (const note of ['尚未进行实机验收。','实机验收受阻，游戏 Canvas 没有绘制敌人。','Chrome 启动超时一次，重试后实机通过。','请增加留白。']) {
    assert.equal(isEnvironmentBlock('revise',note),false,note);
  }
  assert.equal(isEnvironmentBlock('blocked',' '),false);
  assert.equal(isEnvironmentBlock('blocked',null),false);
});
