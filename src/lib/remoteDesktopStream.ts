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
const CLIENT_LEAVE_GRACE_MS = 15_000;
const HEARTBEAT_TIMEOUT_MS = 45_000;
const REAPER_INTERVAL_MS = 3_000;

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
  launched_by_faptool: boolean;
  auto_close_on_leave: boolean;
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
  onBoundPid?: (pid: number) => void;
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

export function buildWindowsCapturePowerShellScript(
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
  [DllImport("user32.dll")] public static extern bool EnumChildWindows(IntPtr hWndParent, EnumWindowsProc lpEnumFunc, IntPtr lParam);
  [DllImport("user32.dll")] public static extern bool IsWindow(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern bool IsChild(IntPtr hWndParent, IntPtr hWnd);
  [DllImport("user32.dll")] public static extern IntPtr GetWindow(IntPtr hWnd, uint uCmd);
  [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr hWnd, int nCmdShow);
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern bool BringWindowToTop(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint pid);
  [DllImport("user32.dll")] public static extern bool AttachThreadInput(uint idAttach, uint idAttachTo, bool fAttach);
  [DllImport("user32.dll")] public static extern int GetWindowLong(IntPtr hWnd, int nIndex);
  [DllImport("user32.dll")] public static extern bool GetLayeredWindowAttributes(IntPtr hwnd, out uint crKey, out byte bAlpha, out uint dwFlags);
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
  [DllImport("user32.dll")] public static extern bool SetProcessDpiAwarenessContext(IntPtr dpiContext);
  [DllImport("user32.dll")] public static extern int GetSystemMetrics(int nIndex);
  [DllImport("user32.dll")] public static extern uint GetDpiForWindow(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern IntPtr GetWindowDpiAwarenessContext(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern int GetAwarenessFromDpiAwarenessContext(IntPtr dpiContext);
  [DllImport("dwmapi.dll")] public static extern int DwmGetWindowAttribute(IntPtr hwnd, int dwAttribute, out int pvAttribute, int cbAttribute);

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
  private static DateTime _lastVideoAutoFocusUtc = DateTime.MinValue;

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

  private static double QueryWindowDpiScale(IntPtr hWnd) {
    uint dpi = GetDpiForWindow(hWnd);
    if (dpi <= 96) return 1.0;
    IntPtr ctx = GetWindowDpiAwarenessContext(hWnd);
    int awareness = GetAwarenessFromDpiAwarenessContext(ctx);
    if (awareness == 0) return (double)dpi / 96.0;
    return 1.0;
  }

  private static double GetWindowUnawareScale(IntPtr hWnd) {
    try { return QueryWindowDpiScale(hWnd); } catch { return 1.0; }
  }

  private static bool IsPixelDark(Color c) {
    return c.R <= 5 && c.G <= 5 && c.B <= 5;
  }

  private static bool IsSubRectMostlyBlack(Bitmap bmp, int rw, int rh) {
    if (rw <= 8 || rh <= 8) return true;
    int nonBlack = 0;
    for (int gy = 1; gy <= 5; gy++) {
      int py = Math.Min(bmp.Height - 1, (rh * gy) / 6);
      for (int gx = 1; gx <= 5; gx++) {
        int px = Math.Min(bmp.Width - 1, (rw * gx) / 6);
        if (!IsPixelDark(bmp.GetPixel(px, py))) {
          nonBlack++;
          if (nonBlack >= 2) return false;
        }
      }
    }
    return true;
  }

  private static bool IsLDeadzoneDark(Bitmap bmp, int activeW, int activeH) {
    int w = bmp.Width;
    int h = bmp.Height;
    int startX = Math.Min(w - 1, activeW + 4);
    int startY = Math.Min(h - 1, activeH + 4);
    if (startX >= w - 2 || startY >= h - 2) return false;
    for (int i = 0; i < 8; i++) {
      int rx = startX + ((w - 2 - startX) * i) / 7;
      int ry = 2 + ((h - 5) * i) / 7;
      if (!IsPixelDark(bmp.GetPixel(rx, ry))) return false;
      int bx = 2 + ((w - 5) * i) / 7;
      int by = startY + ((h - 2 - startY) * i) / 7;
      if (!IsPixelDark(bmp.GetPixel(bx, by))) return false;
    }
    return true;
  }

  private static bool DetectTopLeftDpiClippedBounds(Bitmap bmp, double expectedScale, out int activeW, out int activeH) {
    int w = bmp.Width;
    int h = bmp.Height;
    activeW = w;
    activeH = h;
    if (w < 240 || h < 180) return false;

    // Fast exit: check right edge & bottom edge; if any edge pixel is lit, PrintWindow already filled the rect
    int[] edgeX = new int[] { w - 3, (w * 96) / 100 };
    int[] edgeY = new int[] { h - 3, (h * 96) / 100 };
    for (int i = 0; i < 12; i++) {
      int py = 4 + ((h - 9) * i) / 11;
      for (int k = 0; k < 2; k++) {
        if (!IsPixelDark(bmp.GetPixel(edgeX[k], py))) return false;
      }
      int px = 4 + ((w - 9) * i) / 11;
      for (int k = 0; k < 2; k++) {
        if (!IsPixelDark(bmp.GetPixel(px, edgeY[k]))) return false;
      }
    }

    if (expectedScale > 1.05) {
      int logW = (int)Math.Round(w / expectedScale);
      int logH = (int)Math.Round(h / expectedScale);
      if (logW >= 160 && logH >= 120 && logW <= (int)(w * 0.93) && logH <= (int)(h * 0.93)) {
        if (IsLDeadzoneDark(bmp, logW, logH) && !IsSubRectMostlyBlack(bmp, logW, logH)) {
          activeW = logW;
          activeH = logH;
          return true;
        }
      }
    }

    // Sparse scan fallback: locate exact top-left bright rectangle bounded by dark L-deadzone
    int maxX = -1;
    for (int r = 0; r < 18; r++) {
      int py = 4 + ((h - 9) * r) / 17;
      for (int x = w - 2; x > Math.Max(0, maxX); x -= 4) {
        if (!IsPixelDark(bmp.GetPixel(x, py))) {
          int rx = Math.Min(w - 2, x + 3);
          while (rx > maxX && IsPixelDark(bmp.GetPixel(rx, py))) rx--;
          if (rx > maxX) maxX = rx;
          break;
        }
      }
    }
    if (maxX < 159 || maxX >= (int)(w * 0.93)) return false;

    int maxY = -1;
    for (int c = 0; c < 18; c++) {
      int px = 4 + ((maxX - 4) * c) / 17;
      for (int y = h - 2; y > Math.Max(0, maxY); y -= 4) {
        if (!IsPixelDark(bmp.GetPixel(px, y))) {
          int ry = Math.Min(h - 2, y + 3);
          while (ry > maxY && IsPixelDark(bmp.GetPixel(px, ry))) ry--;
          if (ry > maxY) maxY = ry;
          break;
        }
      }
    }
    if (maxY < 119 || maxY >= (int)(h * 0.93)) return false;

    int candW = maxX + 1;
    int candH = maxY + 1;
    double fullRatio = (double)w / Math.Max(1, h);
    double subRatio = (double)candW / Math.Max(1, candH);
    if (Math.Abs(subRatio - fullRatio) / fullRatio > 0.14) return false;
    if (!IsLDeadzoneDark(bmp, candW, candH)) return false;

    double[] stdScales = new double[] { 1.25, 1.5, 1.75, 2.0, 2.25, 2.5, 3.0 };
    for (int s = 0; s < stdScales.Length; s++) {
      int sw = (int)Math.Round(w / stdScales[s]);
      int sh = (int)Math.Round(h / stdScales[s]);
      if (candW <= sw + 4 && candH <= sh + 4 && candW >= (int)(sw * 0.86) && candH >= (int)(sh * 0.86)) {
        if (IsLDeadzoneDark(bmp, sw, sh)) {
          activeW = sw;
          activeH = sh;
          return true;
        }
      }
    }

    activeW = candW;
    activeH = candH;
    return true;
  }

  private static bool IsWindowCloaked(IntPtr hWnd) {
    try {
      int cloaked = 0;
      int hr = DwmGetWindowAttribute(hWnd, 14, out cloaked, 4); // DWMWA_CLOAKED
      return hr == 0 && cloaked != 0;
    } catch {
      return false;
    }
  }

  private static bool IsWindowUnobstructedOnScreen(IntPtr hWnd, POINT tl, int cw, int ch) {
    if (!IsWindowVisible(hWnd) || IsIconic(hWnd)) return false;
    int vx = GetSystemMetrics(76);
    int vy = GetSystemMetrics(77);
    int vw = GetSystemMetrics(78);
    int vh = GetSystemMetrics(79);
    if (vw <= 0 || vh <= 0) {
      vx = 0; vy = 0; vw = GetSystemMetrics(0); vh = GetSystemMetrics(1);
    }
    int sx = Math.Max(vx, tl.X);
    int sy = Math.Max(vy, tl.Y);
    int ex = Math.Min(vx + vw, tl.X + cw);
    int ey = Math.Min(vy + vh, tl.Y + ch);
    int visW = ex - sx;
    int visH = ey - sy;
    if (visW <= 16 || visH <= 16) return false;
    // Require at least 90% of client area to be within the visible virtual screen
    if ((long)visW * visH * 100L < (long)cw * ch * 90L) return false;

    uint targetPid = 0;
    GetWindowThreadProcessId(hWnd, out targetPid);
    int pad = 8;
    int cLeft = tl.X + pad;
    int cTop = tl.Y + pad;
    int cRight = tl.X + cw - pad;
    int cBottom = tl.Y + ch - pad;
    if (cRight <= cLeft || cBottom <= cTop) return true;

    IntPtr cur = GetWindow(hWnd, 3); // GW_HWNDPREV (walk upward in Z-order)
    int guard = 0;
    while (cur != IntPtr.Zero && guard++ < 160) {
      if (IsWindowVisible(cur) && !IsIconic(cur) && !IsWindowCloaked(cur)) {
        uint curPid = 0;
        GetWindowThreadProcessId(cur, out curPid);
        // Same-PID or owned popup/DirectShow video overlay windows belong to the game itself
        if (curPid != targetPid && GetWindow(cur, 4) != hWnd) {
          int exStyle = GetWindowLong(cur, -20);
          bool isClickThroughLayered = (exStyle & 0x00080000) != 0 && (exStyle & 0x00000020) != 0;
          if (!isClickThroughLayered) {
            bool isInvisibleAlpha = false;
            if ((exStyle & 0x00080000) != 0) {
              uint crKey = 0;
              byte alpha = 255;
              uint lFlags = 0;
              if (GetLayeredWindowAttributes(cur, out crKey, out alpha, out lFlags) && (lFlags & 2) != 0 && alpha < 20) {
                isInvisibleAlpha = true;
              }
            }
            if (!isInvisibleAlpha) {
              RECT r;
              if (GetWindowRect(cur, out r)) {
                int rw = r.Right - r.Left;
                int rh = r.Bottom - r.Top;
                if (rw > 4 && rh > 4) {
                  int ix1 = Math.Max(cLeft, r.Left);
                  int iy1 = Math.Max(cTop, r.Top);
                  int ix2 = Math.Min(cRight, r.Right);
                  int iy2 = Math.Min(cBottom, r.Bottom);
                  if (ix2 > ix1 && iy2 > iy1) {
                    return false;
                  }
                }
              }
            }
          }
        }
      }
      cur = GetWindow(cur, 3);
    }
    return true;
  }

  private static bool CanUseForegroundScreenCapture(IntPtr hWnd, POINT tl, int cw, int ch) {
    IntPtr fg = GetForegroundWindow();
    if (fg != hWnd && !IsChild(hWnd, fg)) {
      uint fgPid = 0, targetPid = 0;
      if (fg != IntPtr.Zero) GetWindowThreadProcessId(fg, out fgPid);
      GetWindowThreadProcessId(hWnd, out targetPid);
      if (fgPid == 0 || fgPid != targetPid) return false;
    }
    return IsWindowUnobstructedOnScreen(hWnd, tl, cw, ch);
  }

  private static bool HasVisibleVideoChildWindow(IntPtr hWnd, int cw, int ch) {
    bool found = false;
    long minArea = Math.Max(16000L, ((long)cw * ch) / 5L);
    try {
      EnumChildWindows(hWnd, (child, lParam) => {
        if (!IsWindowVisible(child)) return true;
        RECT r;
        if (!GetWindowRect(child, out r)) return true;
        long w = r.Right - r.Left;
        long h = r.Bottom - r.Top;
        string cls = GetWinClass(child).ToLowerInvariant();
        if (cls.Contains("video") || cls.Contains("movie") || cls.Contains("quartz") || cls.Contains("evr") || cls.Contains("vmr") || cls.Contains("d3d") || cls.Contains("directshow") || (w * h >= minArea)) {
          found = true;
          return false;
        }
        return true;
      }, IntPtr.Zero);
    } catch {}
    return found;
  }

  // Detects the exact ADV animation black-screen signature under PrintWindow:
  // DirectShow / VMR / EVR / Direct3D video area (upper/center stage) comes back pure black
  // while the GDI/Direct2D dialogue box & text at the bottom are still rendered brightly.
  private static bool IsVideoStageBlackWithUi(Bitmap bmp) {
    int w = bmp.Width;
    int h = bmp.Height;
    if (w < 160 || h < 120) return false;
    int stageTotal = 0;
    int stageDark = 0;
    for (int gy = 0; gy < 6; gy++) {
      int py = (h * (8 + gy * 11)) / 100; // 8%..63% vertical (main CG/video viewport above text box)
      for (int gx = 0; gx < 6; gx++) {
        int px = (w * (10 + gx * 16)) / 100; // 10%..90% horizontal
        stageTotal++;
        if (IsPixelDark(bmp.GetPixel(px, py))) stageDark++;
      }
    }
    if (stageTotal == 0 || stageDark * 100 < stageTotal * 92) return false;

    int uiBright = 0;
    for (int gy = 0; gy < 4; gy++) {
      int py = (h * (72 + gy * 7)) / 100; // 72%..93% vertical (dialogue box & ADV UI bar)
      for (int gx = 0; gx < 8; gx++) {
        int px = (w * (8 + gx * 12)) / 100;
        if (!IsPixelDark(bmp.GetPixel(px, py))) {
          uiBright++;
          if (uiBright >= 3) return true;
        }
      }
    }
    return false;
  }

  private static bool TryCopyClientFromScreen(Bitmap clientBmp, POINT tl, int cw, int ch) {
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
          cg.CopyFromScreen(sx, sy, dx, dy, new Size(copyW, copyH), CopyPixelOperation.SourceCopy | CopyPixelOperation.CaptureBlt);
        }
        return true;
      }
    } catch {}
    return false;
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
    double dpiScale = GetWindowUnawareScale(hWnd);

    Bitmap dpiCropBmp = null;
    using (var clientBmp = new Bitmap(cw, ch, PixelFormat.Format24bppRgb)) {
      bool copied = false;

      // Primary path for ALL ADV engines (KiriKiri krmovie/VMR/EVR, Artemis DirectShow/D3D, Ren'Py, WOLF RPG):
      // Whenever the game window is visible & unobstructed on desktop, capture directly from the DWM-composited
      // framebuffer with CaptureBlt so hardware video overlays, child video HWNDs, and layered text boxes all
      // appear intact (PrintWindow renders DirectShow/VMR/EVR/D3D video layers as pure black behind normal text).
      if (IsWindowUnobstructedOnScreen(hWnd, tl, cw, ch)) {
        if (TryCopyClientFromScreen(clientBmp, tl, cw, ch) && !IsMostlyBlack(clientBmp)) {
          copied = true;
        }
      }

      if (!copied) {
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

              // If PrintWindow returned a black animation/video stage (while bottom dialogue text is bright)
              // or the game hosts a DirectShow/VMR child video HWND, bring the window cleanly to foreground
              // (throttled) and capture the live DWM composited video frame via CopyFromScreen + CaptureBlt.
              bool blackVideoStage = copied && (IsVideoStageBlackWithUi(clientBmp) || HasVisibleVideoChildWindow(hWnd, cw, ch));
              if (blackVideoStage) {
                if (!IsWindowUnobstructedOnScreen(hWnd, tl, cw, ch) && (DateTime.UtcNow - _lastVideoAutoFocusUtc).TotalMilliseconds >= 2500) {
                  _lastVideoAutoFocusUtc = DateTime.UtcNow;
                  FocusWindow(hWnd);
                  Thread.Sleep(25);
                  ClientToScreen(hWnd, ref tl);
                }
                if (IsWindowUnobstructedOnScreen(hWnd, tl, cw, ch)) {
                  copied = false;
                }
              }

              int activeW, activeH;
              if (copied && DetectTopLeftDpiClippedBounds(clientBmp, dpiScale, out activeW, out activeH)) {
                // PrintWindow rendered a DPI-unaware window at 1x into the top-left corner of a 2x/1.5x buffer
                // (shrinking content & clipping titlebar). Prefer DWM CopyFromScreen when unobstructed,
                // otherwise crop fullBmp with DPI-unscaled border/client offsets.
                if (CanUseForegroundScreenCapture(hWnd, tl, cw, ch)) {
                  copied = false;
                } else {
                  double usedScale = dpiScale > 1.05 ? dpiScale : ((double)cw / Math.Max(1, activeW));
                  int lcx = Math.Max(0, (int)Math.Round(cropX / usedScale));
                  int lcy = Math.Max(0, (int)Math.Round(cropY / usedScale));
                  int lcw = Math.Max(64, Math.Min(ww - lcx, (int)Math.Round(cw / usedScale)));
                  int lch = Math.Max(64, Math.Min(wh - lcy, (int)Math.Round(ch / usedScale)));
                  dpiCropBmp = new Bitmap(lcw, lch, PixelFormat.Format24bppRgb);
                  using (var dcg = Graphics.FromImage(dpiCropBmp)) {
                    dcg.DrawImage(fullBmp, new Rectangle(0, 0, lcw, lch), new Rectangle(lcx, lcy, lcw, lch), GraphicsUnit.Pixel);
                  }
                }
              }
            }
          }
        } catch {}
      }

      if (!copied) {
        if (dpiCropBmp != null) { dpiCropBmp.Dispose(); dpiCropBmp = null; }
        copied = TryCopyClientFromScreen(clientBmp, tl, cw, ch);
      }

      if (!copied) {
        if (dpiCropBmp != null) dpiCropBmp.Dispose();
        return null;
      }

      Bitmap srcBmp = dpiCropBmp != null ? dpiCropBmp : clientBmp;
      int srcW = srcBmp.Width;
      int srcH = srcBmp.Height;
      int tw = srcW;
      int th = srcH;
      if (maxWidth > 0 && srcW > maxWidth) {
        tw = maxWidth;
        th = Math.Max(64, (int)Math.Round((double)srcH * maxWidth / srcW));
      }
      outW = tw;
      outH = th;
      Bitmap encodeSrc = srcBmp;
      Bitmap resized = null;
      try {
        if (tw != srcW || th != srcH) {
          resized = new Bitmap(tw, th, PixelFormat.Format24bppRgb);
          using (var rg = Graphics.FromImage(resized)) {
            rg.InterpolationMode = InterpolationMode.Bilinear;
            rg.DrawImage(srcBmp, 0, 0, tw, th);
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
        if (dpiCropBmp != null) dpiCropBmp.Dispose();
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

  private static void TerminateProcessTreeByPid(uint rootPid) {
    if (rootPid == 0) return;
    try {
      var psi = new ProcessStartInfo("taskkill.exe", "/PID " + rootPid.ToString() + " /T /F");
      psi.UseShellExecute = false;
      psi.CreateNoWindow = true;
      psi.WindowStyle = ProcessWindowStyle.Hidden;
      using (var tk = Process.Start(psi)) {
        if (tk != null) tk.WaitForExit(2500);
      }
    } catch {}
    try {
      using (var proc = Process.GetProcessById((int)rootPid)) {
        if (!proc.HasExited) proc.Kill();
      }
    } catch {}
  }

  public static void CloseWindow(IntPtr hWnd, uint fallbackPid) {
    uint pid = fallbackPid;
    if (hWnd != IntPtr.Zero && IsWindow(hWnd)) {
      uint winPid = 0;
      GetWindowThreadProcessId(hWnd, out winPid);
      if (winPid != 0) pid = winPid;
      // Stage 1: Polite WM_CLOSE so the game can flush system/CG saves cleanly
      PostMessage(hWnd, 0x0010, IntPtr.Zero, IntPtr.Zero);
      if (pid != 0) {
        int waited = 0;
        while (waited < 2400) {
          Thread.Sleep(120);
          waited += 120;
          try {
            using (var proc = Process.GetProcessById((int)pid)) {
              if (proc.HasExited) return;
            }
          } catch {
            return; // Process already exited
          }
        }
      }
    }
    // Stage 2: Still alive (e.g. stuck on "Are you sure you want to exit?" modal or unresponsive) -> force terminate process tree
    if (pid != 0) {
      TerminateProcessTreeByPid(pid);
    }
  }

  private static void CleanupOrphanGameProcesses(string[] normDirs, HashSet<string> exeSet) {
    if ((normDirs == null || normDirs.Length == 0) && (exeSet == null || exeSet.Count == 0)) return;
    int selfPid = Process.GetCurrentProcess().Id;
    int killed = 0;
    try {
      var procs = Process.GetProcesses();
      for (int i = 0; i < procs.Length; i++) {
        var p = procs[i];
        try {
          if (p.Id == selfPid || p.Id <= 4) continue;
          string pName = (p.ProcessName ?? "").Trim().ToLowerInvariant();
          if (IsExcludedProcName(pName)) continue;
          string img = GetProcessImagePath(p.Id).ToLowerInvariant();
          bool pathMatch = false;
          if (!string.IsNullOrEmpty(img) && normDirs != null) {
            for (int d = 0; d < normDirs.Length; d++) {
              string nd = normDirs[d];
              if (!string.IsNullOrEmpty(nd) && img.StartsWith(nd)) { pathMatch = true; break; }
            }
          }
          bool exeMatch = (exeSet != null && exeSet.Contains(pName));
          if (!pathMatch && !(exeMatch && string.IsNullOrEmpty(img))) continue;
          TerminateProcessTreeByPid((uint)p.Id);
          killed++;
        } catch {} finally {
          try { p.Dispose(); } catch {}
        }
      }
    } catch {}
    if (killed > 0) {
      Thread.Sleep(350);
    }
  }

  public static void RunLoop(string dirsPipe, string exesPipe, string titleHint, int fps, int quality, int maxWidth) {
    try { SetProcessDpiAwarenessContext(new IntPtr(-4)); } catch { try { SetProcessDPIAware(); } catch {} }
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

    uint lastKnownPid = 0;
    IntPtr hWnd = FindGameWindow(normDirs, exeSet, normHint);
    if (hWnd == IntPtr.Zero) {
      // Self-heal: terminate any headless/zombie process left behind from a prior single-instance run before launching
      CleanupOrphanGameProcesses(normDirs, exeSet);
      Console.Error.WriteLine("FAP_STATUS:no_window");
      Console.Error.WriteLine("FAP_STATUS:waiting_window");
    } else {
      uint initPid = 0;
      GetWindowThreadProcessId(hWnd, out initPid);
      if (initPid != 0) {
        lastKnownPid = initPid;
        Console.Error.WriteLine("FAP_PID:" + initPid.ToString());
      }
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
          if (tp == "close_game") {
            CloseWindow(hWnd, lastKnownPid);
            if (hWnd == IntPtr.Zero && lastKnownPid == 0) {
              CleanupOrphanGameProcesses(normDirs, exeSet);
            }
            running = false;
            break;
          }
          if (tp == "set_quality" && parts.Length >= 4) {
            int nFps, nQ, nMw;
            if (int.TryParse(parts[1], out nFps)) fps = Math.Max(4, Math.Min(30, nFps));
            if (int.TryParse(parts[2], out nQ)) quality = Math.Max(30, Math.Min(92, nQ));
            if (int.TryParse(parts[3], out nMw)) maxWidth = Math.Max(480, Math.Min(1600, nMw));
            continue;
          }
          if (hWnd != IntPtr.Zero) {
            if (tp == "focus") { FocusWindow(hWnd); }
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
          uint candPid = 0;
          GetWindowThreadProcessId(hWnd, out candPid);
          if (candPid != 0 && candPid != lastKnownPid) {
            lastKnownPid = candPid;
            Console.Error.WriteLine("FAP_PID:" + candPid.ToString());
          }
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
  onBoundPid?: (pid: number) => void;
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
      } else if (line.startsWith('FAP_PID:')) {
        const pidNum = Number.parseInt(line.slice('FAP_PID:'.length).trim(), 10);
        if (Number.isFinite(pidNum) && pidNum > 0) {
          opts.onBoundPid?.(pidNum);
        }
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
      // Allow up to 3.2s when close_game is performing two-stage WM_CLOSE -> taskkill cleanup
      setTimeout(() => {
        try {
          if (child.exitCode === null) child.kill('SIGTERM');
        } catch {
          // ignore
        }
        cleanupScriptFile();
      }, 3200);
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
  lastClientHeartbeatAt: number;
  clientLeftAt: number;
  launchedByFapTool: boolean;
  autoCloseOnLeave: boolean;
  boundPid: number;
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
  private readonly leaveGraceMs: number;
  private readonly heartbeatTimeoutMs: number;
  private session: ActiveSession | null = null;
  private idleTimer: ReturnType<typeof setInterval> | null = null;

  constructor(opts: {
    toolsDir?: string;
    onLog?: (msg: string) => void;
    workerFactory?: RemoteWorkerFactory;
    platformOverride?: string;
    leaveGraceMs?: number;
    heartbeatTimeoutMs?: number;
    reaperIntervalMs?: number;
  }) {
    this.toolsDir = opts.toolsDir || path.join(os.tmpdir(), 'faptool-tools');
    this.onLog = opts.onLog;
    this.workerFactory = opts.workerFactory;
    this.platformOverride = opts.platformOverride;
    this.leaveGraceMs = Math.max(50, Number(opts.leaveGraceMs ?? CLIENT_LEAVE_GRACE_MS));
    this.heartbeatTimeoutMs = Math.max(100, Number(opts.heartbeatTimeoutMs ?? HEARTBEAT_TIMEOUT_MS));
    const reaperMs = Math.max(25, Number(opts.reaperIntervalMs ?? REAPER_INTERVAL_MS));

    this.idleTimer = setInterval(() => {
      const sess = this.session;
      if (!sess || sess.stopping) return;
      const now = Date.now();
      if (sess.clientLeftAt > 0 && now - sess.clientLeftAt >= this.leaveGraceMs) {
        const shouldCloseGame = sess.launchedByFapTool && sess.autoCloseOnLeave;
        this.onLog?.(
          shouldCloseGame
            ? `手機／遠端頁面已離開且寬限期內未重連，自動結束串流並關閉主機遊戲：${sess.exeName || sess.gameId}`
            : `手機／遠端頁面已離開，自動停止遠端串流：${sess.gameId}`,
        );
        this.stopSession(sess.gameId, shouldCloseGame);
        return;
      }
      if (sess.launchedByFapTool && sess.autoCloseOnLeave && now - sess.lastClientHeartbeatAt >= this.heartbeatTimeoutMs) {
        this.onLog?.(
          `遠端裝置已中斷連線逾時，自動結束串流並關閉主機遊戲：${sess.exeName || sess.gameId}`,
        );
        this.stopSession(sess.gameId, true);
        return;
      }
      if (now - sess.lastActivityAt > IDLE_STOP_MS) {
        this.onLog?.(`遠端桌面串流已閒置超過 15 分鐘，自動停止畫面擷取：${sess.gameId}`);
        this.stopSession(sess.gameId, false);
      }
    }, reaperMs);
    this.idleTimer.unref?.();
  }

  private getPlatform(): string {
    return this.platformOverride || process.platform;
  }

  private isSupportedHost(): boolean {
    return Boolean(this.workerFactory) || this.getPlatform() === 'win32';
  }

  private touchClientHeartbeat(sess: ActiveSession): void {
    const now = Date.now();
    sess.lastActivityAt = now;
    sess.lastClientHeartbeatAt = now;
    if (sess.clientLeftAt > 0) {
      sess.clientLeftAt = 0;
    }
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

  getStatus(gameId: string, engine = '', opts?: { isClientHeartbeat?: boolean }): RemoteStreamStatus {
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
        launched_by_faptool: false,
        auto_close_on_leave: true,
        detail: supported ? '' : '目前主機非 Windows 環境',
        error: supported ? '' : '目前主機非 Windows 環境，遠端桌面串流需於 Windows 本機主機啟動遊戲視窗',
      };
    }

    const s = this.session;
    if (opts?.isClientHeartbeat) {
      this.touchClientHeartbeat(s);
    }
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
      launched_by_faptool: s.launchedByFapTool,
      auto_close_on_leave: s.autoCloseOnLeave,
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
    forceRestart?: boolean;
    autoCloseOnLeave?: boolean;
  }): Promise<RemoteStreamStatus> {
    const resolvedDir = path.resolve(opts.gameDir);
    if (!fs.existsSync(resolvedDir) || !fs.statSync(resolvedDir).isDirectory()) {
      throw new Error(`找不到遊戲目錄：${resolvedDir}`);
    }

    if (!this.isSupportedHost()) {
      return this.getStatus(opts.gameId, opts.engine);
    }

    // Reuse existing healthy running session for the same game unless forceRestart requested
    if (
      !opts.forceRestart &&
      this.session &&
      this.session.gameId === opts.gameId &&
      this.session.worker &&
      (this.session.phase === 'launching' ||
        this.session.phase === 'waiting_window' ||
        this.session.phase === 'streaming')
    ) {
      this.touchClientHeartbeat(this.session);
      if (opts.autoCloseOnLeave !== undefined) {
        this.session.autoCloseOnLeave = Boolean(opts.autoCloseOnLeave);
      }
      if (opts.quality) {
        this.updateQuality(opts.gameId, opts.quality);
      }
      return this.getStatus(opts.gameId, opts.engine);
    }

    // Stop any previous session first; close host game cleanly on forceRestart or when switching games launched by FapTool
    if (this.session) {
      const shouldClosePrev = Boolean(
        opts.forceRestart ||
          (this.session.gameId !== opts.gameId &&
            this.session.launchedByFapTool &&
            this.session.autoCloseOnLeave),
      );
      this.stopSession(this.session.gameId, shouldClosePrev);
      if (shouldClosePrev && !this.workerFactory) {
        await new Promise((r) => setTimeout(r, 450));
      }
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

    const now = Date.now();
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
      startedAt: now,
      lastActivityAt: now,
      lastClientHeartbeatAt: now,
      clientLeftAt: 0,
      launchedByFapTool: false,
      autoCloseOnLeave: opts.autoCloseOnLeave !== false,
      boundPid: 0,
      detail: `正在檢查主機是否已開啟 ${exeName} 或自動免轉區啟動...`,
      error: '',
      stopping: false,
      launchTriggered: false,
      waiters: new Set(),
    };
    this.session = sess;

    const triggerHostGameLaunchIfNeeded = () => {
      if (sess.launchTriggered || sess.stopping || this.session !== sess) return;
      sess.launchTriggered = true;
      sess.launchedByFapTool = true;
      if (this.workerFactory || opts.skipAutoLaunch || this.getPlatform() !== 'win32') return;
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
      onBoundPid: (pid) => {
        if (this.session !== sess || sess.stopping) return;
        sess.boundPid = pid;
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

  markClientLeave(gameId: string): RemoteStreamStatus {
    if (!this.session || this.session.gameId !== gameId || this.session.stopping) {
      return this.getStatus(gameId);
    }
    if (this.session.clientLeftAt === 0) {
      this.session.clientLeftAt = Date.now();
    }
    return this.getStatus(gameId);
  }

  setAutoCloseOnLeave(gameId: string, enabled: boolean): RemoteStreamStatus {
    if (!this.session || this.session.gameId !== gameId) {
      return this.getStatus(gameId);
    }
    this.session.autoCloseOnLeave = Boolean(enabled);
    this.touchClientHeartbeat(this.session);
    return this.getStatus(gameId);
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
    this.touchClientHeartbeat(this.session);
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
    this.touchClientHeartbeat(this.session);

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
    this.touchClientHeartbeat(this.session);
    return this.session.latestFrame;
  }

  async waitForNextFrame(
    gameId: string,
    afterSeq = 0,
    timeoutMs = 3500,
  ): Promise<RemoteFramePacket | null> {
    if (!this.session || this.session.gameId !== gameId) return null;
    const sess = this.session;
    this.touchClientHeartbeat(sess);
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
    const shouldCloseGame = Boolean(this.session?.launchedByFapTool && this.session?.autoCloseOnLeave);
    this.stopSession(undefined, shouldCloseGame);
  }
}
