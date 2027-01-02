import test from 'node:test';
import assert from 'node:assert/strict';
import { SEQUENCE_ACTIONS, validateSequence, validateSequenceStep } from '../desktop/src/main/cu-sequence.mjs';
import { desktopBypassVerdict } from '../desktop/src/main/desktop-bypass.mjs';
import { registerComputerUseTools } from '../desktop/src/main/tools/cu-tools.mjs';
import { createWinFastCapture } from '../desktop/src/main/win-fast-capture.mjs';

test('cu-sequence: 支持 drag/left_click_drag 且默认上限提升至 12 步，仍禁止 focus', () => {
  assert.ok(SEQUENCE_ACTIONS.includes('drag'));
  assert.ok(SEQUENCE_ACTIONS.includes('left_click_drag'));
  assert.equal(validateSequenceStep({ action: 'drag', x: 100, y: 200, x2: 400, y2: 350 }, 0), null);
  assert.match(String(validateSequenceStep({ action: 'drag', x: 100, y: 200 }, 0)), /起点.*终点/);
  assert.match(String(validateSequenceStep({ action: 'focus', hwnd: 123 }, 0)), /不能是 focus/);

  const twelveSteps = Array.from({ length: 12 }, (_, i) => ({
    action: i % 2 === 0 ? 'left_click' : 'drag',
    x: 10 + i, y: 20 + i, ...(i % 2 === 1 ? { x2: 100 + i, y2: 120 + i } : {})
  }));
  assert.equal(validateSequence(twelveSteps), null);
  const thirteenSteps = [...twelveSteps, { action: 'left_click', x: 1, y: 1 }];
  assert.match(String(validateSequence(thirteenSteps)), /最多 12 步/);
});

test('desktop-bypass: 拦截用 Python/PIL/scipy 分析 finalcheck-shots 桌面截图，不误伤普通项目脚本', async () => {
  const blocked1 = await desktopBypassVerdict(
    'python -c "from PIL import Image; im=Image.open(r\'C:\\Users\\a\\AppData\\Local\\Temp\\finalcheck-shots\\desktop-20270101.jpg\')"'
  );
  assert.equal(blocked1?.deniedBy, 'policy');
  assert.equal(blocked1?.redirect, 'computer_screenshot_grid');

  const blocked2 = await desktopBypassVerdict(
    'cp "C:/Users/a/AppData/Local/Temp/finalcheck-shots/desktop-123.png" ./tmp.png'
  );
  assert.equal(blocked2?.deniedBy, 'policy');

  const allowed = await desktopBypassVerdict(
    'python -c "from PIL import Image; im=Image.open(\'D:/myproject/logo.png\'); print(im.size)"'
  );
  assert.equal(allowed, null);
});

test('cu-tools: 窗口模式下动作后自动回传保持 target:window + hwnd + grid，不跳回缩放全屏', async () => {
  const capturedCalls = [];
  const computerUse = {
    isUnrestricted: () => true,
    getFrameStreamStats: () => ({ running: true }),
    captureScreen: async (opts) => {
      capturedCalls.push(opts);
      const isWin = opts.target === 'window';
      return {
        ok: true,
        buf: Buffer.from([0xff, 0xd8, 0xff, 0xd9]),
        mime: 'image/jpeg',
        width: isWin ? 1683 : 1560,
        height: isWin ? 1032 : 878,
        screenshotId: `shot-${capturedCalls.length}`,
        canAct: true,
        windowSource: isWin ? 'fast-window' : 'screen',
        windowRect: isWin ? { x: 100, y: 50, width: 1683, height: 1032 } : null,
        targetHwnd: isWin ? (opts.hwnd || 723728) : null,
        grid: opts.grid ? (opts.gridStep || 100) : null,
        foreground: { hwnd: 723728, pid: 62420, process: 'mspaint', title: 'bird.png - Paint', tierLabel: 'full', granted: true },
        frameStream: { hit: true, settled: true, waitedMs: 120, changed: true, mode: isWin ? 'fast-window' : 'screen' }
      };
    },
    performAction: async (action) => ({
      ok: true,
      action,
      foregroundAtAction: { hwnd: 723728, pid: 62420, process: 'mspaint', title: 'bird.png - Paint' }
    })
  };

  const tools = {};
  registerComputerUseTools({
    tools,
    withDesktopTool: (_name, fn) => (args, ctx) => fn(computerUse, args, ctx),
    getDesktopToolsAsync: async () => ({ computerUse }),
    cuWorkflowUsed: { screenShots: 0, regions: 0, cuActive: false },
    cuWorkflowBudget: { screenShots: 2, regions: 2 },
    saveToolShotAsync: async () => ''
  });

  // 1) 拍 1:1 窗口图并开网格
  const s1 = await tools.computer_screenshot({ target: 'window', hwnd: 723728, grid: true, grid_step: 50 });
  assert.equal(s1.ok, true);
  assert.equal(s1.grid, 50);

  // 2) 单步拖拽动作 → 自动回传必须保持 target:'window' + hwnd:723728 + grid:true + gridStep:50
  const a1 = await tools.computer_action({
    action: 'drag', screenshot_id: s1.screenshot_id, x: 300, y: 300, x2: 600, y2: 500, action_summary: '画椭圆'
  });
  assert.equal(a1.ok, true);
  assert.equal(capturedCalls[1].target, 'window');
  assert.equal(capturedCalls[1].hwnd, 723728);
  assert.equal(capturedCalls[1].grid, true);
  assert.equal(capturedCalls[1].gridStep, 50);
  assert.equal(a1.observation.windowSource, 'fast-window');
  assert.match(a1.note, /1:1 前台窗口/);

  // 3) 复合动作连招含 drag → 自动回传同样保持窗口坐标系 + 网格
  const seq = await tools.computer_sequence({
    screenshot_id: a1.screenshot_id,
    steps: [
      { action: 'left_click', x: 520, y: 110 },
      { action: 'drag', x: 400, y: 300, x2: 700, y2: 500 }
    ],
    action_summary: '选形状并拖拽'
  });
  assert.equal(seq.ok, true);
  assert.equal(capturedCalls[2].target, 'window');
  assert.equal(capturedCalls[2].hwnd, 723728);
  assert.equal(capturedCalls[2].grid, true);
  assert.equal(capturedCalls[2].gridStep, 50);
});

test('win-fast-capture: 带原生像素坐标网格抓帧（gridStep=100）可正常编译并返回有效 JPEG', { skip: process.platform !== 'win32' && '仅 Windows' }, async () => {
  const cap = createWinFastCapture();
  try {
    const frame = await cap.grab({
      bounds: { x: 0, y: 0, width: 640, height: 360 },
      width: 640,
      height: 360,
      forceEncode: true,
      gridStep: 100
    });
    assert.ok(frame, '应返回有效帧');
    assert.equal(frame.width, 640);
    assert.equal(frame.height, 360);
    assert.equal(frame.gridStep, 100);
    assert.ok(frame.jpegBuf.length > 1000, 'JPEG 应非空');
    // JPEG SOI 魔数 0xFF 0xD8
    assert.equal(frame.jpegBuf[0], 0xff);
    assert.equal(frame.jpegBuf[1], 0xd8);
  } finally {
    cap.shutdown();
  }
});
