/**
 * Universal Native Desktop Game Remote Streaming Host (KiriKiri / WOLF RPG / Ren'Py / Artemis).
 *
 * Streams live Windows desktop game windows to phones and remote browsers over LAN Wi-Fi or
 * Cloudflare HTTPS Tunnel with zero external npm/native dependencies (bundles cleanly into
 * `release-build/app/server.cjs`).
 *
 * Architecture:
 * - Launches the target game via `launchGameWithLocaleEmulator` (auto-handling Japanese locale).
 * - Spawns a single persistent PowerShell + inline C# Win32 worker (`PrintWindow(..., 2)` with
 *   `CopyFromScreen` fallback + `SendInput` for mouse/touch/wheel/keyboard forwarding).
 * - Binary `FTFR` length-prefixed JPEG frames flow from worker stdout into an in-memory latest-frame
 *   buffer with sequence numbers and long-poll waiters (Cloudflare HTTP/2 & iOS Safari safe).
 * - Cleanly reports unsupported host OS on Linux/macOS while supporting an injectable mock worker
 *   factory for deterministic cross-platform unit tests.
 */

import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { findPrimaryGameExe, launchGameWithLocaleEmulator } from './localeFixer';

let psWorkerSeq = 0;

export const FRAME_MAGIC = Buffer.from('FTFR', 'ascii');
const FRAME_HEADER_BYTES = 16; // 4 magic + 4 width + 4 height + 4 payloadLen
const MAX_FRAME_BYTES = 8 * 1024 * 1024;
const IDLE_STOP_MS = 15 * 60 * 1000;

export type RemoteStreamPhase =
  | 'idle'
  | 'launching'
  | 'waiting_window'
  | 'streaming'
  | 'unsupported_os'
  | 'error';

export interface RemoteStreamQuality {
  fps: number;
  quality: number;
  maxWidth: number;
}

export interface RemoteFramePacket {
  seq: number;
  width: number;
  height: number;
  jpeg: Buffer;
  capturedAt: number;
}

export interface RemoteStreamStatus {
  game_id: string;
  engine: string;
  running: boolean;
  phase: RemoteStreamPhase;
  host_platform: string;
  platform_supported: boolean;
  exe_name: string;
  launch_method: string;
  width: number;
  height: number;
  seq: number;
  fps: number;
  quality: number;
  max_width: number;
  has_frame: boolean;
  started_at: number;
  last_frame_at: number;
  error: string;
}

export interface RemoteInputEvent {
  type:
    | 'mouse_move'
    | 'mouse_down'
    | 'mouse_up'
    | 'click'
    | 'dblclick'
    | 'wheel'
    | 'key_down'
    | 'key_up'
    | 'key_tap'
    | 'focus'
    | 'close_game';
  x?: number;
  y?: number;
  button?: 'left' | 'right' | 'middle';
  deltaY?: number;
  key?: string;
  code?: string;
  vk?: number;
}

export interface RemoteWorkerHandle {
  sendCommand(cmd: Record<string, unknown>): void;
  kill(): void;
}

export type RemoteWorkerFactory = (opts: {
  gameId: string;
  gameDir: string;
  exePath: string;
  gameTitle?: string;
  quality: RemoteStreamQuality;
  onFrame: (width: number, height: number, jpeg: Buffer) => void;
  onStatus: (phase: RemoteStreamPhase, message?: string) => void;
  onExit: (code: number | null, errMsg?: string) => void;
}) => RemoteWorkerHandle;

export function isDesktopRemoteStreamEngine(engine: string): boolean {
  const norm = String(engine || '').trim();
  return norm === 'KiriKiri' || norm === 'WolfRPG' || norm === 'RenPy' || norm === 'Artemis';
}

export function isWebIframePlayableEngine(engine: string): boolean {
  const norm = String(engine || '').trim();
  return norm === 'MV' || norm === 'MZ' || norm === 'TyranoScript' || norm === 'Unity-WebGL' || norm === 'Unity';
}

export function isRemotePlayableEngine(engine: string): boolean {
  return isWebIframePlayableEngine(engine) || isDesktopRemoteStreamEngine(engine);
}

/**
 * Pure binary stream parser for `FTFR` length-prefixed JPEG frames emitted by the host capture worker.
 * Handles arbitrary TCP/pipe chunk splits and gracefully skips any non-magic log bytes before `FTFR`.
 */
export function parseRemoteFrameChunks(incoming: Buffer): {
  frames: Array<{ width: number; height: number; jpeg: Buffer }>;
  remainder: Buffer;
} {
  const frames: Array<{ width: number; height: number; jpeg: Buffer }> = [];
  let offset = 0;

  while (offset < incoming.length) {
    const magicIdx = incoming.indexOf(FRAME_MAGIC, offset);
    if (magicIdx === -1) {
      // Keep up to last 3 bytes in case `FTFR` magic is split across pipe chunks
      const keepFrom = Math.max(offset, incoming.length - 3);
      return { frames, remainder: Buffer.from(incoming.subarray(keepFrom)) };
    }
    offset = magicIdx;
    if (offset + FRAME_HEADER_BYTES > incoming.length) {
      return { frames, remainder: Buffer.from(incoming.subarray(offset)) };
    }
    const width = incoming.readUInt32LE(offset + 4);
    const height = incoming.readUInt32LE(offset + 8);
    const payloadLen = incoming.readUInt32LE(offset + 12);
    if (payloadLen === 0 || payloadLen > MAX_FRAME_BYTES || width > 8192 || height > 8192) {
      // Corrupt header or stray ASCII `FTFR` occurrence: advance past magic and resync
      offset += 4;
      continue;
    }
    const frameEnd = offset + FRAME_HEADER_BYTES + payloadLen;
    if (frameEnd > incoming.length) {
      return { frames, remainder: Buffer.from(incoming.subarray(offset)) };
    }
    const jpeg = Buffer.from(incoming.subarray(offset + FRAME_HEADER_BYTES, frameEnd));
    frames.push({ width, height, jpeg });
    offset = frameEnd;
  }

  return { frames, remainder: Buffer.alloc(0) };
}

/**
 * Maps browser KeyboardEvent `key` / `code` values to Windows Virtual-Key (VK) codes for `SendInput`.
 */
