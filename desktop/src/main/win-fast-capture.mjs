// Windows 持久化高速抓帧宿主（GDI StretchBlt + 进程内全等快判 + 轻量 BGRA 缩略图 + JPEG 编码）。
// 动机：Electron desktopCapturer.getSources() 在 Windows 上每次冷启/销毁 WGC 需 ~1000ms；
// 持久化 GDI StretchBlt 仅 ~45-55ms（20x 提速），且与 desktop-input-win.mjs 进程隔离，不阻塞键鼠输入。
// 通信协议（二进制无 base64 膨胀）：
//   stdin:  "grab <sx> <sy> <sw> <sh> <dw> <dh> <tw> <th_> <quality>\n" 或 "quit\n"
//   stdout: 24 字节小端头 + thumbBgra(thumbLen) + jpeg(jpegLen)
//     [0..3]   magic     = 0x46434652 ("FRCF")
//     [4..7]   status    = 1(ok) | 0(error)
//     [8..11]  unchanged = 1(与上一帧像素完全一致，跳过 JPEG) | 0(变化)
//     [12..15] thumbLen  = 缩略 BGRA 字节数（tw*th*4，unchanged=1 时为 0）
//     [16..19] jpegLen   = JPEG 字节数（unchanged=1 时为 0）
//     [20..23] grabMs    = 宿主内部采集耗时（ms 整数）
import { spawn } from 'node:child_process';
import { Buffer } from 'node:buffer';

const MAGIC = 0x46434652;
const HEADER_BYTES = 24;
const DEFAULT_THUMB_W = 320;
const DEFAULT_THUMB_H = 180;

