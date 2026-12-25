/**
 * Universal Native Desktop Game Remote Streaming Host (KiriKiri / WOLF RPG / Ren'Py / Artemis).
 *
 * Streams live Windows desktop game windows to phones and remote browsers over LAN Wi-Fi or
 * Cloudflare HTTPS Tunnel with zero external npm/native dependencies (bundles cleanly into
 * `release-build/app/server.cjs`).
 *
 * Architecture:
 * - Spawns a persistent PowerShell + pure compiled C# Win32 host (`FapRemoteHost.RunLoop`),
 *   running stdin command reading on a native CLR `System.Threading.Thread` inside C# rather than
 *   a PowerShell ScriptBlock background task (which lacks a PowerShell Runspace in PS 5.1).
 * - Checks `FindGameWindow` first and emits `FAP_STATUS:no_window` only when no matching game
 *   window is open yet, preventing duplicate `.exe` launches (`既に起動しています` modals).
 * - Matches target game windows across `targetDir`, `realTargetDir`, ASCII NTFS junctions,
 *   all `.exe` names in the game folder, child processes (`CreateToolhelp32Snapshot`), and
 *   window title hints; periodically upgrades from small startup config/splash dialogs to the
 *   main game window.
 * - Captures via `PrintWindow(..., 2)` with `IsMostlyBlack` D3D/DXLib/OpenGL detection and
 *   screen-clamped `CopyFromScreen` fallback + `SendInput` mouse/touch/wheel/keyboard forwarding.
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
  detail: string;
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
  exeNames?: string[];
  extraMatchDirs?: string[];
  gameTitle?: string;
  quality: RemoteStreamQuality;
  onFrame: (width: number, height: number, jpeg: Buffer) => void;
  onStatus: (phase: RemoteStreamPhase, message?: string) => void;
  onNoWindowYet?: () => void;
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

function listAllGameExeBases(gameDir: string, primaryExePath: string): string[] {
  const set = new Set<string>();
  const addExe = (name: string) => {
    const base = path.basename(name, path.extname(name)).trim().toLowerCase();
    if (!base) return;
    if (/^(?:unins\d*|uninstall|setup|vcredist.*|dxsetup|config|editor|leproc|lrproc|crash.*)$/i.test(base)) {
      return;
    }
    set.add(base);
  };
  addExe(primaryExePath);
  try {
    for (const ent of fs.readdirSync(gameDir, { withFileTypes: true })) {
      if (ent.isFile() && /\.exe$/i.test(ent.name)) {
        addExe(ent.name);
      }
    }
  } catch {
    // ignore
  }
  return Array.from(set);
}

/**
 * Serializes a worker command into a fast, locale-invariant tab-separated line consumed by C# `FapRemoteHost`.
 * Avoids requiring `System.Web.Extensions` (`JavaScriptSerializer`) in constrained Windows PowerShell environments.
 */
export function encodeNativeWorkerCommandLine(cmd: Record<string, unknown>): string {
  const tp = String(cmd.type || '').trim();
  if (tp === 'stop' || tp === 'focus' || tp === 'close_game') {
    return tp;
  }
  if (tp === 'set_quality') {
    const fps = Math.round(Number(cmd.fps || 15));
    const q = Math.round(Number(cmd.quality || 68));
    const mw = Math.round(Number(cmd.maxWidth || 960));
    return `set_quality\t${fps}\t${q}\t${mw}`;
  }
  if (tp === 'key_down' || tp === 'key_up' || tp === 'key_tap') {
    const vk = Math.round(Number(cmd.vk || 0));
    return `${tp}\t${vk}`;
  }
  const nx = Number.isFinite(Number(cmd.x)) ? Number(cmd.x).toFixed(4) : '0.5000';
  const ny = Number.isFinite(Number(cmd.y)) ? Number(cmd.y).toFixed(4) : '0.5000';
  const btn = cmd.button === 'right' || cmd.button === 'middle' ? String(cmd.button) : 'left';
  const dy = Math.round(Number(cmd.deltaY || 0));
  return `${tp}\t${nx}\t${ny}\t${btn}\t${dy}`;
}