export function mapDomKeyToWinVk(key?: string, code?: string): number {
  const c = String(code || '').trim();
  const k = String(key || '').trim();

  const codeMap: Record<string, number> = {
    Enter: 0x0d,
    NumpadEnter: 0x0d,
    Escape: 0x1b,
    Space: 0x20,
    Tab: 0x09,
    Backspace: 0x08,
    Delete: 0x2e,
    Insert: 0x2d,
    Home: 0x24,
    End: 0x23,
    PageUp: 0x21,
    PageDown: 0x22,
    ArrowLeft: 0x25,
    ArrowUp: 0x26,
    ArrowRight: 0x27,
    ArrowDown: 0x28,
    ShiftLeft: 0x10,
    ShiftRight: 0x10,
    ControlLeft: 0x11,
    ControlRight: 0x11,
    AltLeft: 0x12,
    AltRight: 0x12,
  };
  if (c && codeMap[c] !== undefined) return codeMap[c];

  if (/^Key([A-Z])$/.test(c)) {
    return c.charCodeAt(3);
  }
  if (/^Digit([0-9])$/.test(c)) {
    return c.charCodeAt(5);
  }
  const fCode = /^F(\d{1,2})$/.exec(c);
  if (fCode) {
    const n = Number(fCode[1]);
    if (n >= 1 && n <= 12) return 0x6f + n;
  }

  const keyMap: Record<string, number> = {
    Enter: 0x0d,
    Escape: 0x1b,
    Esc: 0x1b,
    ' ': 0x20,
    Space: 0x20,
    Spacebar: 0x20,
    Tab: 0x09,
    Backspace: 0x08,
    Delete: 0x2e,
    Insert: 0x2d,
    Home: 0x24,
    End: 0x23,
    PageUp: 0x21,
    PageDown: 0x22,
    ArrowLeft: 0x25,
    ArrowUp: 0x26,
    ArrowRight: 0x27,
    ArrowDown: 0x28,
    Shift: 0x10,
    Control: 0x11,
    Ctrl: 0x11,
    Alt: 0x12,
  };
  if (k && keyMap[k] !== undefined) return keyMap[k];

  if (/^[A-Za-z]$/.test(k)) {
    return k.toUpperCase().charCodeAt(0);
  }
  if (/^[0-9]$/.test(k)) {
    return k.charCodeAt(0);
  }
  const fKey = /^F(\d{1,2})$/i.exec(k);
  if (fKey) {
    const n = Number(fKey[1]);
    if (n >= 1 && n <= 12) return 0x6f + n;
  }
  return 0;
}

export function clampStreamQuality(raw?: Partial<RemoteStreamQuality>): RemoteStreamQuality {
  const fps = Math.min(30, Math.max(4, Math.round(Number(raw?.fps || 15))));
  const quality = Math.min(92, Math.max(30, Math.round(Number(raw?.quality || 68))));
  const maxWidth = Math.min(1600, Math.max(480, Math.round(Number(raw?.maxWidth || 960))));
  return { fps, quality, maxWidth };
}

