using System;
using System.Diagnostics;
using System.Drawing;
using System.IO;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading;
using System.Windows.Forms;
using Microsoft.Win32;

namespace FapToolLauncher
{
    internal static class Program
    {
        private const string MutexName = "Local\\FapTool_SingleInstance_v2";
        private const string RunRegPath = @"Software\Microsoft\Windows\CurrentVersion\Run";
        private const string RunValueName = "FapTool";

        [STAThread]
        private static void Main(string[] args)
        {
            bool startBackground = false;
            foreach (string a in args)
            {
                if (string.Equals(a, "--background", StringComparison.OrdinalIgnoreCase) ||
                    string.Equals(a, "--minimized", StringComparison.OrdinalIgnoreCase))
                {
                    startBackground = true;
                }
            }

            bool createdNew;
            using (Mutex mutex = new Mutex(true, MutexName, out createdNew))
            {
                if (!createdNew)
                {
                    // Another instance is already running -> open Workbench directly
                    OpenAppWindowOrBrowser("http://127.0.0.1:3000/");
                    return;
                }

                Application.EnableVisualStyles();
                Application.SetCompatibleTextRenderingDefault(false);
                Application.Run(new FapToolTrayContext(startBackground));
            }
        }

        internal static void OpenUrl(string url)
        {
            try
            {
                Process.Start(new ProcessStartInfo
                {
                    FileName = url,
                    UseShellExecute = true
                });
            }
            catch
            {
                // ignore shell errors
            }
        }

