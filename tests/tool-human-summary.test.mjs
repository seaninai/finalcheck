import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { describeToolActivity } from '../desktop/src/renderer/lib/tool-human-summary.mjs';
import { setLanguage, hasTranslation } from '../desktop/src/renderer/i18n/core.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '..');
const CJK = /[\u3400-\u9fff]/;

after(() => {
  setLanguage('zh');
});

test('computer_* 工具家族：中文与英文均输出自然人话', () => {
  setLanguage('zh');

  assert.equal(describeToolActivity({ name: 'computer_screenshot', args: {} }).action, '查看桌面画面');
  assert.equal(describeToolActivity({ name: 'computer_screenshot', args: { window_title: '画图' } }).action, '查看「画图」窗口');
  assert.equal(describeToolActivity({ name: 'computer_screenshot', args: { region: { x: 0, y: 0, width: 100, height: 100 } } }).action, '放大查看局部画面');
  assert.equal(describeToolActivity({ name: 'computer_screenshot', args: { grid: true } }).action, '查看画面（坐标网格）');

  assert.equal(describeToolActivity({ name: 'computer_action', args: { action: 'left_click', ref: '#12' } }).action, '点击控件 #12');
  const clickCoord = describeToolActivity({ name: 'computer_action', args: { action: 'left_click', x: 320, y: 180 } });
  assert.equal(clickCoord.action, '点击画面');
  assert.equal(clickCoord.target, '(320, 180)');
  assert.equal(clickCoord.monoTarget, true);

  assert.equal(describeToolActivity({ name: 'computer_action', args: { action: 'double_click', ref: '#3' } }).action, '双击控件 #3');
  assert.equal(describeToolActivity({ name: 'computer_action', args: { action: 'right_click', x: 10, y: 20 } }).action, '右键点击');
  assert.equal(describeToolActivity({ name: 'computer_action', args: { action: 'drag', x: 1, y: 2, x2: 100, y2: 200 } }).action, '拖拽画布');
  assert.equal(describeToolActivity({ name: 'computer_action', args: { action: 'move', x: 50, y: 60 } }).action, '移动鼠标');
  assert.equal(describeToolActivity({ name: 'computer_action', args: { action: 'scroll', direction: 'up' } }).action, '向上滚动');
  assert.equal(describeToolActivity({ name: 'computer_action', args: { action: 'scroll', direction: 'down' } }).action, '向下滚动');
  assert.equal(describeToolActivity({ name: 'computer_action', args: { action: 'key', keys: 'Ctrl+S' } }).action, '按下按键 Ctrl+S');
  assert.equal(describeToolActivity({ name: 'computer_action', args: { action: 'focus', window_title: '记事本' } }).action, '切换到「记事本」窗口');
  assert.equal(describeToolActivity({ name: 'computer_action', args: { action: 'focus' } }).action, '切换前台窗口');
  assert.equal(describeToolActivity({ name: 'computer_action', args: { action: 'left_click', action_summary: '点击发送按钮' } }).action, '点击发送按钮');
  // AI 自己写的清晰人话摘要（无论中英文界面）均优先展示；只有垃圾/UUID/原始命令才回退默认文案
  assert.equal(describeToolActivity({ name: 'computer_action', args: { action: 'left_click', ref: '#5', action_summary: 'Click send button' } }).action, 'Click send button');
  setLanguage('en');
  assert.equal(describeToolActivity({ name: 'computer_action', args: { action: 'left_click', ref: '#5', action_summary: '选油漆桶，点叶子内部填绿色' } }).action, '选油漆桶，点叶子内部填绿色');
  assert.equal(describeToolActivity({ name: 'computer_action', args: { action: 'left_click', action_summary: 'Click send button' } }).action, 'Click send button');
  setLanguage('zh');
  assert.equal(describeToolActivity({ name: 'computer_list_windows', args: {} }).action, '查看已打开的窗口');
  assert.equal(describeToolActivity({ name: 'computer_request_access', args: { apps: ['WINWORD'] } }).action, '申请操作桌面应用');
  assert.equal(describeToolActivity({ name: 'computer_wait', args: {} }).action, '等待画面变化');

  setLanguage('en');
  assert.equal(describeToolActivity({ name: 'computer_screenshot', args: {} }).action, 'Viewing desktop screen');
  assert.equal(describeToolActivity({ name: 'computer_action', args: { action: 'left_click', ref: '#12' } }).action, 'Click control #12');
  assert.equal(describeToolActivity({ name: 'computer_action', args: { action: 'scroll', direction: 'down' } }).action, 'Scroll down');
  assert.equal(describeToolActivity({ name: 'computer_list_windows', args: {} }).action, 'List open windows');
  setLanguage('zh');
});

