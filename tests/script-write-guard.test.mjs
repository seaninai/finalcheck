// 0.38.0：用脚本改文件（node -e / python -c 里 writeFileSync）要被改道到 edit_file。
//
// 真机数据（D:\fcloud-fc 会话）：
//   66 次改动是 `node -e` + readFileSync→replace→writeFileSync（占改动总数 41%），
//   绕过写前快照 / diff / 证据账本 —— 改坏了不能 rollback，报告里的「我改了什么」只能靠模型复述。
//   模型这么做的原因很实际：edit_file 当时一次只能改一处，而它一条 node -e 能改 16 处。
// 所以这条改道要和 edit_file 的批量模式（edits[]）配对上线：堵掉坏路的同时给一条更好的路。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { shellReadRedirect } from '../desktop/src/main/shell-route.mjs';

test('脚本改文件：node -e / node --eval / python -c 里写文件 → 改道', () => {
  const cases = [
    `cd D:/p && node -e "const fs=require('fs');let s=fs.readFileSync('a.js','utf8');s=s.replace('x','y');fs.writeFileSync('a.js',s)"`,
    `node --eval "require('fs').writeFileSync('a','b')"`,
    `node -e "require('fs').appendFileSync('log.txt','line')"`,
    `node -e "const fs=require('fs');fs.promises.writeFile('a','b')"`,
    `python -c "open('a.txt','w').write('x')"`,
    `powershell -c "Set-Content a.txt 'x'"`
  ];
  for (const c of cases) {
    const r = shellReadRedirect(c);
    assert.ok(r, `应当改道：${c.slice(0, 70)}`);
    assert.match(r.message, /edit_file/, '提示要指向 edit_file');
    assert.match(r.message, /edits/, '要告诉它用批量模式（否则它还是会嫌麻烦）');
  }
});

test('脚本只读/构建：正常放行，不能误拦', () => {
  const cases = [
    `node -e "console.log(1+1)"`,
    `node --version`,
    `node -e "const fs=require('fs');console.log(fs.readFileSync('a.js','utf8').length)"`,
    `node render.mjs --frames`,
    `node -e "const x=[1,2,3].map(n=>n*2);console.log(x)"`,
    `python -c "print(sum([1,2,3]))"`
  ];
  for (const c of cases) {
    assert.equal(shellReadRedirect(c), null, `不该拦：${c}`);
  }
});

test('sed -i 的改道提示也指向批量模式', () => {
  const r = shellReadRedirect(`sed -i 's/a/b/g' src/main.js`);
  assert.ok(r);
  assert.match(r.message, /edit_file/);
  assert.match(r.message, /edits/);
});