        internal static void OpenAppWindowOrBrowser(string url)
        {
            string[] candidates = new[]
            {
                Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.ProgramFilesX86), @"Microsoft\Edge\Application\msedge.exe"),
                Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.ProgramFiles), @"Microsoft\Edge\Application\msedge.exe"),
                Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.ProgramFiles), @"Google\Chrome\Application\chrome.exe"),
                Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.ProgramFilesX86), @"Google\Chrome\Application\chrome.exe"),
                Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), @"Google\Chrome\Application\chrome.exe")
            };

            foreach (string browserExe in candidates)
            {
                if (File.Exists(browserExe))
                {
                    try
                    {
                        Process.Start(new ProcessStartInfo
                        {
                            FileName = browserExe,
                            Arguments = "--app=\"" + url + "\"",
                            UseShellExecute = false
                        });
                        return;
                    }
                    catch
                    {
                        // fall through to default browser
                    }
                }
            }
            OpenUrl(url);
        }

        internal static bool IsAutoStartEnabled()
        {
            try
            {
                using (RegistryKey key = Registry.CurrentUser.OpenSubKey(RunRegPath, false))
                {
                    if (key == null) return false;
                    object val = key.GetValue(RunValueName);
                    return val != null && !string.IsNullOrWhiteSpace(val.ToString());
                }
            }
            catch
            {
                return false;
            }
        }

        internal static void SetAutoStart(bool enable)
        {
            try
            {
                using (RegistryKey key = Registry.CurrentUser.OpenSubKey(RunRegPath, true))
                {
                    if (key == null) return;
                    if (enable)
                    {
                        string exePath = Application.ExecutablePath;
                        key.SetValue(RunValueName, "\"" + exePath + "\" --background");
                    }
                    else
                    {
                        key.DeleteValue(RunValueName, false);
                    }
                }
            }
            catch
            {
                // ignore registry write failures
            }
        }
    }

    internal sealed class FapToolTrayContext : ApplicationContext
    {
        private const int ExitCodeCoreRestart = 42;
        private const int ExitCodeFullPortableSwap = 43;

        private readonly string _installRoot;
        private readonly bool _startBackground;
        private readonly NotifyIcon _trayIcon;
        private readonly ToolStripMenuItem _statusItem;
        private readonly ToolStripMenuItem _autoStartItem;
        private readonly ToolStripMenuItem _checkUpdateItem;

        private Process _nodeProc;
        private int _activePort = 3000;
        private string _dataDir = "";
        private bool _openedBrowserOnce = false;
        private bool _exiting = false;
        private bool _updateBalloonPending = false;

        private static readonly Regex ReadyRegex = new Regex(
            @"FAPTOOL_READY\s+port=(\d+)\s+mode=(\S+)\s+data=(.+)$",
            RegexOptions.Compiled
        );

        private static readonly Regex UpdateAvailableRegex = new Regex(
            @"FAPTOOL_UPDATE_AVAILABLE\s+version=(\S+)\s+track=(\S+)",
            RegexOptions.Compiled
        );

        public FapToolTrayContext(bool startBackground)
        {
            _startBackground = startBackground;
            _installRoot = AppDomain.CurrentDomain.BaseDirectory.TrimEnd('\\');
            // Portable-only architecture: store user data inside ./data alongside FapTool.exe
            _dataDir = Path.Combine(_installRoot, "data");
            EnsurePortableMarker();

            _statusItem = new ToolStripMenuItem("背景伺服器啟動中...") { Enabled = false };
            _checkUpdateItem = new ToolStripMenuItem("檢查私人更新...", null, (s, e) => Program.OpenAppWindowOrBrowser(GetWorkbenchUrl() + "#update"));
            _autoStartItem = new ToolStripMenuItem("開機自動背景啟動")
            {
                CheckOnClick = true,
                Checked = Program.IsAutoStartEnabled()
            };
            _autoStartItem.Click += (s, e) => Program.SetAutoStart(_autoStartItem.Checked);

            ContextMenuStrip menu = new ContextMenuStrip();
            menu.Items.Add(_statusItem);
            menu.Items.Add(new ToolStripSeparator());
            menu.Items.Add("開啟 FapTool 工作台（獨立視窗）", null, (s, e) => Program.OpenAppWindowOrBrowser(GetWorkbenchUrl()));
            menu.Items.Add("以預設瀏覽器開啟工作台", null, (s, e) => Program.OpenUrl(GetWorkbenchUrl()));
            menu.Items.Add(_checkUpdateItem);
            menu.Items.Add(new ToolStripSeparator());
            menu.Items.Add("開啟遠端書庫入口 (/lan/)", null, (s, e) => Program.OpenUrl(GetWorkbenchUrl() + "lan/"));
            menu.Items.Add("開啟資料資料夾 (./data)", null, (s, e) => OpenDataFolder());
            menu.Items.Add(new ToolStripSeparator());
            menu.Items.Add(_autoStartItem);
            menu.Items.Add("重新啟動背景伺服器", null, (s, e) => RestartServer());
            menu.Items.Add(new ToolStripSeparator());
            menu.Items.Add("結束 FapTool", null, (s, e) => ExitAll());

            _trayIcon = new NotifyIcon
            {
                Icon = LoadTrayIcon(),
                Text = "FapTool 隨身版（背景無畫面伺服）",
                ContextMenuStrip = menu,
                Visible = true
            };
            _trayIcon.DoubleClick += (s, e) => Program.OpenAppWindowOrBrowser(GetWorkbenchUrl());
            _trayIcon.BalloonTipClicked += (s, e) =>
            {
                if (_updateBalloonPending)
                {
                    _updateBalloonPending = false;
                    Program.OpenAppWindowOrBrowser(GetWorkbenchUrl() + "#update");
                }
                else
                {
                    Program.OpenAppWindowOrBrowser(GetWorkbenchUrl());
                }
            };

            StartServer();
        }

        private Icon LoadTrayIcon()
        {
            try
            {
                Icon extracted = Icon.ExtractAssociatedIcon(Application.ExecutablePath);
                if (extracted != null) return extracted;
            }
            catch
            {
                // fallback below
            }
            return SystemIcons.Application;
        }

        private string GetWorkbenchUrl()
        {
            return "http://127.0.0.1:" + _activePort + "/";
        }

        private void RunOnUiThread(Action action)
        {
            if (_trayIcon.ContextMenuStrip != null && _trayIcon.ContextMenuStrip.InvokeRequired)
            {
                _trayIcon.ContextMenuStrip.BeginInvoke(action);
            }
            else
            {
                action();
            }
        }

        private void EnsurePortableMarker()
        {
            try
            {
                string flagPath = Path.Combine(_installRoot, "portable.flag");
                if (!File.Exists(flagPath))
                {
                    File.WriteAllText(flagPath, "Portable mode enabled: user data is stored in ./data", new UTF8Encoding(false));
                }
            }
            catch
            {
                // ignore if install root is temporarily read-only
            }
        }

        private void OpenDataFolder()
        {
            try
            {
                Directory.CreateDirectory(_dataDir);
                Process.Start(new ProcessStartInfo
                {
                    FileName = _dataDir,
                    UseShellExecute = true
                });
            }
            catch
            {
                // ignore
            }
        }

        private void StartServer()
        {
            string nodeExe = Path.Combine(_installRoot, "node", "node.exe");
            if (!File.Exists(nodeExe))
            {
                nodeExe = "node.exe";
            }

            string serverJs = Path.Combine(_installRoot, "app", "server.cjs");
            if (!File.Exists(serverJs))
            {
                MessageBox.Show(
                    "找不到主程式檔案：\n" + serverJs + "\n\n請確認隨身版檔案是否完整。",
                    "FapTool 啟動失敗",
                    MessageBoxButtons.OK,
                    MessageBoxIcon.Error
                );
                ExitAll();
                return;
            }

            ProcessStartInfo psi = new ProcessStartInfo
            {
                FileName = nodeExe,
                Arguments = "\"" + serverJs + "\"",
                // CRITICAL: Keep WorkingDirectory at _installRoot (NOT _installRoot\app) so
                // Windows does NOT lock the `app` directory with EBUSY during Track 1 hot-updates.
                WorkingDirectory = _installRoot,
                UseShellExecute = false,
                CreateNoWindow = true,
                WindowStyle = ProcessWindowStyle.Hidden,
                RedirectStandardOutput = true,
                RedirectStandardError = true
            };
            psi.EnvironmentVariables["FAPTOOL_PACKAGED"] = "1";
            psi.EnvironmentVariables["FAPTOOL_PORTABLE"] = "1";
            psi.EnvironmentVariables["FAPTOOL_AUTO_PORT"] = "1";
            psi.EnvironmentVariables["PORT"] = "3000";
            psi.EnvironmentVariables["HOST"] = "0.0.0.0";

            try
            {
                Process proc = new Process { StartInfo = psi, EnableRaisingEvents = true };
                proc.OutputDataReceived += (s, e) =>
                {
                    if (string.IsNullOrEmpty(e.Data)) return;
                    Match readyMatch = ReadyRegex.Match(e.Data);
                    if (readyMatch.Success)
                    {
                        int parsedPort;
                        if (int.TryParse(readyMatch.Groups[1].Value, out parsedPort))
                        {
                            _activePort = parsedPort;
                        }
                        string parsedData = readyMatch.Groups[3].Value.Trim();
                        if (!string.IsNullOrEmpty(parsedData))
                        {
                            _dataDir = parsedData;
                        }
                        RunOnUiThread(UpdateReadyState);
                        return;
                    }

                    Match updMatch = UpdateAvailableRegex.Match(e.Data);
                    if (updMatch.Success)
                    {
                        string newVer = updMatch.Groups[1].Value;
                        string track = updMatch.Groups[2].Value;
                        RunOnUiThread(() => ShowUpdateNotification(newVer, track));
                    }
                };
                proc.Exited += (s, e) =>
                {
                    if (_exiting) return;
                    int exitCode = 0;
                    try { exitCode = proc.ExitCode; } catch { }

                    if (exitCode == ExitCodeCoreRestart)
                    {
                        // Track 1: app/ was atomically swapped -> cleanly restart node.exe
                        RunOnUiThread(() =>
                        {
                            UpdateStatusText("套用核心更新完成，正在重新啟動伺服器...");
                            _nodeProc = null;
                            try { proc.Dispose(); } catch { }
                            StartServer();
                        });
                        return;
                    }

                    if (exitCode == ExitCodeFullPortableSwap)
                    {
                        // Track 2: full portable swap staged in .update_full_stage -> hand off to hidden updater script & exit
                        RunOnUiThread(LaunchFullPortableSwapAndExit);
                        return;
                    }

                    RunOnUiThread(() => UpdateStatusText("背景伺服器已停止（可右鍵重啟）"));
                };

                proc.Start();
                proc.BeginOutputReadLine();
                proc.BeginErrorReadLine();
                _nodeProc = proc;
            }
            catch (Exception ex)
            {
                MessageBox.Show(
                    "無法啟動背景伺服器：\n" + ex.Message,
                    "FapTool 啟動失敗",
                    MessageBoxButtons.OK,
                    MessageBoxIcon.Error
                );
                ExitAll();
            }
        }

        private void ShowUpdateNotification(string version, string track)
        {
            _updateBalloonPending = true;
            string trackDesc = string.Equals(track, "core", StringComparison.OrdinalIgnoreCase)
                ? "軌道 1 快速核心更新"
                : "軌道 2 完整隨身版更新";
            _checkUpdateItem.Text = "發現新版本 v" + version + "（點擊決定是否更新）";
            _trayIcon.ShowBalloonTip(
                6000,
                "發現 FapTool 私人新版本 v" + version,
                trackDesc + " · 點擊此通知開啟更新中心，由您決定是否立即套用。",
                ToolTipIcon.Info
            );
        }

        private void LaunchFullPortableSwapAndExit()
        {
            string stageDir = Path.Combine(_installRoot, ".update_full_stage");
            if (!Directory.Exists(stageDir) || !File.Exists(Path.Combine(stageDir, "FapTool.exe")))
            {
                UpdateStatusText("找不到完整更新暫存檔，重啟原版本...");
                StartServer();
                return;
            }

            _exiting = true;
            StopServer();

            int currentPid = Process.GetCurrentProcess().Id;
            string exePath = Path.Combine(_installRoot, "FapTool.exe");

            // Encoded PowerShell script avoids quoting/escaping issues with spaces or Unicode paths
            string psScript =
                "$ErrorActionPreference = 'SilentlyContinue';\n" +
                "$root = [System.IO.Path]::GetFullPath('" + _installRoot.Replace("'", "''") + "');\n" +
                "$stage = Join-Path $root '.update_full_stage';\n" +
                "$pending = Join-Path $root '.update_full_pending.json';\n" +
                "for ($i = 0; $i -lt 40; $i++) {\n" +
                "  if (-not (Get-Process -Id " + currentPid + " -ErrorAction SilentlyContinue)) { break }\n" +
                "  Start-Sleep -Milliseconds 250\n" +
                "}\n" +
                "Start-Sleep -Milliseconds 400\n" +
                "$skip = @('data', 'portable.flag', '.update_full_stage', '.update_full_pending.json')\n" +
                "Get-ChildItem -Path $stage -Force | ForEach-Object {\n" +
                "  if ($skip -contains $_.Name.ToLower()) { return }\n" +
                "  $dest = Join-Path $root $_.Name\n" +
                "  for ($try = 0; $try -lt 8; $try++) {\n" +
                "    $ok = $true\n" +
                "    try {\n" +
                "      if ($_.PSIsContainer) {\n" +
                "        if (Test-Path $dest) { Remove-Item -Recurse -Force $dest -ErrorAction Stop }\n" +
                "        Copy-Item -Recurse -Force $_.FullName $dest -ErrorAction Stop\n" +
                "      } else {\n" +
                "        Copy-Item -Force $_.FullName $dest -ErrorAction Stop\n" +
                "      }\n" +
                "    } catch {\n" +
                "      $ok = $false\n" +
                "      Start-Sleep -Milliseconds 350\n" +
                "    }\n" +
                "    if ($ok) { break }\n" +
                "  }\n" +
                "}\n" +
                "Remove-Item -Recurse -Force $stage\n" +
                "Remove-Item -Force $pending\n" +
                "Start-Process -FilePath '" + exePath.Replace("'", "''") + "' -WorkingDirectory $root\n";

            string encoded = Convert.ToBase64String(Encoding.Unicode.GetBytes(psScript));
            try
            {
                Process.Start(new ProcessStartInfo
                {
                    FileName = "powershell.exe",
                    Arguments = "-NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -EncodedCommand " + encoded,
                    UseShellExecute = false,
                    CreateNoWindow = true,
                    WindowStyle = ProcessWindowStyle.Hidden
                });
            }
            catch
            {
                // ignore launcher handoff error
            }

            _trayIcon.Visible = false;
            _trayIcon.Dispose();
            ExitThread();
        }

        private void UpdateStatusText(string text)
        {
            _statusItem.Text = text;
        }

        private void UpdateReadyState()
        {
            UpdateStatusText("運行中 · Port " + _activePort + "（背景零視窗）");
            if (!_openedBrowserOnce)
            {
                _openedBrowserOnce = true;
                if (!_startBackground)
                {
                    Program.OpenAppWindowOrBrowser(GetWorkbenchUrl());
                }
                else
                {
                    _trayIcon.ShowBalloonTip(
                        2500,
                        "FapTool 已在背景啟動",
                        "手機或遠端電腦可直接連線遊玩（本機零遊戲視窗），右鍵圖示可開啟工作台。",
                        ToolTipIcon.Info
                    );
                }
            }
        }

        private void StopServer()
        {
            Process proc = _nodeProc;
            _nodeProc = null;
            if (proc == null) return;
            try
            {
                if (!proc.HasExited)
                {
                    // Kill entire child tree (Node.js + any active cloudflared.exe tunnel) cleanly
                    ProcessStartInfo tk = new ProcessStartInfo
                    {
                        FileName = "taskkill.exe",
                        Arguments = "/PID " + proc.Id + " /T /F",
                        UseShellExecute = false,
                        CreateNoWindow = true,
                        WindowStyle = ProcessWindowStyle.Hidden
                    };
                    using (Process killer = Process.Start(tk))
                    {
                        if (killer != null) killer.WaitForExit(3000);
                    }
                }
            }
            catch
            {
                try { if (!proc.HasExited) proc.Kill(); } catch { }
            }
            finally
            {
                try { proc.Dispose(); } catch { }
            }
        }

        private void RestartServer()
        {
            UpdateStatusText("正在重新啟動背景伺服器...");
            StopServer();
            StartServer();
        }

        private void ExitAll()
        {
            _exiting = true;
            StopServer();
            _trayIcon.Visible = false;
            _trayIcon.Dispose();
            ExitThread();
        }
    }
}