test('computer_sequence 绝不泄露 screenshot_id UUID，并正确统计步骤', () => {
  const uuid = '1ea651f2-446b-40df-890a-116a4231ba1f';
  setLanguage('zh');
  const seq = describeToolActivity({
    name: 'computer_sequence',
    args: {
      screenshot_id: uuid,
      steps: [
        { action: 'left_click', x: 10, y: 10 },
        { action: 'left_click', x: 20, y: 20 },
        { action: 'drag', x: 30, y: 30, x2: 80, y2: 80 },
        { action: 'drag', x: 40, y: 40, x2: 90, y2: 90 },
        { action: 'drag', x: 50, y: 50, x2: 100, y2: 100 },
        { action: 'drag', x: 60, y: 60, x2: 110, y2: 110 }
      ]
    }
  });
  assert.equal(seq.action, '连续执行 6 步桌面操作');
  assert.equal(seq.target, '点击×2、拖拽×4');
  assert.ok(!seq.action.includes(uuid) && !seq.target.includes(uuid), '严禁泄露 UUID');

  const withSummary = describeToolActivity({
    name: 'computer_sequence',
    args: {
      screenshot_id: uuid,
      action_summary: '选油漆桶，点叶子内部填绿色',
      steps: [{ action: 'left_click', x: 1, y: 1 }, { action: 'left_click', x: 2, y: 2 }]
    }
  });
  assert.equal(withSummary.action, '选油漆桶，点叶子内部填绿色');
  assert.equal(withSummary.target, '', '有 AI 总结时不额外拼 click ×2');
  assert.ok(!withSummary.action.includes(uuid) && !withSummary.target.includes(uuid));

  setLanguage('en');
  const enWithZhSummary = describeToolActivity({
    name: 'computer_sequence',
    args: {
      screenshot_id: uuid,
      action_summary: '选油漆桶，点叶子内部填绿色',
      steps: [{ action: 'left_click', x: 1, y: 1 }, { action: 'left_click', x: 2, y: 2 }]
    }
  });
  assert.equal(enWithZhSummary.action, '选油漆桶，点叶子内部填绿色');
  assert.equal(enWithZhSummary.target, '', '英文界面展示中文 AI 总结时绝不拼接 click ×2');
  setLanguage('zh');

  const badSummary = describeToolActivity({
    name: 'computer_sequence',
    args: {
      screenshot_id: uuid,
      action_summary: uuid,
      steps: [{ action: 'left_click', x: 1, y: 1 }]
    }
  });
  assert.equal(badSummary.action, '连续执行 1 步桌面操作');
  assert.ok(!badSummary.action.includes(uuid));

  setLanguage('en');
  const enSeq = describeToolActivity({
    name: 'computer_sequence',
    args: {
      screenshot_id: uuid,
      steps: [{ action: 'left_click' }, { action: 'drag' }]
    }
  });
  assert.equal(enSeq.action, 'Run 2 desktop steps');
  assert.equal(enSeq.target, 'click ×1, drag ×1');
  assert.ok(!enSeq.action.includes(uuid) && !enSeq.target.includes(uuid));
  setLanguage('zh');
});

test('computer_action(type) 绝不泄露密码或长明文，只显示字数', () => {
  const secret = 'SuperSecretPassword!2027#';
  setLanguage('zh');
  const zh = describeToolActivity({
    name: 'computer_action',
    args: { action: 'type', text: secret }
  });
  assert.equal(zh.action, '输入文字');
  assert.equal(zh.target, `${secret.length} 字`);
  assert.ok(!zh.action.includes(secret) && !zh.target.includes(secret), '严禁泄露密码明文');

  setLanguage('en');
  const en = describeToolActivity({
    name: 'computer_action',
    args: { action: 'type', text: secret }
  });
  assert.equal(en.action, 'Type text');
  assert.equal(en.target, `${secret.length} chars`);
  assert.ok(!en.action.includes(secret) && !en.target.includes(secret));
  setLanguage('zh');
});

