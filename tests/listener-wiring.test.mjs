// 0.37.0 监听器：接线与行为守卫（源码钉 + 可执行断言）。
//
// 这里钉的都是「漏一处就静默坏掉」的地方：
//   · source 白名单四处（会话读回 / 追加 / 自动消息判定 / 意图判定）
//   · 监听器事件不展开 @ 引用、不注入项目档案、不吃持久任务前置文案
//   · 无人值守回合的工具白名单里没有 listener（监听器不能自己造监听器）
//   · 调度器单实例（index / IPC / 工具三处都走 engineUrl 动态加载）
//   · 手机端不能建 / 不能继续监听器
//   · 命令监听器的护栏（strict 桌面绕路、审批、脱敏环境）
//   · /watch 解析、右栏面板、事件消息的来源标识、英文词典
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';

const ROOT = path.resolve(import.meta.dirname, '..');
const read = (rel) => readFileSync(path.join(ROOT, rel), 'utf8').replace(/\r/g, '');
/** 只留代码：去掉块注释与整行 // 注释（避免注释里出现同样的字样让钉子变成空钉） */
const code = (rel) => read(rel)
  .replace(/\/\*[\s\S]*?\*\//g, '')
  .split('\n')
  .filter((line) => !line.trim().startsWith('//'))
  .join('\n');

test('工具 schema：AGENT_TOOLS_SCHEMA 里真的有 listener（外审发现过这条漏掉、界面全绿但 AI 根本看不到工具）', async () => {
  const { AGENT_TOOLS_SCHEMA } = await import('../desktop/src/main/agent-service.mjs');
  const schema = AGENT_TOOLS_SCHEMA.find((s) => s?.function?.name === 'listener');
  assert.ok(schema, 'schema 数组里必须有 listener');
  const props = schema.function.parameters.properties;
  assert.deepEqual(props.action.enum, ['add', 'list', 'cancel']);
  assert.deepEqual(props.type.enum, ['github-issues', 'command']);
  assert.ok(props.every_minutes && props.repo && props.command && props.id, '参数要齐全');
  // 提示词里也要点名它（模型不看到提示就不会用）
  assert.match(code('desktop/src/main/agent-service.mjs'), /就用 listener 真的设上监听器/);
});

test('source 白名单：四处都认 listener-event，且只有自动来源会被存档 / 压缩成系统消息', () => {
  const sessions = code('desktop/src/main/sessions.mjs');
  assert.match(sessions, /const AUTOMATIC_SOURCES = \[[^\]]*'listener-event'/);
  assert.match(sessions, /AUTOMATIC_SOURCES\.includes\(storedSource\)/);
  assert.match(sessions, /AUTOMATIC_SOURCES\.includes\(source\)/);
  const service = code('desktop/src/main/agent-service.mjs');
  assert.match(service, /message\?\.source === 'listener-event'/);
  assert.match(service, /input\.source === 'listener-event' \? LISTENER_NOTE/);
  assert.match(service, /const LISTENER_NOTE = /);
  assert.match(code('desktop/src/main/desktop-intent.mjs'), /message\.source === 'listener-event'/);
});

test('投递：监听器事件走持久任务队列，kind/source/指令/occurrence 都接上', () => {
  const agent = code('desktop/src/main/ipc/ipc-agent.mjs');
  assert.match(agent, /row\.kind === 'listener' \? 'listener-event'/);
  assert.match(agent, /job\.kind !== 'listener'/, '监听器回合不吃「持久任务」前置文案');
  assert.match(agent, /enqueueListenerEvent/);
  assert.match(agent, /listener\.occurrence/, '用内容哈希作幂等键');
  assert.match(agent, /seenKeys: \(Array\.isArray\(items\)/, '被取消的排队回合要能撤回 seen');
  assert.match(agent, /row\?\.duplicate && row\.status !== 'pending' && row\.status !== 'running'/, '上次没跑完的同一批要换新行重投');
  const durable = code('desktop/src/main/durable-runs.mjs');
  assert.match(durable, /run\.kind === 'listener' && status === 'completed' && run\.prompt\.length > 300/, '只有正常跑完才截掉事件正文（待核对的要留着）');
  assert.match(durable, /seenKeys/, '入队要保存这批内容的 key');
  assert.match(agent, /owned\.filter\(\(row\) => row\.kind !== 'listener'\)/, '/long 列表不混入监听事件');
  assert.match(agent, /if \(job\?\.kind === 'listener'\) await sessions\.appendNotice/, '事件回合有「监听器触发」提示行');
});

test('事件正文不走用户原话的展开通道：@ 引用 / 项目档案注入都跳过', () => {
  const agent = code('desktop/src/main/ipc/ipc-agent.mjs');
  assert.match(agent, /const externalEvent = .*source === 'listener-event'/);
  assert.match(agent, /for \(const p of externalEvent \? \[\] : extractPaths\(userMsg\)\)/);
  assert.match(agent, /if \(!externalEvent && text\.includes\('@'\)\)/);
});

test('无人值守回合的工具表：没有 listener / schedule_wakeup / web_fetch；run_command 只给只读命令', () => {
  const agent = code('desktop/src/main/ipc/ipc-agent.mjs');
  const block = agent.match(/const DURABLE_READ_TOOLS = new Set\(\[([^\]]*)\]\)/);
  assert.ok(block, '白名单声明要能找到');
  const names = block[1].split(',').map((s) => s.trim().replace(/^'|'$/g, '')).filter(Boolean);
  // 0.37.6：run_command 从「完全不给」改为「只给只读命令」——真机里定时唤醒要 ffprobe 验收成片，
  // 连拿三次 Unknown tool 后只能写「我做不到」。写入类、出网类、能自改配置的仍然不给。
  for (const banned of ['listener', 'schedule_wakeup', 'web_fetch', 'web_search', 'edit_file', 'write_file', 'mcp__anything']) {
    assert.ok(!names.includes(banned), `白名单里不能有 ${banned}`);
  }
  assert.ok(names.includes('run_command'), 'run_command 在白名单里，但由 isDurableSafeCommand 逐条限成只读命令');
  assert.match(agent, /if \(!readOnlyCommand && !canRequestEdits\)/, '非只读命令 + 非可写持久任务 → 必须拒绝');
  assert.match(agent, /permittedDurableTool/, 'restricted 回合的 schema 必须按白名单过滤');
});

test('调度器单实例：index / IPC / 工具三处都用动态加载（与 index 同一个 engineUrl 实例）', () => {
  const index = code('desktop/src/main/index.mjs');
  assert.ok(index.includes("engineUrl('desktop/src/main/listener-scheduler.mjs')"), 'index 用 engineUrl 加载调度器');
  assert.ok(index.includes("engineUrl('desktop/src/main/listener-sources.mjs')"), 'index 也用 engineUrl 加载来源');
  const agent = code('desktop/src/main/ipc/ipc-agent.mjs');
  assert.ok(agent.includes("engineUrl('desktop/src/main/listener-scheduler.mjs')"), 'AI 工具侧用 engineUrl 加载调度器');
  const ipc = code('desktop/src/main/ipc/ipc-listeners.mjs');
  assert.ok(ipc.includes("'desktop/src/main/listener-scheduler.mjs'"), 'IPC 传的是 engineUrl 路径');
  assert.ok(ipc.includes('const load = typeof engineUrl ==='), 'IPC 通过注入的 engineUrl 解析');
  // ipc-listeners 不能静态 import 调度器（会拿到另一个模块实例）
  assert.ok(!/import\s+[^;]*from\s+'\.\.\/listener-scheduler\.mjs'/.test(ipc), 'ipc-listeners 不能静态 import 调度器');
  assert.match(index, /stopListenerScheduler\(\)/, '退出时要停掉调度器');
  assert.match(index, /'finalcheck:listeners-changed'/, '状态变化要推给界面');
  assert.match(index, /sessionProjectPath: \(sessionId\) => backend\.sessionProjectPath\(sessionId\)/, '每次检查前确认会话还在、项目没变');
  const scheduler = code('desktop/src/main/listener-scheduler.mjs');
  assert.match(scheduler, /会话已移到其它项目/, '命令监听器在项目移动后要停用');
  assert.match(scheduler, /unseeCanceled/, '暂停撤销排队回合的 seen');
  const backend = code('desktop/src/main/backend.mjs');
  assert.match(backend, /registerListenerIpc\(\{/, '要注册监听器 IPC');
  assert.match(backend, /enqueueListenerEvent/);
  assert.match(backend, /cancelListener/);
  assert.match(backend, /sessionProjectPath/);
  assert.match(backend, /getPolicyMode/);
});

test('手机端：不能建监听器、不能继续；列表 / 暂停 / 全停 / 删除放行', async () => {
  const { phoneDenyReason } = await import('../desktop/src/main/mobile/mobile-access.mjs');
  assert.ok(phoneDenyReason('finalcheck:listeners:add'), '手机不能 add');
  assert.ok(phoneDenyReason('finalcheck:listeners:enable'), '手机不能把暂停的重新启用');
  for (const ch of ['finalcheck:listeners:list', 'finalcheck:listeners:remove', 'finalcheck:listeners:stop-all']) {
    assert.equal(phoneDenyReason(ch), null, `${ch} 应放行`);
  }
  // 手机发起的回合里，AI 工具也只能建 issue 监听器
  const agent = code('desktop/src/main/ipc/ipc-agent.mjs');
  assert.match(agent, /fromPhone && String\(input\?\.type \|\| ''\) === 'command'/, '手机回合不能建命令监听器');
  assert.match(agent, /listeners: modelListeners\(sessionId, \{ fromPhone \}\)/);
  assert.match(agent, /fromPhone: e\?\.fromPhone === true/);
});

test('命令监听器的护栏：strict 桌面绕路 + 审批 + 脱敏环境 + 每次执行前复查', () => {
  const tools = code('desktop/src/main/agent-tools.mjs');
  assert.match(tools, /desktopBypassVerdict\(command, projectPath, getDesktopToolsAsync, \{ strict: true \}\)/);
  assert.match(tools, /tool: 'listener'/, '命令监听器要过审批');
  assert.match(tools, /permissions\?\.sessionAllowed\?\.\('listener', target, approvalScope\)/, '同一命令的「本会话总是允许」可以复用');
  assert.match(tools, /请写成 owner\/repo|listener/, 'listener 工具要有校验');
  const bypass = code('desktop/src/main/desktop-bypass.mjs');
  assert.match(bypass, /export async function desktopBypassVerdict\([^)]*strict = false/);
  assert.match(bypass, /!strict && typeof getDesktopToolsAsync === 'function'/, 'strict 模式不看桌面操作授权');
  const sources = code('desktop/src/main/listener-sources.mjs');
  assert.match(sources, /desktopBypassVerdict\(command, cwd, null, \{ strict: true \}\)/, '每次执行前复查');
  assert.match(sources, /policyCommandCheck\(\{\}, command\)/, '策略黑名单要复查');
  assert.match(sources, /env \|\| scrubEnv\(process\.env\)\.env/, '不传 env 也要脱敏');
  assert.match(sources, /existsSync\(cwd\)/, '目录不存在不执行');
  // ipc-listeners 的 /watch run 路径同样过护栏（且只读模式在建的时候就拒绝）
  const ipcList = code('desktop/src/main/ipc/ipc-listeners.mjs');
  assert.match(ipcList, /desktopBypassVerdict\(cmd, projectPath, null, \{ strict: true \}\)/);
  assert.match(ipcList, /mode === 'readonly'/, '只读模式下不能建命令监听器');
  assert.match(code('desktop/src/main/listener-sources.mjs'), /skipped: true, reason: '当前是只读模式/, '只读模式下执行期也跳过');
});

test('/watch 解析：四种用法 + 间隔/标签消歧', async () => {
  const { parseWatchCommand, formatEvery, formatAgo, COMMANDS } = await import('../desktop/src/renderer/lib/app-helpers.mjs');
  assert.deepEqual(parseWatchCommand('/watch list'), { ok: true, action: 'list' });
  assert.deepEqual(parseWatchCommand('/watch stop all'), { ok: true, action: 'stop', id: 'all' });
  const gh = parseWatchCommand('/watch issues https://github.com/o/r/issues 10m bug,ui');
  assert.equal(gh.ok, true);
  assert.equal(gh.type, 'github-issues');
  assert.equal(gh.repo, 'https://github.com/o/r/issues');
  assert.equal(gh.every, '10m');
  assert.equal(gh.labels, 'bug,ui');
  const ghNoEvery = parseWatchCommand('/watch issues o/r bug');
  assert.equal(ghNoEvery.every, '');
  assert.equal(ghNoEvery.labels, 'bug', '第二个 token 不是时长就当标签');
  const run = parseWatchCommand('/watch run 10m -- git fetch --dry-run');
  assert.equal(run.ok, true);
  assert.equal(run.type, 'command');
  assert.equal(run.every, '10m');
  assert.equal(run.command, 'git fetch --dry-run', '-- 之后原样保留');
  const runNoEvery = parseWatchCommand('/watch run echo hi');
  assert.equal(runNoEvery.every, '');
  assert.equal(runNoEvery.command, 'echo hi');
  assert.equal(parseWatchCommand('/watch').ok, false);
  assert.equal(parseWatchCommand('/watch nope x').ok, false);
  assert.equal(parseWatchCommand('/watch stop').ok, false);
  // 斜杠菜单能看到 /watch
  assert.ok(COMMANDS.some((c) => c.id === 'watch' && c.descriptionEn && !/[\u4e00-\u9fff]/.test(c.descriptionEn)));
  // 界面文案（用真实 t()，zh 模式原样返回并替换占位符）
  const { t } = await import('../desktop/src/renderer/i18n/core.mjs');
  assert.equal(formatEvery(300_000, t), '每 5 分钟');
  assert.equal(formatEvery(90 * 60_000, t), '每 1 小时 30 分钟');
  assert.equal(formatAgo(30 * 60_000, t), '30 分钟前');
});

test('渲染层：/watch 分支在 send() 里、事件消息有来源标识、右栏有监听器区块、审批条认 listener', () => {
  const app = code('desktop/src/renderer/App.jsx');
  assert.ok(app.includes('^\\/watch(?:\\s|$)'), 'send() 里要识别 /watch');
  assert.ok(!app.includes('^\\/?watch'), '不能把不带斜杠的 "watch ..." 当命令吞掉（那是普通英文句子）');
  assert.match(app, /parseWatchCommand\(typedRaw\)/);
  assert.match(app, /y\.listeners\?\.add\(\{/);
  assert.match(app, /\.\.\.\(m\.source \? \{ source: m\.source \} : \{\}\)/, '读档要保留 source（否则事件画成普通用户气泡）');
  const list = code('desktop/src/renderer/components/MessageList.jsx');
  assert.match(list, /data-testid="auto-message"/);
  assert.match(list, /m\.source === 'listener-event'/);
  const rail = code('desktop/src/renderer/chat/RailLauncher.jsx');
  assert.match(rail, /data-testid="rail-listeners"/);
  assert.match(rail, /y\.onListenersChanged\?\./);
  assert.match(code('desktop/src/renderer/components/Composer.jsx'), /approval\.tool === 'listener'/);
  const preload = code('desktop/src/preload/index.mjs');
  assert.match(preload, /finalcheck:listeners:list/);
  assert.match(preload, /onListenersChanged/);
});

test('英文词典：监听器相关界面文案都有翻译', async () => {
  const { hasTranslation } = await import('../desktop/src/renderer/i18n/core.mjs');
  for (const key of [
    '监听器', '已暂停', '暂停', '展开全文', '（系统自动消息）', '监听中', '每 {n} 分钟', '{n} 分钟前',
    '请先打开一个会话，再设监听器', '监听器没建成：{msg}', '已停掉监听器 {id}', '监听器 · {n} 个',
    'Agent 请求创建监听器（以后会定时在后台执行这条命令），需要你的授权'
  ]) {
    assert.equal(hasTranslation(key), true, `缺英文：${key}`);
  }
});