function buildWindowsCapturePowerShellScript(
  targetDir: string,
  realTargetDir: string,
  exeName: string,
  titleHint: string,
  q: RemoteStreamQuality,
): string {
  const escPs = (v: string) => `'${String(v || '').replace(/'/g, "''")}'`;
  return `
$ErrorActionPreference = 'SilentlyContinue'
Add-Type -AssemblyName System.Drawing
Add-Type -AssemblyName System.Web.Extensions

$csharp = @"
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.Drawing.Drawing2D;
using System.Drawing.Imaging;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;

public static class FapRemoteHost {
  [StructLayout(LayoutKind.Sequential)]
  public struct RECT { public int Left, Top, Right, Bottom; }

  [StructLayout(LayoutKind.Sequential)]
  public struct POINT { public int X, Y; }

  [StructLayout(LayoutKind.Sequential)]
  public struct INPUT {
    public uint type;
    public InputUnion u;
  }

  [StructLayout(LayoutKind.Explicit)]
  public struct InputUnion {
    [FieldOffset(0)] public MOUSEINPUT mi;
    [FieldOffset(0)] public KEYBDINPUT ki;
  }

  [StructLayout(LayoutKind.Sequential)]
  public struct MOUSEINPUT {
    public int dx, dy;
    public uint mouseData, dwFlags, time;
    public IntPtr dwExtraInfo;
  }

  [StructLayout(LayoutKind.Sequential)]
  public struct KEYBDINPUT {
    public ushort wVk, wScan;
    public uint dwFlags, time;
    public IntPtr dwExtraInfo;
  }

  public delegate bool EnumWindowsProc(IntPtr hWnd, IntPtr lParam);

  [DllImport("user32.dll")] public static extern bool EnumWindows(EnumWindowsProc lpEnumFunc, IntPtr lParam);
  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr hWnd, int nCmdShow);
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern bool BringWindowToTop(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint pid);
  [DllImport("user32.dll")] public static extern bool AttachThreadInput(uint idAttach, uint idAttachTo, bool fAttach);
  [DllImport("user32.dll")] public static extern int GetWindowLong(IntPtr hWnd, int nIndex);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetWindowText(IntPtr hWnd, StringBuilder lpString, int nMaxCount);
  [DllImport("user32.dll")] public static extern int GetWindowTextLength(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern bool GetClientRect(IntPtr hWnd, out RECT rect);
  [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr hWnd, out RECT rect);
  [DllImport("user32.dll")] public static extern bool ClientToScreen(IntPtr hWnd, ref POINT pt);
  [DllImport("user32.dll")] public static extern bool PrintWindow(IntPtr hWnd, IntPtr hdcBlt, uint nFlags);
  [DllImport("user32.dll")] public static extern bool SetCursorPos(int X, int Y);
  [DllImport("user32.dll")] public static extern uint SendInput(uint nInputs, INPUT[] pInputs, int cbSize);
  [DllImport("user32.dll")] public static extern uint MapVirtualKey(uint uCode, uint uMapType);
  [DllImport("user32.dll")] public static extern bool PostMessage(IntPtr hWnd, uint Msg, IntPtr wParam, IntPtr lParam);
  [DllImport("user32.dll")] public static extern bool SetProcessDPIAware();

  [DllImport("kernel32.dll")] public static extern uint GetCurrentThreadId();
  [DllImport("kernel32.dll")] public static extern IntPtr OpenProcess(uint dwDesiredAccess, bool bInheritHandle, int dwProcessId);
  [DllImport("kernel32.dll")] public static extern bool CloseHandle(IntPtr hObject);
  [DllImport("kernel32.dll", CharSet = CharSet.Unicode)] public static extern bool QueryFullProcessImageName(IntPtr hProcess, int dwFlags, StringBuilder lpExeName, ref int lpdwSize);

  private static ImageCodecInfo _jpegCodec;
  private static ImageCodecInfo GetJpegCodec() {
    if (_jpegCodec != null) return _jpegCodec;
    foreach (var c in ImageCodecInfo.GetImageEncoders()) {
      if (c.MimeType == "image/jpeg") { _jpegCodec = c; return c; }
    }
    return null;
  }

  public static void InitDpi() {
    try { SetProcessDPIAware(); } catch {}
  }

  private static bool IsExcludedProcName(string pName) {
    if (string.IsNullOrEmpty(pName)) return true;
    return pName == "powershell" || pName == "pwsh" || pName == "cmd" || pName == "conhost" ||
           pName == "explorer" || pName == "faptool" || pName == "node" ||
           pName == "leproc" || pName == "lrproc" || pName == "rundll32" || pName == "dwm";
  }

  private static string GetProcessImagePath(Process p) {
    IntPtr hProc = IntPtr.Zero;
    try {
      hProc = OpenProcess(0x1000, false, p.Id); // PROCESS_QUERY_LIMITED_INFORMATION
      if (hProc != IntPtr.Zero) {
        var sb = new StringBuilder(1024);
        int cap = sb.Capacity;
        if (QueryFullProcessImageName(hProc, 0, sb, ref cap)) {
          return sb.ToString();
        }
      }
    } catch {} finally {
      if (hProc != IntPtr.Zero) { try { CloseHandle(hProc); } catch {} }
    }
    try {
      return p.MainModule != null ? (p.MainModule.FileName ?? "") : "";
    } catch {
      return "";
    }
  }

  private static string GetWinTitle(IntPtr hWnd) {
    try {
      int len = GetWindowTextLength(hWnd);
      if (len <= 0) return "";
      var sb = new StringBuilder(Math.Min(512, len + 2));
      GetWindowText(hWnd, sb, sb.Capacity);
      return sb.ToString().Trim();
    } catch {
      return "";
    }
  }

  public static IntPtr FindGameWindow(string targetDir, string realTargetDir, string exeBase, string titleHint) {
    string normDir = (targetDir ?? "").TrimEnd('\\\\', '/').ToLowerInvariant();
    string normRealDir = (realTargetDir ?? "").TrimEnd('\\\\', '/').ToLowerInvariant();
    string normExe = (exeBase ?? "").ToLowerInvariant();
    string normHint = (titleHint ?? "").Trim().ToLowerInvariant();

    var matchedPids = new HashSet<uint>();
    var excludedPids = new HashSet<uint>();
    foreach (var p in Process.GetProcesses()) {
      try {
        string pName = (p.ProcessName ?? "").ToLowerInvariant();
        if (IsExcludedProcName(pName)) {
          excludedPids.Add((uint)p.Id);
          continue;
        }
        bool nameHit = !string.IsNullOrEmpty(normExe) && pName == normExe;
        bool dirHit = false;
        string full = GetProcessImagePath(p).ToLowerInvariant();
        if (!string.IsNullOrEmpty(full)) {
          if (!string.IsNullOrEmpty(normDir) && full.StartsWith(normDir)) dirHit = true;
          else if (!string.IsNullOrEmpty(normRealDir) && full.StartsWith(normRealDir)) dirHit = true;
        }
        if (nameHit || dirHit) {
          matchedPids.Add((uint)p.Id);
        }
      } catch {}
    }

    IntPtr best = IntPtr.Zero;
    long bestScore = 0;

    if (matchedPids.Count > 0) {
      EnumWindows((hWnd, lParam) => {
        if (!IsWindowVisible(hWnd)) return true;
        int exStyle = GetWindowLong(hWnd, -20); // GWL_EXSTYLE
        if ((exStyle & 0x00000080) != 0) return true; // WS_EX_TOOLWINDOW
        uint pid;
        GetWindowThreadProcessId(hWnd, out pid);
        if (!matchedPids.Contains(pid)) return true;
        RECT rc;
        if (!GetClientRect(hWnd, out rc)) return true;
        long w = rc.Right - rc.Left;
        long h = rc.Bottom - rc.Top;
        if (w < 160 || h < 120) return true;
        long score = w * h + (GetWindowTextLength(hWnd) > 0 ? 50000 : 0);
        if (score > bestScore) {
          bestScore = score;
          best = hWnd;
        }
        return true;
      }, IntPtr.Zero);
    }

    if (best != IntPtr.Zero) return best;

    // Fallback: title hint match for wrapped/unpacked launchers when folder/process path differs
    if (normHint.Length >= 2 || normExe.Length >= 3) {
      EnumWindows((hWnd, lParam) => {
        if (!IsWindowVisible(hWnd)) return true;
        int exStyle = GetWindowLong(hWnd, -20);
        if ((exStyle & 0x00000080) != 0) return true;
        uint pid;
        GetWindowThreadProcessId(hWnd, out pid);
        if (excludedPids.Contains(pid)) return true;
        string wt = GetWinTitle(hWnd).ToLowerInvariant();
        if (string.IsNullOrEmpty(wt)) return true;
        bool titleMatch = (normHint.Length >= 2 && wt.Contains(normHint)) ||
                          (normExe.Length >= 3 && wt.Contains(normExe));
        if (!titleMatch) return true;
        RECT rc;
        if (!GetClientRect(hWnd, out rc)) return true;
        long w = rc.Right - rc.Left;
        long h = rc.Bottom - rc.Top;
        if (w < 200 || h < 150) return true;
        long score = w * h;
        if (score > bestScore) {
          bestScore = score;
          best = hWnd;
        }
        return true;
      }, IntPtr.Zero);
    }

    return best;
  }

  private static bool IsMostlyBlack(Bitmap bmp) {
    int w = bmp.Width;
    int h = bmp.Height;
    if (w <= 4 || h <= 4) return true;
    int nonBlack = 0;
    for (int gy = 1; gy <= 5; gy++) {
      int py = (h * gy) / 6;
      for (int gx = 1; gx <= 5; gx++) {
        int px = (w * gx) / 6;
        Color c = bmp.GetPixel(px, py);
        if (c.R > 3 || c.G > 3 || c.B > 3) {
          nonBlack++;
          if (nonBlack >= 2) return false;
        }
      }
    }
    return true;
  }

  public static byte[] CaptureWindowJpeg(IntPtr hWnd, int maxWidth, long quality, out int outW, out int outH) {
    outW = 0; outH = 0;
    if (hWnd == IntPtr.Zero || !IsWindowVisible(hWnd)) return null;
    if (IsIconic(hWnd)) { ShowWindow(hWnd, 9); }
    RECT crc;
    if (!GetClientRect(hWnd, out crc)) return null;
    int cw = crc.Right - crc.Left;
    int ch = crc.Bottom - crc.Top;
    if (cw < 64 || ch < 64) return null;

    POINT tl = new POINT { X = 0, Y = 0 };
    ClientToScreen(hWnd, ref tl);
    RECT wrc;
    GetWindowRect(hWnd, out wrc);
    int ww = Math.Max(cw, wrc.Right - wrc.Left);
    int wh = Math.Max(ch, wrc.Bottom - wrc.Top);
    int cropX = Math.Max(0, tl.X - wrc.Left);
    int cropY = Math.Max(0, tl.Y - wrc.Top);

    using (var fullBmp = new Bitmap(ww, wh, PixelFormat.Format24bppRgb)) {
      bool ok = false;
      using (var g = Graphics.FromImage(fullBmp)) {
        IntPtr hdc = g.GetHdc();
        try {
          ok = PrintWindow(hWnd, hdc, 2); // PW_RENDERFULLCONTENT
          if (!ok) ok = PrintWindow(hWnd, hdc, 0);
        } finally {
          g.ReleaseHdc(hdc);
        }
      }
      using (var clientBmp = new Bitmap(cw, ch, PixelFormat.Format24bppRgb)) {
        bool copied = false;
        if (ok && cropX + cw <= ww && cropY + ch <= wh) {
          using (var cg = Graphics.FromImage(clientBmp)) {
            cg.DrawImage(fullBmp, new Rectangle(0, 0, cw, ch), new Rectangle(cropX, cropY, cw, ch), GraphicsUnit.Pixel);
          }
          copied = !IsMostlyBlack(clientBmp);
        }
        if (!copied) {
          // D3D/OpenGL/DirectDraw black-frame fallback: capture directly from screen client coordinates
          using (var cg = Graphics.FromImage(clientBmp)) {
            cg.CopyFromScreen(tl.X, tl.Y, 0, 0, new Size(cw, ch), CopyPixelOperation.SourceCopy);
          }
        }
        int tw = cw;
        int th = ch;
        if (maxWidth > 0 && cw > maxWidth) {
          tw = maxWidth;
          th = Math.Max(64, (int)Math.Round((double)ch * maxWidth / cw));
        }
        outW = tw;
        outH = th;
        Bitmap encodeSrc = clientBmp;
        Bitmap resized = null;
        try {
          if (tw != cw || th != ch) {
            resized = new Bitmap(tw, th, PixelFormat.Format24bppRgb);
            using (var rg = Graphics.FromImage(resized)) {
              rg.InterpolationMode = InterpolationMode.Bilinear;
              rg.DrawImage(clientBmp, 0, 0, tw, th);
            }
            encodeSrc = resized;
          }
          var codec = GetJpegCodec();
          if (codec == null) return null;
          using (var ms = new MemoryStream())
          using (var ep = new EncoderParameters(1)) {
            ep.Param[0] = new EncoderParameter(System.Drawing.Imaging.Encoder.Quality, Math.Max(30L, Math.Min(92L, quality)));
            encodeSrc.Save(ms, codec, ep);
            return ms.ToArray();
          }
        } finally {
          if (resized != null) resized.Dispose();
        }
      }
    }
  }

  public static void FocusWindow(IntPtr hWnd) {
    if (hWnd == IntPtr.Zero) return;
    if (IsIconic(hWnd)) ShowWindow(hWnd, 9);
    IntPtr fg = GetForegroundWindow();
    if (fg == hWnd) return;
    uint curTid = GetCurrentThreadId();
    uint fgPid;
    uint fgTid = fg != IntPtr.Zero ? GetWindowThreadProcessId(fg, out fgPid) : 0;
    bool attached = false;
    try {
      if (fgTid != 0 && fgTid != curTid) {
        attached = AttachThreadInput(curTid, fgTid, true);
      }
      BringWindowToTop(hWnd);
      SetForegroundWindow(hWnd);
    } catch {} finally {
      if (attached) {
        try { AttachThreadInput(curTid, fgTid, false); } catch {}
      }
    }
  }

  private static bool MovePointerToNormalized(IntPtr hWnd, double nx, double ny) {
    if (hWnd == IntPtr.Zero) return false;
    RECT rc;
    if (!GetClientRect(hWnd, out rc)) return false;
    int cw = rc.Right - rc.Left;
    int ch = rc.Bottom - rc.Top;
    if (cw <= 0 || ch <= 0) return false;
    POINT tl = new POINT { X = 0, Y = 0 };
    ClientToScreen(hWnd, ref tl);
    int sx = tl.X + (int)Math.Round(Math.Max(0.0, Math.Min(1.0, nx)) * (cw - 1));
    int sy = tl.Y + (int)Math.Round(Math.Max(0.0, Math.Min(1.0, ny)) * (ch - 1));
    SetCursorPos(sx, sy);
    return true;
  }

  public static void SendMouse(IntPtr hWnd, string action, double nx, double ny, string button, int deltaY) {
    if (hWnd == IntPtr.Zero) return;
    if (action != "mouse_move") FocusWindow(hWnd);
    if (!MovePointerToNormalized(hWnd, nx, ny)) return;

    uint downFlag = 0x0002; // LEFTDOWN
    uint upFlag = 0x0004;   // LEFTUP
    if (button == "right") { downFlag = 0x0008; upFlag = 0x0010; }
    else if (button == "middle") { downFlag = 0x0020; upFlag = 0x0040; }

    if (action == "mouse_move") return;
    if (action == "wheel") {
      int wheelDelta = deltaY > 0 ? -120 : 120;
      var inp = new INPUT[] { new INPUT { type = 0, u = new InputUnion { mi = new MOUSEINPUT { dwFlags = 0x0800, mouseData = unchecked((uint)wheelDelta) } } } };
      SendInput(1, inp, Marshal.SizeOf(typeof(INPUT)));
      return;
    }
    if (action == "mouse_down") {
      var inp = new INPUT[] { new INPUT { type = 0, u = new InputUnion { mi = new MOUSEINPUT { dwFlags = downFlag } } } };
      SendInput(1, inp, Marshal.SizeOf(typeof(INPUT)));
      return;
    }
    if (action == "mouse_up") {
      var inp = new INPUT[] { new INPUT { type = 0, u = new InputUnion { mi = new MOUSEINPUT { dwFlags = upFlag } } } };
      SendInput(1, inp, Marshal.SizeOf(typeof(INPUT)));
      return;
    }
    if (action == "click" || action == "dblclick") {
      int reps = action == "dblclick" ? 2 : 1;
      for (int i = 0; i < reps; i++) {
        var inp = new INPUT[] {
          new INPUT { type = 0, u = new InputUnion { mi = new MOUSEINPUT { dwFlags = downFlag } } },
          new INPUT { type = 0, u = new InputUnion { mi = new MOUSEINPUT { dwFlags = upFlag } } }
        };
        SendInput(2, inp, Marshal.SizeOf(typeof(INPUT)));
      }
    }
  }

  public static void SendKey(IntPtr hWnd, string action, int vk) {
    if (hWnd == IntPtr.Zero || vk <= 0 || vk > 255) return;
    FocusWindow(hWnd);
    ushort scan = (ushort)MapVirtualKey((uint)vk, 0);
    uint ext = (vk >= 0x21 && vk <= 0x2e) ? 0x0001u : 0u;
    if (action == "key_down" || action == "key_tap") {
      var inp = new INPUT[] { new INPUT { type = 1, u = new InputUnion { ki = new KEYBDINPUT { wVk = (ushort)vk, wScan = scan, dwFlags = ext } } } };
      SendInput(1, inp, Marshal.SizeOf(typeof(INPUT)));
    }
    if (action == "key_up" || action == "key_tap") {
      var inp = new INPUT[] { new INPUT { type = 1, u = new InputUnion { ki = new KEYBDINPUT { wVk = (ushort)vk, wScan = scan, dwFlags = ext | 0x0002u } } } };
      SendInput(1, inp, Marshal.SizeOf(typeof(INPUT)));
    }
  }

  public static void CloseWindow(IntPtr hWnd) {
    if (hWnd == IntPtr.Zero) return;
    PostMessage(hWnd, 0x0010, IntPtr.Zero, IntPtr.Zero); // WM_CLOSE
  }
}
"@

Add-Type -TypeDefinition $csharp -ReferencedAssemblies System.Drawing
[FapRemoteHost]::InitDpi()

$targetDir = ${escPs(targetDir)}
$realTargetDir = ${escPs(realTargetDir)}
$exeBase = ${escPs(path.basename(exeName, path.extname(exeName)))}
$titleHint = ${escPs(titleHint)}
$fps = ${q.fps}
$quality = ${q.quality}
$maxWidth = ${q.maxWidth}
$stdout = [Console]::OpenStandardOutput()
$magic = [System.Text.Encoding]::ASCII.GetBytes('FTFR')
$serializer = New-Object System.Web.Script.Serialization.JavaScriptSerializer
$cmdQueue = [System.Collections.Concurrent.ConcurrentQueue[string]]::new()
$running = $true

$readerTask = [System.Threading.Tasks.Task]::Run([Action]{
  try {
    while ($true) {
      $line = [Console]::In.ReadLine()
      if ($null -eq $line) { break }
      if ($line.Length -gt 0) { $cmdQueue.Enqueue($line) }
    }
  } catch {}
})

$hwnd = [IntPtr]::Zero
$lastSearch = [DateTime]::MinValue
$announcedStreaming = $false

[Console]::Error.WriteLine('FAP_STATUS:waiting_window')

while ($running -and -not $readerTask.IsCompleted) {
  $loopStart = [DateTime]::UtcNow

  $rawCmd = $null
  while ($cmdQueue.TryDequeue([ref]$rawCmd)) {
    try {
      $obj = $serializer.DeserializeObject($rawCmd)
      $tp = [string]$obj['type']
      if ($tp -eq 'stop') { $running = $false; break }
      if ($tp -eq 'set_quality') {
        if ($obj.ContainsKey('fps')) { $fps = [Math]::Max(4, [Math]::Min(30, [int]$obj['fps'])) }
        if ($obj.ContainsKey('quality')) { $quality = [Math]::Max(30, [Math]::Min(92, [int]$obj['quality'])) }
        if ($obj.ContainsKey('maxWidth')) { $maxWidth = [Math]::Max(480, [Math]::Min(1600, [int]$obj['maxWidth'])) }
        continue
      }
      if ($hwnd -ne [IntPtr]::Zero) {
        if ($tp -eq 'focus') { [FapRemoteHost]::FocusWindow($hwnd) }
        elseif ($tp -eq 'close_game') { [FapRemoteHost]::CloseWindow($hwnd); $running = $false; break }
        elseif ($tp -eq 'mouse_move' -or $tp -eq 'mouse_down' -or $tp -eq 'mouse_up' -or $tp -eq 'click' -or $tp -eq 'dblclick' -or $tp -eq 'wheel') {
          $nx = if ($obj.ContainsKey('x')) { [double]$obj['x'] } else { 0.5 }
          $ny = if ($obj.ContainsKey('y')) { [double]$obj['y'] } else { 0.5 }
          $btn = if ($obj.ContainsKey('button')) { [string]$obj['button'] } else { 'left' }
          $dy = if ($obj.ContainsKey('deltaY')) { [int]$obj['deltaY'] } else { 0 }
          [FapRemoteHost]::SendMouse($hwnd, $tp, $nx, $ny, $btn, $dy)
        }
        elseif ($tp -eq 'key_down' -or $tp -eq 'key_up' -or $tp -eq 'key_tap') {
          $vk = if ($obj.ContainsKey('vk')) { [int]$obj['vk'] } else { 0 }
          [FapRemoteHost]::SendKey($hwnd, $tp, $vk)
        }
      }
    } catch {}
  }
  if (-not $running) { break }

  if ($hwnd -eq [IntPtr]::Zero -or -not [FapRemoteHost]::IsWindowVisible($hwnd)) {
    if (([DateTime]::UtcNow - $lastSearch).TotalMilliseconds -ge 650) {
      $lastSearch = [DateTime]::UtcNow
      $hwnd = [FapRemoteHost]::FindGameWindow($targetDir, $realTargetDir, $exeBase, $titleHint)
      if ($hwnd -ne [IntPtr]::Zero -and -not $announcedStreaming) {
        [FapRemoteHost]::FocusWindow($hwnd)
      }
      if ($hwnd -eq [IntPtr]::Zero -and $announcedStreaming) {
        $announcedStreaming = $false
        [Console]::Error.WriteLine('FAP_STATUS:waiting_window')
      }
    }
  }

  if ($hwnd -ne [IntPtr]::Zero) {
    $outW = 0
    $outH = 0
    $jpeg = [FapRemoteHost]::CaptureWindowJpeg($hwnd, $maxWidth, [long]$quality, [ref]$outW, [ref]$outH)
    if ($null -ne $jpeg -and $jpeg.Length -gt 0) {
      if (-not $announcedStreaming) {
        $announcedStreaming = $true
        [Console]::Error.WriteLine('FAP_STATUS:streaming')
      }
      $hdr = New-Object byte[] 16
      [Array]::Copy($magic, 0, $hdr, 0, 4)
      [Array]::Copy([BitConverter]::GetBytes([uint32]$outW), 0, $hdr, 4, 4)
      [Array]::Copy([BitConverter]::GetBytes([uint32]$outH), 0, $hdr, 8, 4)
      [Array]::Copy([BitConverter]::GetBytes([uint32]$jpeg.Length), 0, $hdr, 12, 4)
      $stdout.Write($hdr, 0, 16)
      $stdout.Write($jpeg, 0, $jpeg.Length)
      $stdout.Flush()
    }
  }

  $targetMs = [int](1000 / [Math]::Max(4, $fps))
  $elapsed = ([DateTime]::UtcNow - $loopStart).TotalMilliseconds
  $sleepMs = [int]([Math]::Max(8, $targetMs - $elapsed))
  [System.Threading.Thread]::Sleep($sleepMs)
}
`;
}