test('run_command 智能意图分类：翻译常见命令为人话，且优先使用 label/description', () => {
  setLanguage('zh');
  assert.equal(describeToolActivity({ name: 'run_command', args: { label: '启动本地开发服务', command: 'npm run dev' } }).action, '启动本地开发服务');
  assert.equal(describeToolActivity({ name: 'run_command', args: { description: '验证打包产物', command: 'ls dist' } }).action, '验证打包产物');

  assert.equal(describeToolActivity({ name: 'run_command', args: { command: 'npm test' } }).action, '运行测试');
  assert.equal(describeToolActivity({ name: 'run_command', args: { command: 'cd desktop && node --test tests/foo.test.mjs' } }).action, '运行测试');
  assert.equal(describeToolActivity({ name: 'run_command', args: { command: 'pytest -q' } }).action, '运行测试');
  assert.equal(describeToolActivity({ name: 'run_command', args: { command: 'npm run lint' } }).action, '检查代码规范');
  assert.equal(describeToolActivity({ name: 'run_command', args: { command: 'tsc --noEmit' } }).action, '检查代码规范');
  assert.equal(describeToolActivity({ name: 'run_command', args: { command: 'npm run build' } }).action, '构建打包项目');
  assert.equal(describeToolActivity({ name: 'run_command', args: { command: 'npm install' } }).action, '安装项目依赖');
  assert.equal(describeToolActivity({ name: 'run_command', args: { command: 'git status' } }).action, '查看代码改动');
  assert.equal(describeToolActivity({ name: 'run_command', args: { command: 'git diff --stat' } }).action, '查看代码改动');
  assert.equal(describeToolActivity({ name: 'run_command', args: { command: 'git commit -m "feat: x"' } }).action, '提交或同步代码');
  assert.equal(describeToolActivity({ name: 'run_command', args: { command: 'ls -la "C:/Users/admin/very/long/path"' } }).action, '整理文件');
  assert.equal(describeToolActivity({ name: 'run_command', args: { command: 'curl -s https://api.example.com/health' } }).action, '请求网络接口');
  assert.equal(describeToolActivity({ name: 'run_command', args: { command: 'Start-Process mspaint' } }).action, '启动桌面应用');

  const inlinePy = describeToolActivity({ name: 'run_command', args: { command: 'python -c "import os; print(os.listdir())"' } });
  assert.equal(inlinePy.action, '运行脚本');
  assert.equal(inlinePy.target, '', '内联 python -c 代码不裸露到摘要行');

  const scriptRun = describeToolActivity({ name: 'run_command', args: { command: 'node scripts/e2e.mjs --headed' } });
  assert.equal(scriptRun.action, '运行脚本');
  assert.equal(scriptRun.target, 'e2e.mjs');
  assert.equal(scriptRun.monoTarget, true);

  setLanguage('en');
  assert.equal(describeToolActivity({ name: 'run_command', args: { command: 'npm test' } }).action, 'Run tests');
  assert.equal(describeToolActivity({ name: 'run_command', args: { command: 'git status' } }).action, 'Check git changes');
  assert.equal(describeToolActivity({ name: 'run_command', args: { command: 'ls -la' } }).action, 'Organize files');
  setLanguage('zh');
});