const HELPER_CS = `
using System;
using System.Diagnostics;
using System.Drawing;
using System.Drawing.Imaging;
using System.IO;
using System.Runtime.InteropServices;

public static class FcFastCap {
  [DllImport("user32.dll")] static extern bool SetProcessDPIAware();
  [DllImport("user32.dll")] static extern IntPtr SetProcessDpiAwarenessContext(IntPtr value);
  [DllImport("user32.dll")] static extern IntPtr GetDC(IntPtr hwnd);
  [DllImport("user32.dll")] static extern int ReleaseDC(IntPtr hwnd, IntPtr hdc);
  [DllImport("gdi32.dll")] static extern int SetStretchBltMode(IntPtr hdc, int mode);
  [DllImport("gdi32.dll")] static extern bool SetBrushOrgEx(IntPtr hdc, int x, int y, IntPtr pt);
  [DllImport("gdi32.dll")] static extern bool StretchBlt(
    IntPtr hdcDest, int xDest, int yDest, int wDest, int hDest,
    IntPtr hdcSrc, int xSrc, int ySrc, int wSrc, int hSrc, int rop);

  const int HALFTONE = 4;
  const int SRCCOPY = 0x00CC0020;
  const uint MAGIC = 0x46434652;

  static Bitmap _dst;
  static Graphics _gd;
  static int _dw, _dh;

  static Bitmap _thumb;
  static Graphics _gt;
  static int _tw, _th;

  static Bitmap _gridBmp;
  static Graphics _gg;
  static int _gw, _gh;

  static byte[] _prevThumb;
  static byte[] _currThumb;
  static byte[] _prevFull;
  static byte[] _currFull;
  static ImageCodecInfo _jpegCodec;

  static void InitDpi() {
    try { SetProcessDpiAwarenessContext(new IntPtr(-4)); }
    catch { try { SetProcessDPIAware(); } catch { } }
    _jpegCodec = Array.Find(ImageCodecInfo.GetImageEncoders(), c => c.MimeType == "image/jpeg");
  }

  static void EnsureBuffers(int dw, int dh, int tw, int th) {
    if (_dst == null || _dw != dw || _dh != dh) {
      if (_gd != null) _gd.Dispose();
      if (_dst != null) _dst.Dispose();
      _dst = new Bitmap(dw, dh, PixelFormat.Format32bppArgb);
      _gd = Graphics.FromImage(_dst);
      _dw = dw; _dh = dh;
      _prevFull = null;
      _currFull = new byte[dw * dh * 4];
    }
    if (_thumb == null || _tw != tw || _th != th) {
      if (_gt != null) _gt.Dispose();
      if (_thumb != null) _thumb.Dispose();
      _thumb = new Bitmap(tw, th, PixelFormat.Format32bppArgb);
      _gt = Graphics.FromImage(_thumb);
      _tw = tw; _th = th;
      _prevThumb = null;
      _currThumb = new byte[tw * th * 4];
    }
  }

  static void DrawCoordGrid(Graphics g, int w, int h, int step) {
    int minor = step / 2;
    using (var majorPen = new Pen(Color.FromArgb(130, 0, 185, 255), 1f))
    using (var minorPen = new Pen(Color.FromArgb(55, 255, 195, 0), 1f))
    using (var bgBrush = new SolidBrush(Color.FromArgb(175, 16, 20, 28)))
    using (var fgBrush = new SolidBrush(Color.FromArgb(245, 255, 238, 120)))
    using (var font = new Font("Consolas", 9f, FontStyle.Bold, GraphicsUnit.Pixel)) {
      if (minor >= 20) {
        for (int x = minor; x < w; x += step) {
          g.DrawLine(minorPen, x, 0, x, h);
        }
        for (int y = minor; y < h; y += step) {
          g.DrawLine(minorPen, 0, y, w, y);
        }
      }
      for (int x = 0; x < w; x += step) {
        g.DrawLine(majorPen, x, 0, x, h);
        string lbl = x.ToString();
        var sz = g.MeasureString(lbl, font);
        int lx = Math.Min(w - (int)sz.Width - 2, x + 2);
        g.FillRectangle(bgBrush, lx, 1, sz.Width, sz.Height);
        g.DrawString(lbl, font, fgBrush, lx, 1);
      }
      for (int y = step; y < h; y += step) {
        g.DrawLine(majorPen, 0, y, w, y);
        string lbl = y.ToString();
        var sz = g.MeasureString(lbl, font);
        int ly = Math.Min(h - (int)sz.Height - 2, y + 2);
        g.FillRectangle(bgBrush, 1, ly, sz.Width, sz.Height);
        g.DrawString(lbl, font, fgBrush, 1, ly);
      }
      int labelStep = step * 2;
      for (int x = labelStep; x < w - 40; x += labelStep) {
        for (int y = labelStep; y < h - 20; y += labelStep) {
          string tag = x.ToString() + "," + y.ToString();
          var sz = g.MeasureString(tag, font);
          g.FillRectangle(bgBrush, x + 2, y + 2, sz.Width, sz.Height);
          g.DrawString(tag, font, fgBrush, x + 2, y + 2);
        }
      }
    }
  }

  static bool BytesEqual(byte[] a, byte[] b) {
    if (a == null || b == null || a.Length != b.Length) return false;
    int len = a.Length;
    int i = 0;
    for (; i + 8 <= len; i += 8) {
      if (BitConverter.ToInt64(a, i) != BitConverter.ToInt64(b, i)) return false;
    }
    for (; i < len; i++) {
      if (a[i] != b[i]) return false;
    }
    return true;
  }

  static void WritePacket(Stream stdout, uint status, uint unchanged, byte[] thumb, byte[] jpeg, uint grabMs) {
    byte[] hdr = new byte[24];
    Buffer.BlockCopy(BitConverter.GetBytes(MAGIC), 0, hdr, 0, 4);
    Buffer.BlockCopy(BitConverter.GetBytes(status), 0, hdr, 4, 4);
    Buffer.BlockCopy(BitConverter.GetBytes(unchanged), 0, hdr, 8, 4);
    Buffer.BlockCopy(BitConverter.GetBytes((uint)(thumb != null ? thumb.Length : 0)), 0, hdr, 12, 4);
    Buffer.BlockCopy(BitConverter.GetBytes((uint)(jpeg != null ? jpeg.Length : 0)), 0, hdr, 16, 4);
    Buffer.BlockCopy(BitConverter.GetBytes(grabMs), 0, hdr, 20, 4);
    stdout.Write(hdr, 0, 24);
    if (thumb != null && thumb.Length > 0) stdout.Write(thumb, 0, thumb.Length);
    if (jpeg != null && jpeg.Length > 0) stdout.Write(jpeg, 0, jpeg.Length);
    stdout.Flush();
  }

  public static void Run() {
    InitDpi();
    Stream stdout = Console.OpenStandardOutput();
    // 启动就绪握手包：status=2
    WritePacket(stdout, 2, 0, null, null, 0);
    string line;
    while ((line = Console.ReadLine()) != null) {
      line = line.Trim();
      if (line.Length == 0) continue;
      if (line == "quit") break;
      if (!line.StartsWith("grab ")) {
        WritePacket(stdout, 0, 0, null, null, 0);
        continue;
      }
      var sw = Stopwatch.StartNew();
      try {
        var p = line.Split(' ');
        int sx = int.Parse(p[1]);
        int sy = int.Parse(p[2]);
        int sw_ = int.Parse(p[3]);
        int sh_ = int.Parse(p[4]);
        int dw = int.Parse(p[5]);
        int dh = int.Parse(p[6]);
        int tw = int.Parse(p[7]);
        int th = int.Parse(p[8]);
        long q = long.Parse(p[9]);
        bool forceEncode = p.Length > 10 && p[10] == "1";
        int gridStep = p.Length > 11 ? int.Parse(p[11]) : 0;

        EnsureBuffers(dw, dh, tw, th);
        IntPtr sdc = GetDC(IntPtr.Zero);
        if (sdc == IntPtr.Zero) {
          WritePacket(stdout, 0, 0, null, null, (uint)sw.ElapsedMilliseconds);
          continue;
        }
        bool ok = false;
        try {
          IntPtr ddc = _gd.GetHdc();
          try {
            SetStretchBltMode(ddc, HALFTONE);
            SetBrushOrgEx(ddc, 0, 0, IntPtr.Zero);
            ok = StretchBlt(ddc, 0, 0, dw, dh, sdc, sx, sy, sw_, sh_, SRCCOPY);
          } finally {
            _gd.ReleaseHdc(ddc);
          }
          if (ok) {
            _gt.InterpolationMode = System.Drawing.Drawing2D.InterpolationMode.Bilinear;
            _gt.DrawImage(_dst, 0, 0, tw, th);
          }
        } finally {
          ReleaseDC(IntPtr.Zero, sdc);
        }
        if (!ok) {
          WritePacket(stdout, 0, 0, null, null, (uint)sw.ElapsedMilliseconds);
          continue;
        }

        // 读全图 BGRA 做整帧像素快判（~0.2ms）
        var bdFull = _dst.LockBits(new Rectangle(0, 0, dw, dh), ImageLockMode.ReadOnly, PixelFormat.Format32bppArgb);
        try { Marshal.Copy(bdFull.Scan0, _currFull, 0, _currFull.Length); }
        finally { _dst.UnlockBits(bdFull); }

        if (!forceEncode && _prevFull != null && BytesEqual(_currFull, _prevFull)) {
          WritePacket(stdout, 1, 1, null, null, (uint)sw.ElapsedMilliseconds);
          continue;
        }

        // 交换前后缓冲（零分配）
        if (_prevFull == null) _prevFull = new byte[_currFull.Length];
        var tmpFull = _prevFull; _prevFull = _currFull; _currFull = tmpFull;

        var bdThumb = _thumb.LockBits(new Rectangle(0, 0, tw, th), ImageLockMode.ReadOnly, PixelFormat.Format32bppArgb);
        try { Marshal.Copy(bdThumb.Scan0, _currThumb, 0, _currThumb.Length); }
        finally { _thumb.UnlockBits(bdThumb); }
        if (_prevThumb == null) _prevThumb = new byte[_currThumb.Length];
        Buffer.BlockCopy(_currThumb, 0, _prevThumb, 0, _currThumb.Length);

        Bitmap encodeTarget = _dst;
        if (gridStep >= 40) {
          if (_gridBmp == null || _gw != dw || _gh != dh) {
            if (_gg != null) _gg.Dispose();
            if (_gridBmp != null) _gridBmp.Dispose();
            _gridBmp = new Bitmap(dw, dh, PixelFormat.Format32bppArgb);
            _gg = Graphics.FromImage(_gridBmp);
            _gw = dw; _gh = dh;
          }
          _gg.DrawImageUnscaled(_dst, 0, 0);
          DrawCoordGrid(_gg, dw, dh, gridStep);
          encodeTarget = _gridBmp;
        }

        byte[] jpegBytes;
        using (var ms = new MemoryStream(256 * 1024))
        using (var ep = new EncoderParameters(1)) {
          ep.Param[0] = new EncoderParameter(Encoder.Quality, q);
          encodeTarget.Save(ms, _jpegCodec, ep);
          jpegBytes = ms.ToArray();
        }
        WritePacket(stdout, 1, 0, _prevThumb, jpegBytes, (uint)sw.ElapsedMilliseconds);
      } catch {
        WritePacket(stdout, 0, 0, null, null, (uint)sw.ElapsedMilliseconds);
      }
    }
  }
}
`;