function createWindowsPowerShellWorker(opts: {
  gameId: string;
  gameDir: string;
  exePath: string;
  gameTitle?: string;
  quality: RemoteStreamQuality;
  onFrame: (width: number, height: number, jpeg: Buffer) => void;
  onStatus: (phase: RemoteStreamPhase, message?: string) => void;
  onExit: (code: number | null, errMsg?: string) => void;
}): RemoteWorkerHandle {
  let realTargetDir = opts.gameDir;
  try {
    realTargetDir = fs.realpathSync(opts.gameDir);
  } catch {
    realTargetDir = opts.gameDir;
  }
  const script = buildWindowsCapturePowerShellScript(
    opts.gameDir,
    realTargetDir,
    path.basename(opts.exePath),
    opts.gameTitle || path.basename(opts.gameDir),
    opts.quality,
  );
  // Write script to a short temp .ps1 file (with UTF-8 BOM for PowerShell 5.1 CJK path safety)
  // rather than passing -EncodedCommand (~43KB base64), which hits Windows CreateProcess's 32KB ENAMETOOLONG limit.
  const ps1Path = path.join(os.tmpdir(), `fap_rhost_${process.pid}_${++psWorkerSeq}.ps1`);
  const utf8Bom = Buffer.from([0xef, 0xbb, 0xbf]);
  fs.writeFileSync(ps1Path, Buffer.concat([utf8Bom, Buffer.from(script, 'utf8')]));

  const cleanupScriptFile = () => {
    try {
      if (fs.existsSync(ps1Path)) fs.unlinkSync(ps1Path);
    } catch {
      // ignore cleanup error
    }
  };

  let exited = false;
  const child: ChildProcess = spawn(
    'powershell.exe',
    ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-STA', '-File', ps1Path],
    {
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe'],
    },
  );

  let rxBuf: Buffer = Buffer.alloc(0);
  let lastErr = '';

  child.stdout?.on('data', (chunk: Buffer) => {
    rxBuf = rxBuf.length > 0 ? Buffer.concat([rxBuf, chunk]) : Buffer.from(chunk);
    const parsed = parseRemoteFrameChunks(rxBuf);
    rxBuf = parsed.remainder;
    for (const f of parsed.frames) {
      opts.onFrame(f.width, f.height, f.jpeg);
    }
  });

  child.stderr?.on('data', (chunk: Buffer) => {
    const text = chunk.toString('utf8');
    for (const rawLine of text.split(/\r?\n/)) {
      const line = rawLine.trim();
      if (!line) continue;
      if (line.startsWith('FAP_STATUS:')) {
        const st = line.slice('FAP_STATUS:'.length).trim() as RemoteStreamPhase;
        if (st === 'waiting_window' || st === 'streaming') {
          opts.onStatus(st);
        }
      } else {
        lastErr = line.slice(0, 260);
      }
    }
  });

  child.on('error', (err) => {
    if (exited) return;
    exited = true;
    cleanupScriptFile();
    opts.onExit(1, err.message);
  });

  child.on('exit', (code) => {
    if (exited) return;
    exited = true;
    cleanupScriptFile();
    opts.onExit(code, lastErr || undefined);
  });

  return {
    sendCommand(cmd: Record<string, unknown>) {
      if (child.stdin && !child.stdin.destroyed && child.exitCode === null) {
        try {
          child.stdin.write(`${JSON.stringify(cmd)}\n`);
        } catch {
          // ignore broken pipe on shutdown
        }
      }
    },
    kill() {
      try {
        if (child.stdin && !child.stdin.destroyed) {
          child.stdin.write(`${JSON.stringify({ type: 'stop' })}\n`);
          child.stdin.end();
        }
      } catch {
        // ignore
      }
      setTimeout(() => {
        try {
          if (child.exitCode === null) child.kill('SIGTERM');
        } catch {
          // ignore
        }
        cleanupScriptFile();
      }, 350);
    },
  };
}