function buildWindowsCapturePowerShellScript(
  matchDirs: string[],
  exeBases: string[],
  titleHint: string,
  q: RemoteStreamQuality,
): string {
  const escPs = (v: string) => `'${String(v || '').replace(/'/g, "''")}'`;
  const dirsPipe = matchDirs.filter(Boolean).join('|');
  const exesPipe = exeBases.filter(Boolean).join('|');

  return `
$ErrorActionPreference = 'Stop'
try {
  Add-Type -AssemblyName System.Drawing

  $csharp = @"
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.Drawing.Drawing2D;
using System.Drawing.Imaging;
using System.Globalization;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;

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

  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Auto)]
  public struct PROCESSENTRY32 {
    public uint dwSize;
    public uint cntUsage;
    public uint th32ProcessID;
    public IntPtr th32DefaultHeapID;
    public uint th32ModuleID;
    public uint cntThreads;
    public uint th32ParentProcessID;
    public int pcPriClassBase;
    public uint dwFlags;
    [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 260)]
    public string szExeFile;
  }

  public delegate bool EnumWindowsProc(IntPtr hWnd, IntPtr lParam);

  [DllImport("user32.dll")] public static extern bool EnumWindows(EnumWindowsProc lpEnumFunc, IntPtr lParam);
  [DllImport("user32.dll")] public static extern bool IsWindow(IntPtr hWnd);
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
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetClassName(IntPtr hWnd, StringBuilder lpClassName, int nMaxCount);
  [DllImport("user32.dll")] public static extern bool GetClientRect(IntPtr hWnd, out RECT rect);
  [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr hWnd, out RECT rect);
  [DllImport("user32.dll")] public static extern bool ClientToScreen(IntPtr hWnd, ref POINT pt);
  [DllImport("user32.dll")] public static extern bool PrintWindow(IntPtr hWnd, IntPtr hdcBlt, uint nFlags);
  [DllImport("user32.dll")] public static extern bool SetCursorPos(int X, int Y);
  [DllImport("user32.dll")] public static extern uint SendInput(uint nInputs, INPUT[] pInputs, int cbSize);
  [DllImport("user32.dll")] public static extern uint MapVirtualKey(uint uCode, uint uMapType);
  [DllImport("user32.dll")] public static extern bool PostMessage(IntPtr hWnd, uint Msg, IntPtr wParam, IntPtr lParam);
  [DllImport("user32.dll")] public static extern bool SetProcessDPIAware();
  [DllImport("user32.dll")] public static extern int GetSystemMetrics(int nIndex);

  [DllImport("kernel32.dll")] public static extern uint GetCurrentThreadId();
  [DllImport("kernel32.dll")] public static extern IntPtr OpenProcess(uint dwDesiredAccess, bool bInheritHandle, int dwProcessId);
  [DllImport("kernel32.dll")] public static extern bool CloseHandle(IntPtr hObject);
  [DllImport("kernel32.dll", CharSet = CharSet.Unicode)] public static extern bool QueryFullProcessImageName(IntPtr hProcess, int dwFlags, StringBuilder lpExeName, ref int lpdwSize);
  [DllImport("kernel32.dll", SetLastError = true)] public static extern IntPtr CreateToolhelp32Snapshot(uint dwFlags, uint th32ProcessID);
  [DllImport("kernel32.dll", CharSet = CharSet.Auto)] public static extern bool Process32First(IntPtr hSnapshot, ref PROCESSENTRY32 lppe);
  [DllImport("kernel32.dll", CharSet = CharSet.Auto)] public static extern bool Process32Next(IntPtr hSnapshot, ref PROCESSENTRY32 lppe);

  private static ImageCodecInfo _jpegCodec;
  private static readonly object _cmdLock = new object();
  private static readonly Queue<string> _cmdQueue = new Queue<string>();
  private static volatile bool _stdinClosed = false;

  private static ImageCodecInfo GetJpegCodec() {
    if (_jpegCodec != null) return _jpegCodec;
    foreach (var c in ImageCodecInfo.GetImageEncoders()) {
      if (c.MimeType == "image/jpeg") { _jpegCodec = c; return c; }
    }
    return null;
  }

  private static void StartStdinReader() {
    var th = new Thread(() => {
      try {
        while (true) {
          string line = Console.In.ReadLine();
          if (line == null) break;
          if (line.Length > 0) {
            lock (_cmdLock) { _cmdQueue.Enqueue(line); }
          }
        }
      } catch {} finally {
        _stdinClosed = true;
      }
    });
    th.IsBackground = true;
    th.Start();
  }

  private static bool TryDequeueCommand(out string cmd) {
    lock (_cmdLock) {
      if (_cmdQueue.Count > 0) {
        cmd = _cmdQueue.Dequeue();
        return true;
      }
    }
    cmd = null;
    return false;
  }

  private static bool IsExcludedProcName(string pName) {
    if (string.IsNullOrEmpty(pName)) return true;
    return pName == "powershell" || pName == "pwsh" || pName == "cmd" || pName == "conhost" ||
           pName == "explorer" || pName == "faptool" || pName == "node" ||
           pName == "leproc" || pName == "lrproc" || pName == "rundll32" || pName == "dwm" ||
           pName == "csrss" || pName == "svchost" || pName == "applicationframehost" ||
           pName == "textinputhost" || pName == "searchhost" || pName == "shellexperiencehost";
  }

  private static string GetProcessImagePath(int pid) {
    IntPtr hProc = IntPtr.Zero;
    try {
      hProc = OpenProcess(0x1000, false, pid); // PROCESS_QUERY_LIMITED_INFORMATION (WOW64 32/64 safe)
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
    return "";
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

  private static string GetWinClass(IntPtr hWnd) {
    try {
      var sb = new StringBuilder(128);
      int n = GetClassName(hWnd, sb, sb.Capacity);
      return n > 0 ? sb.ToString() : "";
    } catch {
      return "";
    }
  }

  private static void ExpandChildPids(HashSet<uint> matchedPids, HashSet<uint> excludedPids) {
    if (matchedPids.Count == 0) return;
    IntPtr snap = IntPtr.Zero;
    try {
      snap = CreateToolhelp32Snapshot(0x00000002, 0); // TH32CS_SNAPPROCESS
      if (snap == IntPtr.Zero || snap == new IntPtr(-1)) return;
      var parentMap = new List<KeyValuePair<uint, uint>>();
      var pe = new PROCESSENTRY32();
      pe.dwSize = (uint)Marshal.SizeOf(typeof(PROCESSENTRY32));
      if (Process32First(snap, ref pe)) {
        do {
          if (!excludedPids.Contains(pe.th32ProcessID)) {
            parentMap.Add(new KeyValuePair<uint, uint>(pe.th32ProcessID, pe.th32ParentProcessID));
          }
        } while (Process32Next(snap, ref pe));
      }
      for (int pass = 0; pass < 3; pass++) {
        bool added = false;
        foreach (var kv in parentMap) {
          if (!matchedPids.Contains(kv.Key) && matchedPids.Contains(kv.Value)) {
            matchedPids.Add(kv.Key);
            added = true;
          }
        }
        if (!added) break;
      }
    } catch {} finally {
      if (snap != IntPtr.Zero && snap != new IntPtr(-1)) { try { CloseHandle(snap); } catch {} }
    }
  }

  public static IntPtr FindGameWindow(string[] normDirs, HashSet<string> exeSet, string normHint) {
    var matchedPids = new HashSet<uint>();
    var excludedPids = new HashSet<uint>();
    var leLauncherPids = new HashSet<uint>();

    foreach (var p in Process.GetProcesses()) {
      try {
        string pName = (p.ProcessName ?? "").ToLowerInvariant();
        if (pName == "leproc" || pName == "lrproc") {
          leLauncherPids.Add((uint)p.Id);
          excludedPids.Add((uint)p.Id);
          continue;
        }
        if (IsExcludedProcName(pName)) {
          excludedPids.Add((uint)p.Id);
          continue;
        }
        bool nameHit = exeSet.Contains(pName);
        bool dirHit = false;
        string full = GetProcessImagePath(p.Id).ToLowerInvariant();
        if (!string.IsNullOrEmpty(full)) {
          for (int i = 0; i < normDirs.Length; i++) {
            string d = normDirs[i];
            if (!string.IsNullOrEmpty(d) && (full.StartsWith(d + "\\\\") || full.StartsWith(d + "/") || full == d)) {
              dirHit = true;
              break;
            }
          }
        }
        if (nameHit || dirHit) {
          matchedPids.Add((uint)p.Id);
        }
      } catch {}
    }

    // Also include direct child processes of LEProc/LRProc or of matched game launchers (e.g. Ren'Py pythonw.exe)
    if (leLauncherPids.Count > 0) {
      var seed = new HashSet<uint>(leLauncherPids);
      ExpandChildPids(seed, excludedPids);
      foreach (var cpid in seed) {
        if (!leLauncherPids.Contains(cpid)) matchedPids.Add(cpid);
      }
    }
    ExpandChildPids(matchedPids, excludedPids);

    IntPtr best = IntPtr.Zero;
    long bestScore = 0;

    if (matchedPids.Count > 0) {
      EnumWindows((hWnd, lParam) => {
        if (!IsWindowVisible(hWnd) && !IsIconic(hWnd)) return true;
        uint pid;
        GetWindowThreadProcessId(hWnd, out pid);
        if (!matchedPids.Contains(pid)) return true;
        string cls = GetWinClass(hWnd);
        // Borland VCL / KiriKiri2 hidden/zero-area TApplication owner window should never beat TWindowForm
        if (cls == "TApplication") return true;
        int exStyle = GetWindowLong(hWnd, -20);
        bool isToolWin = (exStyle & 0x00000080) != 0;
        RECT rc;
        if (!GetClientRect(hWnd, out rc)) return true;
        long w = rc.Right - rc.Left;
        long h = rc.Bottom - rc.Top;
        if (IsIconic(hWnd)) { w = Math.Max(w, 800); h = Math.Max(h, 600); }
        if (w < 120 || h < 80) return true;
        long score = w * h + (GetWindowTextLength(hWnd) > 0 ? 80000 : 0) - (isToolWin ? 200000 : 0);
        if (cls == "TTVPWindowForm" || cls == "TWindowForm" || cls.StartsWith("SDL_app") || cls.Contains("DXLib")) {
          score += 500000;
        }
        if (score > bestScore) {
          bestScore = score;
          best = hWnd;
        }
        return true;
      }, IntPtr.Zero);
    }

    if (best != IntPtr.Zero) return best;

    // Fallback: window title match for custom DRM/packed wrappers whose image path differs
    if (!string.IsNullOrEmpty(normHint) && normHint.Length >= 2) {
      EnumWindows((hWnd, lParam) => {
        if (!IsWindowVisible(hWnd)) return true;
        int exStyle = GetWindowLong(hWnd, -20);
        if ((exStyle & 0x00000080) != 0) return true;
        uint pid;
        GetWindowThreadProcessId(hWnd, out pid);
        if (excludedPids.Contains(pid)) return true;
        string wt = GetWinTitle(hWnd).ToLowerInvariant();
        if (string.IsNullOrEmpty(wt) || wt.Contains("explorer") || wt.Contains("faptool")) return true;
        if (!wt.Contains(normHint)) return true;
        RECT rc;
        if (!GetClientRect(hWnd, out rc)) return true;
        long w = rc.Right - rc.Left;
        long h = rc.Bottom - rc.Top;
        if (w < 200 || h < 140) return true;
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
    if (hWnd == IntPtr.Zero || !IsWindow(hWnd)) return null;
    if (IsIconic(hWnd)) { ShowWindow(hWnd, 9); Thread.Sleep(40); }
    if (!IsWindowVisible(hWnd)) return null;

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

    using (var clientBmp = new Bitmap(cw, ch, PixelFormat.Format24bppRgb)) {
      bool copied = false;
      try {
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
          if (ok && cropX + cw <= ww && cropY + ch <= wh) {
            using (var cg = Graphics.FromImage(clientBmp)) {
              cg.DrawImage(fullBmp, new Rectangle(0, 0, cw, ch), new Rectangle(cropX, cropY, cw, ch), GraphicsUnit.Pixel);
            }
            copied = !IsMostlyBlack(clientBmp);
          }
        }
      } catch {}

      if (!copied) {
        // Direct3D9 / DXLib (WOLF RPG) / OpenGL / DirectDraw fallback: screen-clamped CopyFromScreen
        try {
          int vx = GetSystemMetrics(76); // SM_XVIRTUALSCREEN
          int vy = GetSystemMetrics(77); // SM_YVIRTUALSCREEN
          int vw = GetSystemMetrics(78); // SM_CXVIRTUALSCREEN
          int vh = GetSystemMetrics(79); // SM_CYVIRTUALSCREEN
          if (vw <= 0 || vh <= 0) {
            vx = 0; vy = 0; vw = GetSystemMetrics(0); vh = GetSystemMetrics(1);
          }
          int sx = Math.Max(vx, tl.X);
          int sy = Math.Max(vy, tl.Y);
          int dx = sx - tl.X;
          int dy = sy - tl.Y;
          int copyW = Math.Min(cw - dx, (vx + vw) - sx);
          int copyH = Math.Min(ch - dy, (vy + vh) - sy);
          if (copyW > 16 && copyH > 16) {
            using (var cg = Graphics.FromImage(clientBmp)) {
              cg.CopyFromScreen(sx, sy, dx, dy, new Size(copyW, copyH), CopyPixelOperation.SourceCopy);
            }
            copied = true;
          }
        } catch {}
      }

      if (!copied) return null;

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

  public static void FocusWindow(IntPtr hWnd) {
    if (hWnd == IntPtr.Zero || !IsWindow(hWnd)) return;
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

    uint downFlag = 0x0002;
    uint upFlag = 0x0004;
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
    PostMessage(hWnd, 0x0010, IntPtr.Zero, IntPtr.Zero);
  }

  public static void RunLoop(string dirsPipe, string exesPipe, string titleHint, int fps, int quality, int maxWidth) {
    try { SetProcessDPIAware(); } catch {}
    StartStdinReader();

    var dirList = new List<string>();
    foreach (var rawD in (dirsPipe ?? "").Split('|')) {
      string d = rawD.Trim().TrimEnd('\\\\', '/').ToLowerInvariant();
      if (!string.IsNullOrEmpty(d)) dirList.Add(d);
    }
    string[] normDirs = dirList.ToArray();

    var exeSet = new HashSet<string>();
    foreach (var rawE in (exesPipe ?? "").Split('|')) {
      string e = rawE.Trim().ToLowerInvariant();
      if (!string.IsNullOrEmpty(e)) exeSet.Add(e);
    }
    string normHint = (titleHint ?? "").Trim().ToLowerInvariant();

    Stream stdout = Console.OpenStandardOutput();
    byte[] magic = Encoding.ASCII.GetBytes("FTFR");
    byte[] hdr = new byte[16];
    Array.Copy(magic, 0, hdr, 0, 4);

    IntPtr hWnd = FindGameWindow(normDirs, exeSet, normHint);
    if (hWnd == IntPtr.Zero) {
      Console.Error.WriteLine("FAP_STATUS:no_window");
      Console.Error.WriteLine("FAP_STATUS:waiting_window");
    } else {
      FocusWindow(hWnd);
    }

    DateTime lastSearch = DateTime.UtcNow;
    bool announcedStreaming = false;
    bool running = true;

    while (running && !_stdinClosed) {
      DateTime loopStart = DateTime.UtcNow;

      string cmdLine;
      while (TryDequeueCommand(out cmdLine)) {
        try {
          string[] parts = cmdLine.Split('\\t');
          string tp = parts[0];
          if (tp == "stop") { running = false; break; }
          if (tp == "set_quality" && parts.Length >= 4) {
            int nFps, nQ, nMw;
            if (int.TryParse(parts[1], out nFps)) fps = Math.Max(4, Math.Min(30, nFps));
            if (int.TryParse(parts[2], out nQ)) quality = Math.Max(30, Math.Min(92, nQ));
            if (int.TryParse(parts[3], out nMw)) maxWidth = Math.Max(480, Math.Min(1600, nMw));
            continue;
          }
          if (hWnd != IntPtr.Zero) {
            if (tp == "focus") { FocusWindow(hWnd); }
            else if (tp == "close_game") { CloseWindow(hWnd); running = false; break; }
            else if ((tp == "key_down" || tp == "key_up" || tp == "key_tap") && parts.Length >= 2) {
              int vk;
              if (int.TryParse(parts[1], out vk)) SendKey(hWnd, tp, vk);
            }
            else if (parts.Length >= 5) {
              double nx = 0.5, ny = 0.5;
              int dy = 0;
              double.TryParse(parts[1], NumberStyles.Float, CultureInfo.InvariantCulture, out nx);
              double.TryParse(parts[2], NumberStyles.Float, CultureInfo.InvariantCulture, out ny);
              int.TryParse(parts[4], out dy);
              SendMouse(hWnd, tp, nx, ny, parts[3], dy);
            }
          }
        } catch {}
      }
      if (!running) break;

      double sinceSearchMs = (DateTime.UtcNow - lastSearch).TotalMilliseconds;
      bool invalidWin = (hWnd == IntPtr.Zero) || !IsWindow(hWnd) || (!IsWindowVisible(hWnd) && !IsIconic(hWnd));
      // Re-scan every 500ms while waiting, and every 1500ms while streaming so main game window seamlessly replaces splash/config dialogs
      if ((invalidWin && sinceSearchMs >= 450) || (!invalidWin && sinceSearchMs >= 1500)) {
        lastSearch = DateTime.UtcNow;
        IntPtr candidate = FindGameWindow(normDirs, exeSet, normHint);
        if (candidate != IntPtr.Zero && candidate != hWnd) {
          hWnd = candidate;
          FocusWindow(hWnd);
        } else if (candidate == IntPtr.Zero && invalidWin) {
          hWnd = IntPtr.Zero;
          if (announcedStreaming) {
            announcedStreaming = false;
            Console.Error.WriteLine("FAP_STATUS:waiting_window");
          }
        }
      }

      if (hWnd != IntPtr.Zero) {
        int outW, outH;
        byte[] jpeg = CaptureWindowJpeg(hWnd, maxWidth, quality, out outW, out outH);
        if (jpeg != null && jpeg.Length > 0) {
          if (!announcedStreaming) {
            announcedStreaming = true;
            Console.Error.WriteLine("FAP_STATUS:streaming");
          }
          Buffer.BlockCopy(BitConverter.GetBytes((uint)outW), 0, hdr, 4, 4);
          Buffer.BlockCopy(BitConverter.GetBytes((uint)outH), 0, hdr, 8, 4);
          Buffer.BlockCopy(BitConverter.GetBytes((uint)jpeg.Length), 0, hdr, 12, 4);
          stdout.Write(hdr, 0, 16);
          stdout.Write(jpeg, 0, jpeg.Length);
          stdout.Flush();
        }
      }

      int targetMs = 1000 / Math.Max(4, fps);
      int elapsed = (int)(DateTime.UtcNow - loopStart).TotalMilliseconds;
      int sleepMs = Math.Max(8, targetMs - elapsed);
      Thread.Sleep(sleepMs);
    }
  }
}
"@

  Add-Type -TypeDefinition $csharp -ReferencedAssemblies System.Drawing
  [FapRemoteHost]::RunLoop(${escPs(dirsPipe)}, ${escPs(exesPipe)}, ${escPs(titleHint)}, ${q.fps}, ${q.quality}, ${q.maxWidth})
} catch {
  [Console]::Error.WriteLine('FAP_ERR:' + $_.Exception.Message)
  exit 1
}
`;
}

