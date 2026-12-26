import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { readFile, writeFile, mkdir, stat } from 'node:fs/promises';
import { dialog, shell, clipboard, nativeImage } from 'electron';
import { t } from '../../renderer/i18n/core.mjs';
import { assertArtifactPath } from '../artifact-gate.mjs';
import { OFFICE_EXTS, VIDEO_EXTS, officeToPdf } from '../preview-convert.mjs';
import { allowPreviewFile, isPreviewAllowed } from '../preview-allow.mjs';
import { createHtmlPreviewServer } from '../html-preview-server.mjs';

// ---- 附件 / 产物预览（右侧面板） ----
export function mediaUrl(abs) {
  return `fc-media://local/${encodeURIComponent(path.resolve(abs))}`;
}

export function registerWorkspaceIpc({ ipcMain, getWin, getDataRoot, imageMime }) {
  const attachDir = () => path.join(getDataRoot(), 'attachments');
  const htmlPreview = createHtmlPreviewServer();

  ipcMain.handle('finalcheck:pick-files', async () => {
    const r = await dialog.showOpenDialog(getWin(), { properties: ['openFile', 'multiSelections'] });
    return r.canceled ? [] : r.filePaths;
  });
  ipcMain.handle('finalcheck:attachment:save', async (_e, payload = {}) => {
    const name = String(payload.name || 'attachment').replace(/[^\w.\-\u4e00-\u9fa5]/g, '_').slice(-80);
    const b64 = String(payload.dataBase64 || '').replace(/^data:[^;]+;base64,/, '');
    const buf = Buffer.from(b64, 'base64');
    if (!buf.length) throw new Error(t('附件为空'));
    // 0.41：不再限制单个附件大小（用户：客户端接任意 API，收不收由网关定）
    await mkdir(attachDir(), { recursive: true });
    const file = path.join(attachDir(), `${Date.now()}-${randomUUID().slice(0, 6)}-${name}`);
    await writeFile(file, buf);
    return { path: file, name, size: buf.length };
  });
  ipcMain.handle('finalcheck:artifact:read', async (_e, p) => {
    // 敏感路径闸：%APPDATA%\FinalCheck（config.json）、~/.ssh、私钥名一律拒绝
    const gate = assertArtifactPath(p);
    if (!gate.ok) return { kind: 'missing', path: gate.path, name: path.basename(gate.path), error: gate.reason };
    const abs = gate.path;
    let st;
    try { st = await stat(abs); } catch (e) {
      // 产物可能在会话之后被移动/删除（agent 的临时文件很常见）：给可读提示，不把 ENOENT 原样抛给渲染层
      if (e && (e.code === 'ENOENT' || e.code === 'ENOTDIR')) return { kind: 'missing', path: abs, name: path.basename(abs), error: t('文件已不存在（可能已被删除或移动）') };
      throw e;
    }
    if (!st.isFile()) return { kind: 'missing', path: abs, name: path.basename(abs), error: t('不是文件') };
    const ext = path.extname(abs).toLowerCase();
    const base = { path: abs, name: path.basename(abs), size: st.size };
    // 视频：走 fc-media:// 流式协议（支持拖进度条），不整份读进内存，也不受 15MB 上限
    if (VIDEO_EXTS.has(ext)) return { ...base, kind: 'video', mime: VIDEO_EXTS.get(ext), url: mediaUrl(abs) };
    // PDF：分页查看器按需取字节（artifact:bytes），上限放宽到 200MB
    if (ext === '.pdf') {
      if (st.size > 200 * 1024 * 1024) throw new Error(t('文件过大（上限 200MB）'));
      return { ...base, kind: 'pdf', pdfPath: allowPreviewFile(abs) };
    }
    // PPT / Word：本机 LibreOffice 转成 PDF 后同样分页看；没装就明确说
    if (OFFICE_EXTS.has(ext)) {
      const r = await officeToPdf(abs, { cacheDir: path.join(getDataRoot(), 'preview-cache') });
      if (!r.ok) {
        const why = r.reason === 'no-libreoffice'
          ? t('预览 PPT / Word 需要本机安装 LibreOffice（免费）：装好后点「刷新」即可分页预览；也可以先点「外部打开」')
          : r.reason === 'timeout' ? t('转换超时（3 分钟），请点「外部打开」查看')
            : t('转换失败：{detail}', { detail: r.reason });
        return { ...base, kind: 'missing', error: why };
      }
      return { ...base, kind: 'pdf', converted: true, pdfPath: allowPreviewFile(r.pdfPath) };
    }
    if (st.size > 15 * 1024 * 1024) throw new Error(t('文件过大（上限 15MB）'));
    const mime = imageMime[ext];
    if (mime) return { kind: 'image', path: abs, name: path.basename(abs), size: st.size, dataUrl: `data:${mime};base64,${(await readFile(abs)).toString('base64')}` };
    if (ext === '.html' || ext === '.htm') return { kind: 'html', path: abs, name: path.basename(abs), size: st.size, content: await readFile(abs, 'utf8') };
    if (['.txt', '.md', '.json', '.js', '.mjs', '.css', '.csv', '.log', '.xml', '.yml', '.yaml'].includes(ext)) return { kind: 'text', path: abs, name: path.basename(abs), size: st.size, content: await readFile(abs, 'utf8') };
    throw new Error(t('不支持预览的类型：{ext}', { ext }));
  });
  // 分页查看器取 PDF 字节：只给 artifact:read 刚放行过的文件（转换缓存在 %APPDATA%\FinalCheck 下，
  // 普通产物闸会拒绝它，所以用一次性放行表，而不是放宽产物闸）
  ipcMain.handle('finalcheck:artifact:bytes', async (_e, p) => {
    const abs = path.resolve(String(p || ''));
    if (!isPreviewAllowed(abs)) throw new Error(t('该文件未经预览放行'));
    return new Uint8Array(await readFile(abs));
  });
  ipcMain.handle('finalcheck:artifact:open', async (_e, p) => {
    const gate = assertArtifactPath(p);
    if (!gate.ok) return gate.reason;
    return shell.openPath(gate.path);
  });
  async function resolveHtmlPreviewUrl(p) {
    const gate = assertArtifactPath(p);
    if (!gate.ok) return { ok: false, error: gate.reason };
    const ext = path.extname(gate.path).toLowerCase();
    if (ext !== '.html' && ext !== '.htm') {
      return { ok: false, error: t('只支持在默认浏览器打开 HTML 文件') };
    }
    try {
      const st = await stat(gate.path);
      if (!st.isFile()) return { ok: false, error: t('不是文件') };
      const url = await htmlPreview.urlFor(gate.path);
      return { ok: true, url, path: gate.path, name: path.basename(gate.path) };
    } catch (e) {
      return { ok: false, error: e?.message || String(e) };
    }
  }
  // HTML 产物默认在右栏内置浏览器中打开：只生成本地 127.0.0.1 环回预览 URL（不调用 shell.openExternal），
  // 保留同目录与子目录相对 CSS/JS/图片、ES Module 与 fetch() 正常加载。
  ipcMain.handle('finalcheck:artifact:html-url', async (_e, p) => resolveHtmlPreviewUrl(p));
  // 次要操作：用户主动点击「在系统浏览器打开」时，通过同一本地 127.0.0.1 预览 URL 拉起系统默认浏览器。
  ipcMain.handle('finalcheck:artifact:open-browser', async (_e, p) => {
    const r = await resolveHtmlPreviewUrl(p);
    if (!r.ok) return r;
    try {
      await shell.openExternal(r.url);
      return { ok: true, url: r.url };
    } catch (e) {
      return { ok: false, error: e?.message || String(e) };
    }
  });
  // 在资源管理器里定位文件（不是用默认程序打开）：产物是 docx/pptx 时用户常要看同目录素材
  ipcMain.handle('finalcheck:artifact:reveal', async (_e, p) => {
    const gate = assertArtifactPath(p);
    if (!gate.ok) return { ok: false, error: gate.reason };
    try {
      shell.showItemInFolder(gate.path);
      return { ok: true, path: gate.path };
    } catch (e) {
      return { ok: false, error: e?.message || String(e) };
    }
  });
  ipcMain.handle('finalcheck:clipboard:write', (_e, text) => { clipboard.writeText(String(text || '')); return true; });
  // 0.37.5：右栏图片右键「复制图片」。渲染层把当前预览的图先画进 canvas、统一转 PNG 再传过来
  // （nativeImage 只认 png/jpeg，gif/webp/bmp/svg 直接按路径读会得到空图），所以这里只收 data URL。
  ipcMain.handle('finalcheck:clipboard:write-image', (_e, dataUrl) => {
    const s = String(dataUrl || '');
    if (!s.startsWith('data:image/')) return { ok: false, error: t('不支持的图片数据') };
    if (s.length > 50 * 1024 * 1024) return { ok: false, error: t('图片过大，无法复制（上限 50MB）') };
    let img = null;
    try { img = nativeImage.createFromDataURL(s); } catch { /* 坏 data URL：下面统一报解码失败 */ }
    if (!img || img.isEmpty()) return { ok: false, error: t('图片解码失败') };
    const size = img.getSize();
    if (!size.width || !size.height) return { ok: false, error: t('图片解码失败') };
    try { clipboard.writeImage(img); } catch (e) { return { ok: false, error: t('复制失败：{error}', { error: e?.message || String(e) }) }; }
    return { ok: true, width: size.width, height: size.height };
  });
  // 手动 /compact 移到 ipc-compact.mjs（0.27：桌面端与测试台共用，走统一的压缩核心）
  return { close: () => htmlPreview.close() };
}