interface ActiveSession {
  gameId: string;
  gameDir: string;
  engine: string;
  exeName: string;
  launchMethod: string;
  phase: RemoteStreamPhase;
  quality: RemoteStreamQuality;
  worker: RemoteWorkerHandle | null;
  latestFrame: RemoteFramePacket | null;
  seq: number;
  startedAt: number;
  lastActivityAt: number;
  error: string;
  waiters: Set<() => void>;
}

export class RemoteDesktopStreamManager {
  private readonly toolsDir: string;
  private readonly onLog?: (msg: string) => void;
  private readonly workerFactory?: RemoteWorkerFactory;
  private readonly platformOverride?: string;
  private session: ActiveSession | null = null;
  private idleTimer: ReturnType<typeof setInterval> | null = null;

  constructor(opts: {
    toolsDir: string;
    onLog?: (msg: string) => void;
    workerFactory?: RemoteWorkerFactory;
    platformOverride?: string;
  }) {
    this.toolsDir = opts.toolsDir;
    this.onLog = opts.onLog;
    this.workerFactory = opts.workerFactory;
    this.platformOverride = opts.platformOverride;

    this.idleTimer = setInterval(() => {
      if (this.session && Date.now() - this.session.lastActivityAt > IDLE_STOP_MS) {
        this.onLog?.(`遠端桌面串流已閒置超過 15 分鐘，自動停止畫面擷取：${this.session.gameId}`);
        this.stopSession(this.session.gameId, false);
      }
    }, 60_000);
    this.idleTimer.unref?.();
  }

