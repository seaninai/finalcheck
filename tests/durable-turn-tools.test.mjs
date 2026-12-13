// 0.37.6：自动回合（定时唤醒 / 后台任务 / 监听器 / 持久任务）的工具与命令白名单。
//
// 真机事故（D:\fcloud-fc 的「你不需要用任何 skill 你纯自己做」会话，seq 41 那条定时唤醒）：
//   ① run_command 连试 3 次 → {"error":"Unknown tool: run_command"}（不在 DURABLE_READ_TOOLS 里）
//   ② view_image 1ms 失败（同样不在白名单）
//   ③ present_artifact 连 schema 都没进 → 成片从没进过右栏
//   ④ 模型最后写「我做不到 ffprobe 校验这个文件」，把该做的验收丢给用户
// 修法：白名单加 view_image / present_artifact / run_command（只读命令），并把「未知工具」
// 换成「本回合没有 X + 可用清单」的可操作提示。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { isDurableSafeCommand } from '../desktop/src/main/ipc/ipc-agent.mjs';

const read = (rel) => readFileSync(new URL('../' + rel, import.meta.url), 'utf8');
const ipcAgent = read('desktop/src/main/ipc/ipc-agent.mjs');
const agentService = read('desktop/src/main/agent-service.mjs');
const agentTools = read('desktop/src/main/agent-tools.mjs');
const app = read('desktop/src/renderer/App.jsx');

test('自动回合白名单：放开 view_image / present_artifact / run_command', () => {
  const block = ipcAgent.slice(ipcAgent.indexOf('const DURABLE_READ_TOOLS'), ipcAgent.indexOf(']', ipcAgent.indexOf('const DURABLE_READ_TOOLS')) + 1);
  for (const name of ['view_image', 'present_artifact', 'run_command']) {
    assert.ok(block.includes(`'${name}'`), `自动回合白名单必须有 ${name}，否则真机再次变成「Unknown tool」`);
  }
  // 仍然不许写文件 / 改代码
  for (const name of ['write_file', 'edit_file', 'run_command_unsafe']) {
    if (name === 'run_command_unsafe') continue;
    assert.ok(!block.includes(`'${name}'`), `${name} 不能被自动回合放开`);
  }
});

test('只读命令白名单：ffprobe / ffmpeg -i / ls / stat 放行', () => {
  for (const cmd of [
    'ffprobe -v error -show_entries stream=codec_name -of csv=p=0 D:/fcloud-fc/promo/out/fcloud-promo.mp4',
    'ffprobe -v error -select_streams v:0 -show_entries stream=width,height,r_frame_rate,duration -of json "out/x.mp4"',
    'ffmpeg -i out/x.mp4',
    'ls -la D:/fcloud-fc/promo/out',
    'stat out/x.mp4',
    'file out/x.mp4',
    'sha256sum out/x.mp4',
    'ffprobe -v error -show_entries format=duration out/a.mp4 && ls out',
  ]) {
    assert.equal(isDurableSafeCommand(cmd), true, `应当放行：${cmd}`);
  }
});

test('只读命令白名单：写入 / 删改 / 网络 / 包管理器一律拒绝', () => {
  for (const cmd of [
    'rm -rf out',
    'del out\\x.mp4',
    'mv a.mp4 b.mp4',
    'cp a.mp4 b.mp4',
    'echo hi > out/x.txt',
    'cat a.txt >> out/b.txt',
    'ffmpeg -i in.mp4 out.mp4',            // 转码 = 写文件（有输出位置参数就拒）
    'ffmpeg -i in.mp4 -vf scale=640:-1 out.mp4',
    'npm install',
    'npx playwright install',
    'git status',
    'curl https://example.com',
    'powershell -c "rm out"',
    'cmd /c del out',
    'ls | tee out.txt',
    '',
    'node -e "require(`fs`).rmSync(`out`)"',
  ]) {
    assert.equal(isDurableSafeCommand(cmd), false, `应当拒绝：${cmd}`);
  }
});

test('只读命令白名单：命令替换 / 写文件开关 / 重定向一律拒绝（安全回归）', () => {
  // 这三个是自测时真的能绕过去的写法（0.37.6 加固前 `ffprobe `id` a.mp4` 与 `ls $(id)` 都判成安全）
  for (const cmd of [
    'ffprobe `id` a.mp4',
    'ls $(id)',
    'ffprobe -i a.mp4 -o out.txt',
    'ffprobe --output out.txt a.mp4',
    'ffprobe -v error -show_entries stream=codec_name -of csv=p=0 a.mp4\nrm -rf out',
    'ls $HOME'
  ]) {
    assert.equal(isDurableSafeCommand(cmd), false, `应当拒绝：${JSON.stringify(cmd)}`);
  }
});

test('未知工具提示可操作：说明没有这个工具并列出可用清单', () => {
  assert.match(agentService, /没有 \{name\} 这个工具/);
  assert.match(agentService, /本回合可用：\{list\}/);
  assert.match(agentService, /你可能是想用：\{list\}。/, '有相近名字要点出来（模型常编 run_code_probe_stop 这种不存在的工具）');
  assert.ok(!/未知工具: \{name\}/.test(agentService), '不能再说「未知工具」——模型看不懂，会连试三次');
});

test('自动回合的只读命令不弹审批（没人看着，弹了只能等 120s 自动拒绝）', () => {
  // 真机：定时唤醒里 ffprobe 弹了审批条 → 120s 后自动拒绝 → 模型只能写「我做不到」。
  assert.match(ipcAgent, /input\?\.tool === 'run_command' && isDurableSafeCommand\(String\(input\?\.summary \|\| ''\)\)/,
    '只读命令要直接放行，不能走 forcePrompt');
  assert.match(ipcAgent, /return Promise\.resolve\('allowed-once'\)/);
  // 写命令仍然要人审
  assert.match(ipcAgent, /return permissions\.requestApproval\(\{ \.\.\.input, forcePrompt: true/);
});

test('present_artifact 登记后通知右栏（artifact-present）', () => {
  assert.match(agentTools, /onActivity\?\.\(\{ kind: 'artifact-present', path: abs, title \}\)/);
  assert.match(app, /if \(ev\.kind === 'artifact-present'\)/);
  assert.match(app, /artifactAutoRef\.current\.path/, '同回合已打开过产物时不再抢用户正在看的图');
  assert.match(app, /setRailCollapsed\(false\)/, '右栏折起来时要展开');
});

test('自动回合的 run_command 要么只读、要么在可写持久任务里', () => {
  assert.match(ipcAgent, /const readOnlyCommand = name === 'run_command' && isDurableSafeCommand/);
  assert.match(ipcAgent, /if \(!readOnlyCommand && !canRequestEdits\)/, '并非可写持久任务时，非只读命令必须拒绝');
});