const PS_SCRIPT = `
Add-Type -AssemblyName System.Drawing
$code = @'
${HELPER_CS}
'@
Add-Type -TypeDefinition $code -ReferencedAssemblies System.Drawing
[FcFastCap]::Run()
`;

export function createWinFastCapture({
  thumbWidth = DEFAULT_THUMB_W,
  thumbHeight = DEFAULT_THUMB_H,
  quality = 92,
  startupTimeoutMs = 15000,
  grabTimeoutMs = 3000
} = {}) {
  let proc = null;
  let readyPromise = null;
  let buf = Buffer.alloc(0);
  let pending = null;
  let lastThumb = null; // Buffer
  let lastJpeg = null; // Buffer
  let lastDims = null; // { dw, dh, tw, th }
  let closed = false;
  let grabQueue = Promise.resolve();

  function failPending(err) {
    if (!pending) return;
    const cur = pending;
    pending = null;
    if (cur.timer) clearTimeout(cur.timer);
    cur.reject(err);
  }

  function consumeBuffer() {
    while (buf.length >= HEADER_BYTES) {
      const magic = buf.readUInt32LE(0);
      if (magic !== MAGIC) {
        // 跳过编译阶段可能偶发输出的非包字节，寻找下一个 MAGIC
        const idx = buf.indexOf(Buffer.from([0x52, 0x46, 0x43, 0x46]), 1);
        if (idx === -1) {
          buf = buf.subarray(Math.max(0, buf.length - 3));
          return;
        }
        buf = buf.subarray(idx);
        if (buf.length < HEADER_BYTES) return;
      }
      const status = buf.readUInt32LE(4);
      const unchanged = buf.readUInt32LE(8) === 1;
      const thumbLen = buf.readUInt32LE(12);
      const jpegLen = buf.readUInt32LE(16);
      const grabMs = buf.readUInt32LE(20);
      const totalLen = HEADER_BYTES + thumbLen + jpegLen;
      if (buf.length < totalLen) return;

      const thumb = thumbLen > 0 ? Buffer.from(buf.subarray(HEADER_BYTES, HEADER_BYTES + thumbLen)) : null;
      const jpeg = jpegLen > 0 ? Buffer.from(buf.subarray(HEADER_BYTES + thumbLen, totalLen)) : null;
      buf = buf.subarray(totalLen);

      if (pending) {
        const cur = pending;
        pending = null;
        if (cur.timer) clearTimeout(cur.timer);
        cur.resolve({ status, unchanged, thumb, jpeg, grabMs });
      }
    }
  }

  function waitNextPacket(timeoutMs, label) {
    return new Promise((resolve, reject) => {
      if (pending) {
        reject(new Error(`win-fast-capture: concurrent request (${label})`));
        return;
      }
      const timer = setTimeout(() => {
        if (pending && pending.resolve === resolve) {
          pending = null;
          reject(new Error(`win-fast-capture: timeout (${label})`));
        }
      }, timeoutMs);
      if (typeof timer.unref === 'function') timer.unref();
      pending = { resolve, reject, timer };
      consumeBuffer();
    });
  }

  async function ensureReady() {
    if (process.platform !== 'win32') return false;
    if (readyPromise) return readyPromise;
    closed = false;
    readyPromise = (async () => {
      const encoded = Buffer.from(PS_SCRIPT, 'utf16le').toString('base64');
      const child = spawn('powershell.exe', [
        '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass',
        '-EncodedCommand', encoded
      ], { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
      proc = child;
      buf = Buffer.alloc(0);

      child.stdout.on('data', (chunk) => {
        buf = buf.length === 0 ? chunk : Buffer.concat([buf, chunk]);
        consumeBuffer();
      });
      child.on('exit', () => {
        if (proc === child) {
          proc = null;
          readyPromise = null;
          lastThumb = null;
          lastJpeg = null;
          lastDims = null;
        }
        failPending(new Error('win-fast-capture: helper exited'));
      });
      child.on('error', (err) => {
        if (proc === child) {
          proc = null;
          readyPromise = null;
        }
        failPending(err);
      });

      const hello = await waitNextPacket(startupTimeoutMs, 'startup');
      if (hello.status !== 2) {
        throw new Error(`win-fast-capture: bad handshake status=${hello.status}`);
      }
      return true;
    })().catch((err) => {
      shutdown();
      throw err;
    });
    return readyPromise;
  }

  async function grabOnce({ bounds, width, height, forceEncode = false, gridStep = 0 }) {
    if (closed || process.platform !== 'win32') return null;
    await ensureReady();
    if (!proc || !proc.stdin?.writable) return null;

    const sx = Math.round(bounds?.x ?? 0);
    const sy = Math.round(bounds?.y ?? 0);
    const sw = Math.max(1, Math.round(bounds?.width ?? width));
    const sh = Math.max(1, Math.round(bounds?.height ?? height));
    const dw = Math.max(1, Math.round(width));
    const dh = Math.max(1, Math.round(height));
    const tw = Math.min(dw, thumbWidth);
    const th = Math.min(dh, Math.max(1, Math.round((tw * dh) / dw)));
    const gs = Number.isFinite(Number(gridStep)) && Number(gridStep) >= 40 ? Math.min(400, Math.round(Number(gridStep))) : 0;
    const sameDims = lastDims && lastDims.dw === dw && lastDims.dh === dh && lastDims.tw === tw && lastDims.th === th;
    const mustEncode = forceEncode || gs > 0 || !sameDims || !lastJpeg || !lastThumb;

    const pktPromise = waitNextPacket(grabTimeoutMs, 'grab');
    proc.stdin.write(`grab ${sx} ${sy} ${sw} ${sh} ${dw} ${dh} ${tw} ${th} ${quality} ${mustEncode ? 1 : 0} ${gs}\n`);
    const pkt = await pktPromise;
    if (pkt.status !== 1) return null;

    if (pkt.unchanged && gs === 0 && sameDims && lastThumb && lastJpeg) {
      return {
        unchanged: true,
        bgra: lastThumb,
        gateWidth: tw,
        gateHeight: th,
        width: dw,
        height: dh,
        jpegBuf: lastJpeg,
        grabMs: pkt.grabMs,
        tMs: Date.now()
      };
    }

    if (!pkt.thumb || !pkt.jpeg) return null;
    lastThumb = pkt.thumb;
    if (gs === 0) {
      lastJpeg = pkt.jpeg;
      lastDims = { dw, dh, tw, th };
    }
    return {
      unchanged: false,
      bgra: pkt.thumb,
      gateWidth: tw,
      gateHeight: th,
      width: dw,
      height: dh,
      jpegBuf: pkt.jpeg,
      gridStep: gs,
      grabMs: pkt.grabMs,
      tMs: Date.now()
    };
  }

  function grab(options) {
    const next = grabQueue.then(() => grabOnce(options));
    grabQueue = next.catch(() => {});
    return next;
  }

  function shutdown() {
    closed = true;
    const cur = proc;
    proc = null;
    readyPromise = null;
    lastThumb = null;
    lastJpeg = null;
    lastDims = null;
    buf = Buffer.alloc(0);
    failPending(new Error('win-fast-capture: shutdown'));
    if (cur) {
      try { cur.stdin?.write('quit\n'); } catch { /* ignore */ }
      try { cur.kill(); } catch { /* ignore */ }
    }
  }

  return {
    ensureReady,
    grab,
    shutdown,
    isReady: () => Boolean(proc && proc.stdin?.writable)
  };
}