  private getPlatform(): string {
    return this.platformOverride || process.platform;
  }

  private isSupportedHost(): boolean {
    return Boolean(this.workerFactory) || this.getPlatform() === 'win32';
  }

  private notifyWaiters(sess: ActiveSession): void {
    for (const fn of Array.from(sess.waiters)) {
      sess.waiters.delete(fn);
      try {
        fn();
      } catch {
        // ignore
      }
    }
  }

  getStatus(gameId: string, engine = ''): RemoteStreamStatus {
    const plat = this.getPlatform();
    const supported = this.isSupportedHost();
    if (!this.session || this.session.gameId !== gameId) {
      return {
        game_id: gameId,
        engine,
        running: false,
        phase: supported ? 'idle' : 'unsupported_os',
        host_platform: plat,
        platform_supported: supported,
        exe_name: '',
        launch_method: '',
        width: 0,
        height: 0,
        seq: 0,
        fps: 15,
        quality: 68,
        max_width: 960,
        has_frame: false,
        started_at: 0,
        last_frame_at: 0,
        error: supported ? '' : '目前主機非 Windows 環境，遠端桌面串流需於 Windows 本機主機啟動遊戲視窗',
      };
    }

    const s = this.session;
    return {
      game_id: s.gameId,
      engine: s.engine || engine,
      running: s.phase === 'launching' || s.phase === 'waiting_window' || s.phase === 'streaming',
      phase: s.phase,
      host_platform: plat,
      platform_supported: supported,
      exe_name: s.exeName,
      launch_method: s.launchMethod,
      width: s.latestFrame?.width || 0,
      height: s.latestFrame?.height || 0,
      seq: s.seq,
      fps: s.quality.fps,
      quality: s.quality.quality,
      max_width: s.quality.maxWidth,
      has_frame: Boolean(s.latestFrame),
      started_at: s.startedAt,
      last_frame_at: s.latestFrame?.capturedAt || 0,
      error: s.error,
    };
  }