test('文件代码 / 浏览器 / 搜索 / 子代理 / MCP 兜底：对象精炼无冗长路径或裸 UUID', () => {
  setLanguage('zh');

  const read = describeToolActivity({
    name: 'read_file',
    args: { path: 'D:/BUtest/finalcheck/desktop/src/renderer/pages/SettingsPage.jsx' },
    result: { totalLines: 120 }
  });
  assert.equal(read.action, '阅读文件');
  assert.equal(read.target, 'SettingsPage.jsx');
  assert.equal(read.extra, '120 行');
  assert.equal(read.monoTarget, true);

  const readRange = describeToolActivity({
    name: 'read_file',
    args: { path: 'D:/proj/MessageList.jsx', start_line: 1, end_line: 280 }
  });
  assert.equal(readRange.target, 'MessageList.jsx #L1-280');

  assert.equal(describeToolActivity({ name: 'read_file', args: { path: 'a/b.js' } }, { running: true }).action, '正在阅读文件');

  const edit = describeToolActivity({
    name: 'edit_file',
    args: { path: '/repo/src/app.js' },
    result: { added: 12, removed: 4 }
  });
  assert.equal(edit.action, '修改文件');
  assert.equal(edit.target, 'app.js');
  assert.equal(edit.added, 12);
  assert.equal(edit.removed, 4);

  assert.equal(describeToolActivity({ name: 'write_file', args: { path: '/repo/out.md' } }).action, '写入文件');
  assert.equal(describeToolActivity({ name: 'grep_code', args: { pattern: 'describeToolActivity' } }).action, '搜索代码');
  assert.equal(describeToolActivity({ name: 'glob_files', args: { path: '/repo/desktop/src/renderer' } }).target, 'renderer');
  assert.equal(describeToolActivity({ name: 'present_artifact', args: { path: 'D:/BUtest/report.pdf' } }).target, 'report.pdf');

  const nav = describeToolActivity({ name: 'browser_navigate', args: { url: 'https://www.github.com/seaninai/finalcheck' } });
  assert.equal(nav.action, '打开网页');
  assert.equal(nav.target, 'github.com');
  assert.equal(describeToolActivity({ name: 'browser_click', args: {} }).action, '点击网页元素');
  assert.equal(describeToolActivity({ name: 'browser_type', args: { text: 'my-secret-password' } }).target, '');
  assert.equal(describeToolActivity({ name: 'browser_screenshot', args: {} }).action, '查看网页画面');
  assert.equal(describeToolActivity({ name: 'browser_read', args: { url: 'https://docs.example.com/a' } }).action, '读取网页内容');
  assert.equal(describeToolActivity({ name: 'browser_scroll', args: {} }).action, '滚动网页');
  assert.equal(describeToolActivity({ name: 'browser_eval', args: {} }).action, '检查网页状态');
  assert.equal(describeToolActivity({ name: 'browser_close', args: {} }).action, '关闭网页标签');

  assert.equal(describeToolActivity({ name: 'web_search', args: { query: 'Electron 33 release notes' } }).action, '联网搜索');
  assert.equal(describeToolActivity({ name: 'web_fetch', args: { url: 'https://nodejs.org/en' } }).target, 'nodejs.org');
  assert.equal(describeToolActivity({ name: 'read_playbook', args: { topic: 'computer-use' } }).action, '查阅操作指南');
  assert.equal(describeToolActivity({ name: 'list_playbooks', args: {} }).action, '查看可用技能');
  assert.equal(describeToolActivity({ name: 'remember_project', args: { fact: '使用 pnpm' } }).action, '记下项目约定');
  assert.equal(describeToolActivity({ name: 'todo_write', args: { todos: [{}, {}] } }).target, '2 项');
  assert.equal(describeToolActivity({ name: 'ask_user', args: { question: '是否继续？' } }).action, '向你确认信息');
  assert.equal(describeToolActivity({ name: 'spawn_agent', args: { description: '排查布局错位' }, result: { toolCount: 5 } }).extra, '5 次工具');
  assert.equal(describeToolActivity({ name: 'run_workflow', args: {} }).action, '执行多步工作流');
  assert.equal(describeToolActivity({ name: 'audit_project', args: { dir: '/repo/app' } }).action, '体检扫描项目');
  assert.equal(describeToolActivity({ name: 'probe_target', args: { url: 'http://127.0.0.1:3000/api' } }).action, '探测目标服务');
  assert.equal(describeToolActivity({ name: 'stress_target', args: { url: 'http://127.0.0.1:3000', duration: 15 } }).action, '执行压力测试');
  assert.equal(describeToolActivity({ name: 'download_gate', args: { dir: '/repo' } }).action, '检查依赖下载安全');
  assert.equal(describeToolActivity({ name: 'listener', args: { name: 'CI 监听' } }).action, '配置事件监听');

  const mcp = describeToolActivity({
    name: 'mcp_linear_create_issue',
    args: { id: '1ea651f2-446b-40df-890a-116a4231ba1f', title: '修复登录弹窗' }
  });
  assert.equal(mcp.action, 'linear create issue');
  assert.equal(mcp.target, '修复登录弹窗');

  setLanguage('en');
  assert.equal(describeToolActivity({ name: 'web_search', args: { query: 'test' } }).action, 'Web search');
  assert.equal(describeToolActivity({ name: 'spawn_agent', args: { description: 'Check layout' } }).action, 'Delegate to subagent');
  assert.equal(describeToolActivity({ name: 'browser_navigate', args: { url: 'https://example.com' } }).action, 'Open webpage');
  setLanguage('zh');
});

test('i18n 完整性与 ProcessTimeline 回归契约', () => {
  const src = readFileSync(path.join(repoRoot, 'desktop/src/renderer/lib/tool-human-summary.mjs'), 'utf8');
  const re = /(?:^|[^\w$.])t\(\s*(['"])((?:\\.|(?!\1)[^\\])*)\1/g;
  const missing = [];
  let m;
  while ((m = re.exec(src))) {
    const key = m[2];
    if (!CJK.test(key)) continue;
    if (!hasTranslation(key)) missing.push(key);
  }
  assert.deepEqual(missing, [], `缺少英文翻译：${missing.join(' / ')}`);

  const tl = readFileSync(path.join(repoRoot, 'desktop/src/renderer/chat/ProcessTimeline.jsx'), 'utf8');
  assert.match(tl, /describeToolActivity/, 'ProcessTimeline 必须接入 describeToolActivity');
  assert.match(tl, /case 'capture_screenshot':/, '必须保留 capture_screenshot 回归契约');
  assert.match(tl, /data-testid="tool-elapsed"/, '必须保留 tool-elapsed 标记');
  assert.match(tl, /<span>\{e\.name\}<\/span>/, '展开面板必须显示原始工具名便于排障');
});