function createWindowsPowerShellWorker(opts: {
  gameId: string;
  gameDir: string;
  exePath: string;
  exeNames?: string[];
  extraMatchDirs?: string[];
  gameTitle?: string;
  quality: RemoteStreamQuality;
  onFrame: (width: number, height: number, jpeg: Buffer) => void;
  onStatus: (phase: RemoteStreamPhase, message?: string) => void;
  onNoWindowYet?: () => void;
  onExit: (code: number | null, errMsg?: string) => void;
}): RemoteWorkerHandle {
  let realTargetDir = opts.gameDir;
  try {
    realTargetDir = fs.realpathSync(opts.gameDir);
  } catch {
    realTargetDir = opts.gameDir;
  }

  const matchDirs = Array.from(
    new Set([opts.gameDir, realTargetDir, ...(opts.extraMatchDirs || [])].filter(Boolean)),
  );
  const exeBases =
    opts.exeNames && opts.exeNames.length > 0
      ? opts.exeNames
      : listAllGameExeBases(opts.gameDir, opts.exePath);

  const script = buildWindowsCapturePowerShellScript(
    matchDirs,
    exeBases,
    opts.gameTitle || path.basename(opts.gameDir),
    opts.quality,
  );
  // Write script to a short temp .ps1 file (with UTF-8 BOM for PowerShell 5.1 CJK path safety)
  // rather than passing -EncodedCommand (~45KB base64), which hits Windows CreateProcess's 32KB ENAMETOOLONG limit.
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
      if (line === 'FAP_STATUS:no_window') {
        opts.onNoWindowYet?.();
      } else if (line.startsWith('FAP_STATUS:')) {
        const st = line.slice('FAP_STATUS:'.length).trim() as RemoteStreamPhase;
        if (st === 'waiting_window' || st === 'streaming') {
          opts.onStatus(st);
        }
      } else if (line.startsWith('FAP_ERR:')) {
        lastErr = line.slice('FAP_ERR:'.length).trim().slice(0, 260);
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
          child.stdin.write(`${encodeNativeWorkerCommandLine(cmd)}\n`);
        } catch {
          // ignore broken pipe on shutdown
        }
      }
    },
    kill() {
      try {
        if (child.stdin && !child.stdin.destroyed) {
          child.stdin.write('stop\n');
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
  detail: string;
  error: string;
  stopping: boolean;
  launchTriggered: boolean;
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
    toolsDir?: string;
    onLog?: (msg: string) => void;
    workerFactory?: RemoteWorkerFactory;
    platformOverride?: string;
  }) {
    this.toolsDir = opts.toolsDir || path.join(os.tmpdir(), 'faptool-tools');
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
        detail: supported ? '' : '目前主機非 Windows 環境',
        error: supported ? '' : '目前主機非 Windows 環境，遠端桌面串流需於 Windows 本機主機啟動遊戲視窗',
      };
    }

    const s = this.session;
    const elapsedSec = Math.max(0, Math.round((Date.now() - s.startedAt) / 1000));
    const computedDetail =
      s.phase === 'streaming'
        ? `即時串流中 (${s.latestFrame?.width || 0}×${s.latestFrame?.height || 0})`
        : s.detail ||
          (s.phase === 'waiting_window'
            ? `已啟動 ${s.exeName || '主機遊戲'}，正在等待遊戲視窗開啟 (${elapsedSec} 秒)...`
            : '');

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
      detail: computedDetail,
      error: s.error,
    };
  }

  async startSession(opts: {
    gameId: string;
    gameDir: string;
    engine: string;
    gameTitle?: string;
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

    // Reuse existing healthy running session for the same game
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

    // Stop any previous session first
    if (this.session) {
      this.stopSession(this.session.gameId, false);
    }

    const detectedExe = findPrimaryGameExe(resolvedDir);
    const exePath = detectedExe || path.join(resolvedDir, 'Game.exe');
    const exeName = path.basename(exePath);
    const exeBases = listAllGameExeBases(resolvedDir, exePath);
    const quality = clampStreamQuality(opts.quality);

    const extraMatchDirs: string[] = [];
    const localAppData = process.env.LOCALAPPDATA || '';
    if (localAppData) {
      extraMatchDirs.push(path.join(localAppData, 'FapTool', 'junctions'));
    }
    extraMatchDirs.push(path.resolve(this.toolsDir, 'junctions'));

    const sess: ActiveSession = {
      gameId: opts.gameId,
      gameDir: resolvedDir,
      engine: opts.engine,
      exeName,
      launchMethod: this.workerFactory ? 'mock_worker' : 'detect_or_launch',
      phase: 'waiting_window',
      quality,
      worker: null,
      latestFrame: null,
      seq: 0,
      startedAt: Date.now(),
      lastActivityAt: Date.now(),
      detail: `正在檢查主機是否已開啟 ${exeName} 或自動免轉區啟動...`,
      error: '',
      stopping: false,
      launchTriggered: false,
      waiters: new Set(),
    };
    this.session = sess;

    const triggerHostGameLaunchIfNeeded = () => {
      if (sess.launchTriggered || sess.stopping || this.session !== sess) return;
      if (this.workerFactory || opts.skipAutoLaunch || this.getPlatform() !== 'win32') return;
      sess.launchTriggered = true;
      sess.detail = `主機正在免轉區啟動 ${sess.exeName}，等待遊戲視窗開啟...`;
      void launchGameWithLocaleEmulator(resolvedDir, this.toolsDir, {
        autoInstall: true,
      })
        .then((launchRes) => {
          if (this.session !== sess || sess.stopping) return;
          sess.launchMethod = launchRes.mode;
          if (launchRes.exe_name) {
            sess.exeName = path.basename(launchRes.exe_name);
          }
          if (sess.phase !== 'streaming') {
            sess.detail = `已啟動 ${sess.exeName} (${launchRes.mode})，正在等待第一幀遊戲畫面...`;
          }
          this.onLog?.(`遠端串流已啟動主機遊戲：${sess.exeName} (${launchRes.mode})`);
        })
        .catch((err) => {
          if (this.session !== sess || sess.stopping) return;
          const msg = err instanceof Error ? err.message : String(err);
          sess.launchMethod = 'attach_existing';
          if (sess.phase !== 'streaming') {
            sess.detail = `自動啟動提示：${msg}（若您已在電腦手動開啟遊戲，將自動捕捉畫面）`;
          }
          this.onLog?.(`遠端串流嘗試附掛既有遊戲視窗（自動啟動提示：${msg}）`);
        });
    };

    const factory = this.workerFactory || createWindowsPowerShellWorker;
    sess.worker = factory({
      gameId: opts.gameId,
      gameDir: resolvedDir,
      exePath: detectedExe || exePath,
      exeNames: exeBases,
      extraMatchDirs,
      gameTitle: (opts.gameTitle || '').trim() || path.basename(resolvedDir),
      quality,
      onFrame: (width, height, jpeg) => {
        if (this.session !== sess || sess.stopping) return;
        sess.seq += 1;
        sess.phase = 'streaming';
        sess.error = '';
        sess.detail = `即時串流中 (${width}×${height})`;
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
        if (this.session !== sess || sess.stopping) return;
        sess.phase = phase;
        if (message) sess.error = message;
        this.notifyWaiters(sess);
      },
      onNoWindowYet: () => {
        triggerHostGameLaunchIfNeeded();
      },
      onExit: (code, errMsg) => {
        if (this.session !== sess) return;
        sess.worker = null;
        if (sess.stopping) {
          sess.phase = 'idle';
        } else {
          sess.phase = 'error';
          sess.error =
            errMsg ||
            `主機畫面擷取程序已結束（代碼 ${code ?? 0}），請確認主機遊戲未被防毒攔截後點擊「啟動／重新連線」`;
          this.onLog?.(`遠端串流工作程序結束：${sess.error}`);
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
    sess.stopping = true;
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
        if (this.session === sess && sess.latestFrame && sess.latestFrame.seq > afterSeq) {
          resolve(sess.latestFrame);
        } else {
          resolve(null);
        }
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