  async startSession(opts: {
    gameId: string;
    gameDir: string;
    engine: string;
    quality?: Partial<RemoteStreamQuality>;
    skipAutoLaunch?: boolean;
  }): Promise<RemoteStreamStatus> {
    const resolvedDir = path.resolve(opts.gameDir);
    if (!fs.existsSync(resolvedDir) || !fs.statSync(resolvedDir).isDirectory()) {
      throw new Error(`找不到遊戲目錄：${resolvedDir}`);
    }

    if (!this.isSupportedHost()) {
      return this.getStatus(opts.gameId, opts.engine);
    }

    // Reuse existing running session for the same game
    if (
      this.session &&
      this.session.gameId === opts.gameId &&
      this.session.worker &&
      (this.session.phase === 'launching' ||
        this.session.phase === 'waiting_window' ||
        this.session.phase === 'streaming')
    ) {
      this.session.lastActivityAt = Date.now();
      if (opts.quality) {
        this.updateQuality(opts.gameId, opts.quality);
      }
      return this.getStatus(opts.gameId, opts.engine);
    }

    // Stop any previous game's capture worker first
    if (this.session) {
      this.stopSession(this.session.gameId, false);
    }

    const detectedExe = findPrimaryGameExe(resolvedDir);
    const exePath = detectedExe || path.join(resolvedDir, 'Game.exe');
    const exeName = path.basename(exePath);
    const quality = clampStreamQuality(opts.quality);

    const sess: ActiveSession = {
      gameId: opts.gameId,
      gameDir: resolvedDir,
      engine: opts.engine,
      exeName,
      launchMethod: '',
      phase: 'launching',
      quality,
      worker: null,
      latestFrame: null,
      seq: 0,
      startedAt: Date.now(),
      lastActivityAt: Date.now(),
      error: '',
      waiters: new Set(),
    };
    this.session = sess;

    // On real Windows hosts (when not using injected test worker), launch game with Locale Emulator automatically
    if (!this.workerFactory && !opts.skipAutoLaunch && this.getPlatform() === 'win32') {
      try {
        const launchRes = await launchGameWithLocaleEmulator(resolvedDir, this.toolsDir, {
          autoInstall: true,
        });
        sess.launchMethod = launchRes.mode;
        if (launchRes.exe_name) {
          sess.exeName = path.basename(launchRes.exe_name);
        }
        this.onLog?.(`遠端串流已啟動主機遊戲：${sess.exeName} (${launchRes.mode})`);
      } catch (err) {
        // Non-fatal if the game was already opened manually by the user on host PC
        sess.launchMethod = 'attach_existing';
        this.onLog?.(
          `遠端串流嘗試附掛既有遊戲視窗（自動啟動提示：${err instanceof Error ? err.message : String(err)}）`,
        );
      }
    } else {
      sess.launchMethod = this.workerFactory ? 'mock_worker' : 'attach_existing';
    }

    if (this.session !== sess) {
      return this.getStatus(opts.gameId, opts.engine);
    }

    sess.phase = 'waiting_window';
    const factory = this.workerFactory || createWindowsPowerShellWorker;
    sess.worker = factory({
      gameId: opts.gameId,
      gameDir: resolvedDir,
      exePath: detectedExe || exePath,
      gameTitle: path.basename(resolvedDir),
      quality,
      onFrame: (width, height, jpeg) => {
        if (this.session !== sess) return;
        sess.seq += 1;
        sess.phase = 'streaming';
        sess.error = '';
        sess.latestFrame = {
          seq: sess.seq,
          width,
          height,
          jpeg,
          capturedAt: Date.now(),
        };
        this.notifyWaiters(sess);
      },
      onStatus: (phase, message) => {
        if (this.session !== sess) return;
        sess.phase = phase;
        if (message) sess.error = message;
        this.notifyWaiters(sess);
      },
      onExit: (code, errMsg) => {
        if (this.session !== sess) return;
        sess.worker = null;
        if (code && code !== 0) {
          sess.phase = 'error';
          sess.error = errMsg || `擷取工作程序結束（代碼 ${code}）`;
          this.onLog?.(`遠端串流工作程序異常結束：${sess.error}`);
        } else {
          sess.phase = 'idle';
        }
        this.notifyWaiters(sess);
      },
    });

    return this.getStatus(opts.gameId, opts.engine);
  }

