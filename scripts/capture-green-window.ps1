# 按进程号找到 FinalCheck 的窗口，截它的真实画面（含原生 WebContentsView 这一层，CDP 截不到），
# 并数出「纯绿色」像素数——用来判断内嵌浏览器画面此刻是否真的显示着。
# 用法：powershell -NoProfile -ExecutionPolicy Bypass -File capture-green-window.ps1 -TargetPid <pid> [-OutPath <png>]
param([int]$TargetPid, [string]$OutPath = '')
Add-Type -AssemblyName System.Drawing
Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;
using System.Text;
public class FcWin {
  public delegate bool EnumProc(IntPtr hWnd, IntPtr lParam);
  [DllImport("user32.dll")] public static extern bool EnumWindows(EnumProc cb, IntPtr lParam);
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint pid);
  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr hWnd);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetWindowText(IntPtr hWnd, StringBuilder sb, int max);
  [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr hWnd, out RECT r);
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr hWnd, int cmd);
  [StructLayout(LayoutKind.Sequential)] public struct RECT { public int Left, Top, Right, Bottom; }
  public static IntPtr Find(uint pid) {
    IntPtr found = IntPtr.Zero;
    EnumWindows((h, l) => {
      uint p;
      GetWindowThreadProcessId(h, out p);
      if (p == pid && IsWindowVisible(h)) {
        var sb = new StringBuilder(256);
        GetWindowText(h, sb, 256);
        if (sb.Length > 0) { found = h; return false; }
      }
      return true;
    }, IntPtr.Zero);
    return found;
  }
}
"@
$h = [FcWin]::Find([uint32]$TargetPid)
if ($h -eq [IntPtr]::Zero) { Write-Output 'NOWINDOW'; exit 1 }
[FcWin]::SetForegroundWindow($h) | Out-Null
Start-Sleep -Milliseconds 400
if ([FcWin]::GetForegroundWindow() -ne $h) {
  # 被别的窗口占着前台：最小化再恢复，通常能把目标窗口抢回前景（否则截到的是别人）
  [FcWin]::ShowWindow($h, 6) | Out-Null   # SW_MINIMIZE
  Start-Sleep -Milliseconds 250
  [FcWin]::ShowWindow($h, 9) | Out-Null   # SW_RESTORE
  [FcWin]::SetForegroundWindow($h) | Out-Null
  Start-Sleep -Milliseconds 450
}
if ([FcWin]::GetForegroundWindow() -ne $h) { Write-Output 'FG=0'; exit 2 }
$r = New-Object 'FcWin+RECT'
[FcWin]::GetWindowRect($h, [ref]$r) | Out-Null
$w = $r.Right - $r.Left
$h2 = $r.Bottom - $r.Top
if ($w -lt 100 -or $h2 -lt 100) { Write-Output 'BADRECT'; exit 1 }
$bmp = New-Object System.Drawing.Bitmap $w, $h2
$g = [System.Drawing.Graphics]::FromImage($bmp)
$g.CopyFromScreen($r.Left, $r.Top, 0, 0, $bmp.Size)
$g.Dispose()
if ($OutPath) { $bmp.Save($OutPath, [System.Drawing.Imaging.ImageFormat]::Png) }
$count = 0
$stride = 8
for ($x = 0; $x -lt $w; $x += $stride) {
  for ($y = 0; $y -lt $h2; $y += $stride) {
    $c = $bmp.GetPixel($x, $y)
    if ($c.G -ge 220 -and $c.R -le 60 -and $c.B -le 60) { $count++ }
  }
}
$bmp.Dispose()
Write-Output ('FG=1 GREEN=' + $count + ' W=' + $w + ' H=' + $h2)