  stopSession(gameId?: string, closeGameWindow = false): void {
    if (!this.session) return;
    if (gameId && this.session.gameId !== gameId) return;
    const sess = this.session;
    this.session = null;
    if (sess.worker) {
      if (closeGameWindow) {
        sess.worker.sendCommand({ type: 'close_game' });
      }
      sess.worker.kill();
      sess.worker = null;
    }
    sess.phase = 'idle';
    this.notifyWaiters(sess);
  }

  updateQuality(gameId: string, patch: Partial<RemoteStreamQuality>): RemoteStreamStatus {
    if (!this.session || this.session.gameId !== gameId) {
      return this.getStatus(gameId);
    }
    const merged = clampStreamQuality({
      fps: patch.fps ?? this.session.quality.fps,
      quality: patch.quality ?? this.session.quality.quality,
      maxWidth: patch.maxWidth ?? this.session.quality.maxWidth,
    });
    this.session.quality = merged;
    this.session.lastActivityAt = Date.now();
    this.session.worker?.sendCommand({
      type: 'set_quality',
      fps: merged.fps,
      quality: merged.quality,
      maxWidth: merged.maxWidth,
    });
    return this.getStatus(gameId);
  }

  sendInput(gameId: string, ev: RemoteInputEvent): boolean {
    if (!this.session || this.session.gameId !== gameId || !this.session.worker) {
      return false;
    }
    this.session.lastActivityAt = Date.now();

    if (ev.type === 'focus' || ev.type === 'close_game') {
      this.session.worker.sendCommand({ type: ev.type });
      return true;
    }

    if (ev.type === 'key_down' || ev.type === 'key_up' || ev.type === 'key_tap') {
      const vk =
        typeof ev.vk === 'number' && ev.vk > 0 && ev.vk <= 255
          ? Math.round(ev.vk)
          : mapDomKeyToWinVk(ev.key, ev.code);
      if (!vk) return false;
      this.session.worker.sendCommand({ type: ev.type, vk });
      return true;
    }

    const nx = Number.isFinite(Number(ev.x)) ? Math.min(1, Math.max(0, Number(ev.x))) : 0.5;
    const ny = Number.isFinite(Number(ev.y)) ? Math.min(1, Math.max(0, Number(ev.y))) : 0.5;
    const button = ev.button === 'right' || ev.button === 'middle' ? ev.button : 'left';
    const deltaY = Number.isFinite(Number(ev.deltaY)) ? Math.round(Number(ev.deltaY)) : 0;
    this.session.worker.sendCommand({
      type: ev.type,
      x: nx,
      y: ny,
      button,
      deltaY,
    });
    return true;
  }

  getLatestFrame(gameId: string): RemoteFramePacket | null {
    if (!this.session || this.session.gameId !== gameId) return null;
    this.session.lastActivityAt = Date.now();
    return this.session.latestFrame;
  }

  async waitForNextFrame(
    gameId: string,
    afterSeq = 0,
    timeoutMs = 3500,
  ): Promise<RemoteFramePacket | null> {
    if (!this.session || this.session.gameId !== gameId) return null;
    const sess = this.session;
    sess.lastActivityAt = Date.now();
    if (sess.latestFrame && sess.latestFrame.seq > afterSeq) {
      return sess.latestFrame;
    }
    return new Promise<RemoteFramePacket | null>((resolve) => {
      let settled = false;
      const done = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        sess.waiters.delete(onNotify);
        resolve(this.session === sess ? sess.latestFrame : null);
      };
      const onNotify = () => {
        if (this.session !== sess || !sess.worker || (sess.latestFrame && sess.latestFrame.seq > afterSeq)) {
          done();
        }
      };
      const timer = setTimeout(done, Math.max(200, Math.min(10_000, timeoutMs)));
      sess.waiters.add(onNotify);
    });
  }

  shutdown(): void {
    if (this.idleTimer) {
      clearInterval(this.idleTimer);
      this.idleTimer = null;
    }
    this.stopSession(undefined, false);
  }
}
