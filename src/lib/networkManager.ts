/**
 * Rewritten LAN Network Discovery, Adapter Ranking, Windows Firewall Check/Fix,
 * and Live Connection Diagnostics for FapTool.
 *
 * Design principles:
 * - Ranks real physical LAN NICs (Wi-Fi / Ethernet on RFC1918 subnets) above
 *   virtual adapters (WSL, Hyper-V, VMware, VirtualBox, Docker, Bluetooth, APIPA).
 * - Never falls back to 127.0.0.1 for LAN sharing when a real network interface exists.
 * - Executes all OS utilities strictly with `shell: false` and validated integer ports.
 */

import { execFile } from 'node:child_process';
import https from 'node:https';
import os from 'node:os';

export type LanAdapterKind = 'physical_lan' | 'vpn_mesh' | 'virtual';

export interface LanInterfaceCandidate {
  ip: string;
  name: string;
  netmask: string;
  kind: LanAdapterKind;
  label: string;
  score: number;
  recommended: boolean;
}

export interface FirewallStatus {
  platform: NodeJS.Platform;
  checked: boolean;
  status: 'allowed' | 'blocked_or_missing' | 'not_applicable' | 'unknown';
  rule_name: string;
  summary: string;
  can_auto_fix: boolean;
}

export interface PingProbeResult {
  url: string;
  reachable: boolean;
  status_code: number;
  latency_ms: number | null;
  instance_matched: boolean;
  error: string;
}

export interface ConnectionDiagnosticItem {
  id: string;
  title: string;
  ok: boolean;
  severity: 'ok' | 'warn' | 'error';
  detail: string;
  action_hint?: string;
}

export interface ConnectionDiagnosticsReport {
  checked_at: string;
  port: number;
  selected_lan_ip: string;
  lan_url: string;
  external_url: string;
  firewall: FirewallStatus;
  checks: ConnectionDiagnosticItem[];
  overall_lan_ok: boolean;
  overall_external_ok: boolean;
}

const VIRTUAL_NAME_RE =
  /(vethernet|wsl|hyper-v|vmware|vmnet|virtualbox|vbox|docker|podman|br-|veth|virbr|bluetooth|loopback|npcap|teredo|isatap|hamachi|radmin|meta|clash|mihomo|sing-box|utun|tun\d|tap\d)/i;
const VPN_MESH_NAME_RE = /(tailscale|zerotier|wireguard|wg\d|nordlynx|mullvad|openvpn)/i;
const PHYSICAL_HINT_RE = /(wi-?fi|wlan|ethernet|乙太|無線|區域連線|本地連接|en\d+|eth\d+|wlp|enp)/i;

export function isValidIpv4(ip: string): boolean {
  const parts = String(ip || '').trim().split('.');
  if (parts.length !== 4) return false;
  return parts.every((p) => {
    if (!/^\d{1,3}$/.test(p)) return false;
    const n = Number(p);
    return n >= 0 && n <= 255;
  });
}

export function isLinkLocalIpv4(ip: string): boolean {
  return ip.startsWith('169.254.');
}

export function isCgnatVpnIpv4(ip: string): boolean {
  // 100.64.0.0/10 (Tailscale / CGNAT mesh)
  const parts = ip.split('.').map(Number);
  return parts.length === 4 && parts[0] === 100 && parts[1] >= 64 && parts[1] <= 127;
}

export function isRfc1918PrivateIpv4(ip: string): boolean {
  const parts = ip.split('.').map(Number);
  if (parts.length !== 4) return false;
  if (parts[0] === 192 && parts[1] === 168) return true;
  if (parts[0] === 10) return true;
  if (parts[0] === 172 && parts[1] >= 16 && parts[1] <= 31) return true;
  return false;
}

export function classifyLanInterface(name: string, ip: string): {
  kind: LanAdapterKind;
  score: number;
  label: string;
} {
  const cleanName = String(name || '').trim();

  if (isLinkLocalIpv4(ip)) {
    return { kind: 'virtual', score: 5, label: '本機連結位址 (無路由器)' };
  }

  // Known VirtualBox Host-Only default subnet (192.168.56.x)
  if (ip.startsWith('192.168.56.')) {
    return { kind: 'virtual', score: 12, label: '虛擬機網卡 (VirtualBox)' };
  }

  if (VPN_MESH_NAME_RE.test(cleanName) || isCgnatVpnIpv4(ip)) {
    return { kind: 'vpn_mesh', score: 55, label: 'VPN / Tailscale 虛擬內網' };
  }

  if (VIRTUAL_NAME_RE.test(cleanName)) {
    return { kind: 'virtual', score: 15, label: '虛擬網卡 (WSL/虛擬機/代理)' };
  }

  // Real physical private LAN subnets
  if (isRfc1918PrivateIpv4(ip)) {
    let score = 90;
    if (ip.startsWith('192.168.')) score += 20; // Most home Wi-Fi/routers
    else if (ip.startsWith('10.')) score += 14;
    else score += 6; // 172.16-31.x.x (also commonly used by WSL/Docker if unnamed)
    if (PHYSICAL_HINT_RE.test(cleanName)) score += 15;
    if (/(wi-?fi|wlan|無線)/i.test(cleanName)) score += 4;
    return { kind: 'physical_lan', score, label: '實體區網 (Wi-Fi / 有線)' };
  }

  // Public or other routable IPv4 on non-virtual NIC
  return {
    kind: 'physical_lan',
    score: PHYSICAL_HINT_RE.test(cleanName) ? 75 : 65,
    label: '實體網路介面',
  };
}

/**
 * Lists and ranks all non-internal IPv4 interfaces on this machine.
 * Real Wi-Fi / Ethernet LAN adapters always sort ahead of WSL/Hyper-V/VMware/Docker/VPN adapters.
 */
export function listLanInterfaces(
  rawNets?: NodeJS.Dict<os.NetworkInterfaceInfo[]>,
): LanInterfaceCandidate[] {
  const nets = rawNets ?? os.networkInterfaces();
  const byIp = new Map<string, LanInterfaceCandidate>();

  for (const [ifaceName, ifaceList] of Object.entries(nets)) {
    if (!ifaceList) continue;
    for (const info of ifaceList) {
      const fam = String(info.family);
      if ((fam !== 'IPv4' && fam !== '4') || info.internal) continue;
      const ip = String(info.address || '').trim();
      if (!isValidIpv4(ip) || ip === '127.0.0.1' || ip === '0.0.0.0') continue;

      const classified = classifyLanInterface(ifaceName, ip);
      const existing = byIp.get(ip);
      if (!existing || classified.score > existing.score) {
        byIp.set(ip, {
          ip,
          name: ifaceName,
          netmask: String(info.netmask || ''),
          kind: classified.kind,
          label: classified.label,
          score: classified.score,
          recommended: false,
        });
      }
    }
  }

  const list = Array.from(byIp.values()).sort(
    (a, b) => b.score - a.score || a.ip.localeCompare(b.ip),
  );
  if (list.length > 0 && list[0].kind !== 'virtual') {
    list[0].recommended = true;
  }
  return list;
}

/**
 * Selects the best LAN IPv4 address for mobile/other-PC access.
 * Honors user's saved `preferredIp` if that NIC is still active on this machine.
 */
export function selectBestLanIp(
  preferredIp?: string,
  rawNets?: NodeJS.Dict<os.NetworkInterfaceInfo[]>,
): {
  selected: string;
  candidates: LanInterfaceCandidate[];
  hasPhysicalLan: boolean;
} {
  const candidates = listLanInterfaces(rawNets);
  const cleanPref = String(preferredIp || '').trim();
  const hasPhysicalLan = candidates.some((c) => c.kind === 'physical_lan');

  if (cleanPref && candidates.some((c) => c.ip === cleanPref)) {
    return { selected: cleanPref, candidates, hasPhysicalLan };
  }
  if (candidates.length > 0) {
    return { selected: candidates[0].ip, candidates, hasPhysicalLan };
  }
  return { selected: '127.0.0.1', candidates: [], hasPhysicalLan: false };
}

function execFileAsync(
  file: string,
  args: string[],
  timeoutMs = 5000,
): Promise<{ stdout: string; stderr: string; code: number }> {
  return new Promise((resolve) => {
    execFile(
      file,
      args,
      {
        shell: false,
        windowsHide: true,
        timeout: timeoutMs,
        maxBuffer: 1024 * 1024,
      },
      (err, stdout, stderr) => {
        const code = err && typeof (err as NodeJS.ErrnoException).code === 'number'
          ? Number((err as NodeJS.ErrnoException).code)
          : err
            ? 1
            : 0;
        resolve({
          stdout: String(stdout || ''),
          stderr: String(stderr || ''),
          code,
        });
      },
    );
  });
}

export function getFirewallRuleName(port: number): string {
  const safePort = Math.floor(Number(port));
  if (!Number.isFinite(safePort) || safePort < 1 || safePort > 65535) {
    throw new Error('無效的連接埠編號');
  }
  return `FapTool LAN Port ${safePort}`;
}

/**
 * Read-only Windows Defender Firewall inbound rule check for the active TCP port.
 * Never triggers UAC; safely returns `not_applicable` on non-Windows hosts.
 */
export async function checkWindowsFirewallStatus(
  port: number,
  platform: NodeJS.Platform = process.platform,
): Promise<FirewallStatus> {
  const safePort = Math.floor(Number(port));
  const ruleName = `FapTool LAN Port ${safePort}`;
  if (platform !== 'win32') {
    return {
      platform,
      checked: true,
      status: 'not_applicable',
      rule_name: ruleName,
      summary: '非 Windows 系統，不需設定 Windows 防火牆規則',
      can_auto_fix: false,
    };
  }
  if (!Number.isFinite(safePort) || safePort < 1 || safePort > 65535) {
    return {
      platform,
      checked: false,
      status: 'unknown',
      rule_name: ruleName,
      summary: '無效的連接埠，無法檢查防火牆',
      can_auto_fix: false,
    };
  }

  // First check our explicit FapTool rule directly (fast and locale-independent)
  const exactRes = await execFileAsync(
    'netsh.exe',
    ['advfirewall', 'firewall', 'show', 'rule', `name=${ruleName}`],
    4000,
  );
  if (exactRes.code === 0 && exactRes.stdout.includes(String(safePort))) {
    return {
      platform,
      checked: true,
      status: 'allowed',
      rule_name: ruleName,
      summary: `Windows 防火牆已允許 Port ${safePort} 區網連入（規則：${ruleName}）`,
      can_auto_fix: false,
    };
  }

  return {
    platform,
    checked: true,
    status: 'blocked_or_missing',
    rule_name: ruleName,
    summary: `尚未建立 Windows 防火牆 Port ${safePort} 放行規則，手機連區網時可能會被阻擋逾時`,
    can_auto_fix: true,
  };
}

/**
 * Adds a Windows Defender Firewall inbound TCP allow rule for FapTool's validated port
 * using Windows UAC (`Start-Process netsh.exe -Verb RunAs -Wait`).
 * Strictly constructs arguments from validated integer port only (zero user-controlled strings).
 */
export async function applyWindowsFirewallFix(
  port: number,
  platform: NodeJS.Platform = process.platform,
): Promise<{ ok: boolean; firewall: FirewallStatus; message: string }> {
  const safePort = Math.floor(Number(port));
  if (!Number.isFinite(safePort) || safePort < 1 || safePort > 65535) {
    throw new Error('無效的連接埠編號');
  }
  if (platform !== 'win32') {
    const fw = await checkWindowsFirewallStatus(safePort, platform);
    return { ok: true, firewall: fw, message: '目前非 Windows 系統，不需設定 Windows 防火牆。' };
  }

  const ruleName = getFirewallRuleName(safePort);
  // Build pure ASCII, integer-only netsh arguments passed via PowerShell Start-Process -Verb RunAs
  const netshArgList =
    `advfirewall firewall add rule name="${ruleName}" dir=in action=allow protocol=TCP localport=${safePort} profile=private,domain`;
  const psScript =
    `$ErrorActionPreference='Stop'; ` +
    `$p = Start-Process -FilePath 'netsh.exe' -ArgumentList '${netshArgList.replace(/'/g, "''")}' -Verb RunAs -PassThru -Wait; ` +
    `exit $p.ExitCode`;

  const res = await execFileAsync(
    'powershell.exe',
    ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-WindowStyle', 'Hidden', '-Command', psScript],
    30000,
  );

  const afterStatus = await checkWindowsFirewallStatus(safePort, platform);
  if (afterStatus.status === 'allowed') {
    return {
      ok: true,
      firewall: afterStatus,
      message: `已成功新增 Windows 防火牆放行規則（Port ${safePort}），現在手機可直接連線家裡 Wi-Fi！`,
    };
  }

  const detail = res.stderr.trim() || res.stdout.trim();
  const cancelled = /cancel|取消|1223/i.test(detail);
  return {
    ok: false,
    firewall: afterStatus,
    message: cancelled
      ? '已取消管理員權限確認，尚未新增防火牆規則。'
      : `未能自動新增防火牆規則，請改以系統管理員身分執行或手動在 Windows 防火牆允許 TCP ${safePort}。`,
  };
}

/**
 * Probes `<baseUrl>/api/connect/ping` to verify real end-to-end HTTP/HTTPS reachability
 * and confirm the endpoint reaches THIS exact FapTool instance.
 */
export async function probeHttpPing(
  baseUrl: string,
  expectedInstanceShort = '',
  timeoutMs = 4500,
): Promise<PingProbeResult> {
  const cleanBase = String(baseUrl || '').trim().replace(/\/+$/, '');
  if (!cleanBase) {
    return {
      url: '',
      reachable: false,
      status_code: 0,
      latency_ms: null,
      instance_matched: false,
      error: '網址為空白',
    };
  }
  let parsed: URL;
  try {
    parsed = new URL(cleanBase);
  } catch {
    return {
      url: cleanBase,
      reachable: false,
      status_code: 0,
      latency_ms: null,
      instance_matched: false,
      error: '無效的網址格式',
    };
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return {
      url: cleanBase,
      reachable: false,
      status_code: 0,
      latency_ms: null,
      instance_matched: false,
      error: '僅支援 http/https 協定',
    };
  }

  const pingUrl = `${parsed.origin}/api/connect/ping`;
  const startMs = Date.now();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  try {
    const resp = await fetch(pingUrl, {
      method: 'GET',
      cache: 'no-store',
      redirect: 'manual',
      signal: controller.signal,
      headers: { Accept: 'application/json' },
    });
    const latency = Date.now() - startMs;
    if (!resp.ok) {
      return {
        url: pingUrl,
        reachable: false,
        status_code: resp.status,
        latency_ms: latency,
        instance_matched: false,
        error: `HTTP ${resp.status}`,
      };
    }
    let body: Record<string, unknown> = {};
    try {
      body = (await resp.json()) as Record<string, unknown>;
    } catch {
      return {
        url: pingUrl,
        reachable: false,
        status_code: resp.status,
        latency_ms: latency,
        instance_matched: false,
        error: '回應非預期 JSON（可能被其他服務或登入頁攔截）',
      };
    }
    const isFapTool = body.ok === true && body.service === 'faptool';
    const inst = String(body.instance_short || '');
    const instanceMatched = !expectedInstanceShort || inst === expectedInstanceShort;
    if (!isFapTool) {
      return {
        url: pingUrl,
        reachable: false,
        status_code: resp.status,
        latency_ms: latency,
        instance_matched: false,
        error: '連到了非 FapTool 服務',
      };
    }
    return {
      url: pingUrl,
      reachable: instanceMatched,
      status_code: resp.status,
      latency_ms: latency,
      instance_matched: instanceMatched,
      error: instanceMatched ? '' : '主機識別碼不符（連到了其他 FapTool 實例）',
    };
  } catch (err) {
    const detail = extractFetchErrorDetail(err);
    const isAbort = err instanceof Error && err.name === 'AbortError';
    return {
      url: pingUrl,
      reachable: false,
      status_code: 0,
      latency_ms: null,
      instance_matched: false,
      error: isAbort ? `連線逾時 (${timeoutMs}ms)` : detail,
    };
  } finally {
    clearTimeout(timer);
  }
}

function extractFetchErrorDetail(err: unknown): string {
  if (!(err instanceof Error)) return String(err || '連線失敗');
  const cause = (err as Error & { cause?: unknown }).cause;
  if (cause && typeof cause === 'object') {
    const c = cause as { code?: unknown; message?: unknown };
    const code = typeof c.code === 'string' ? c.code.trim() : '';
    const msg = typeof c.message === 'string' ? c.message.trim() : '';
    if (code && msg && !msg.includes(code)) return `${code}: ${msg}`;
    if (code) return code;
    if (msg) return msg;
  }
  return err.message || '連線失敗';
}

/**
 * Probes `https://<hostname>/api/connect/ping` by connecting directly to a resolved
 * Cloudflare edge IPv4 address with TLS SNI (`servername: hostname`) and `Host` header.
 * Completely immune to OS/router/ISP negative DNS caching (`NXDOMAIN` / `ENOTFOUND`).
 */
export function probeHttpsViaIp(
  baseUrl: string,
  edgeIp: string,
  expectedInstanceShort = '',
  timeoutMs = 4500,
): Promise<PingProbeResult> {
  const cleanBase = String(baseUrl || '').trim().replace(/\/+$/, '');
  const cleanIp = String(edgeIp || '').trim();
  if (!cleanBase || !isValidIpv4(cleanIp)) {
    return Promise.resolve({
      url: cleanBase,
      reachable: false,
      status_code: 0,
      latency_ms: null,
      instance_matched: false,
      error: '無效的邊緣節點位址',
    });
  }
  let parsed: URL;
  try {
    parsed = new URL(cleanBase);
  } catch {
    return Promise.resolve({
      url: cleanBase,
      reachable: false,
      status_code: 0,
      latency_ms: null,
      instance_matched: false,
      error: '無效的網址格式',
    });
  }
  if (parsed.protocol !== 'https:') {
    return Promise.resolve({
      url: cleanBase,
      reachable: false,
      status_code: 0,
      latency_ms: null,
      instance_matched: false,
      error: '僅支援 https 邊緣節點探測',
    });
  }

  const pingUrl = `${parsed.origin}/api/connect/ping`;
  const startMs = Date.now();

  return new Promise<PingProbeResult>((resolve) => {
    let settled = false;
    const finish = (res: PingProbeResult) => {
      if (settled) return;
      settled = true;
      resolve(res);
    };

    const req = https.request(
      {
        host: cleanIp,
        port: Number(parsed.port || 443),
        path: '/api/connect/ping',
        method: 'GET',
        servername: parsed.hostname,
        headers: {
          Host: parsed.host,
          Accept: 'application/json',
          'Cache-Control': 'no-cache',
        },
        timeout: timeoutMs,
      },
      (res) => {
        const chunks: Buffer[] = [];
        let total = 0;
        res.on('data', (chunk: Buffer) => {
          total += chunk.length;
          if (total <= 65536) chunks.push(chunk);
        });
        res.on('end', () => {
          const latency = Date.now() - startMs;
          const status = res.statusCode || 0;
          if (status < 200 || status >= 300) {
            finish({
              url: pingUrl,
              reachable: false,
              status_code: status,
              latency_ms: latency,
              instance_matched: false,
              error: `HTTP ${status}`,
            });
            return;
          }
          let body: Record<string, unknown> = {};
          try {
            body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>;
          } catch {
            finish({
              url: pingUrl,
              reachable: false,
              status_code: status,
              latency_ms: latency,
              instance_matched: false,
              error: '回應非預期 JSON（可能被其他服務或登入頁攔截）',
            });
            return;
          }
          const isFapTool = body.ok === true && body.service === 'faptool';
          const inst = String(body.instance_short || '');
          const instanceMatched = !expectedInstanceShort || inst === expectedInstanceShort;
          if (!isFapTool) {
            finish({
              url: pingUrl,
              reachable: false,
              status_code: status,
              latency_ms: latency,
              instance_matched: false,
              error: '連到了非 FapTool 服務',
            });
            return;
          }
          finish({
            url: pingUrl,
            reachable: instanceMatched,
            status_code: status,
            latency_ms: latency,
            instance_matched: instanceMatched,
            error: instanceMatched ? '' : '主機識別碼不符（連到了其他 FapTool 實例）',
          });
        });
      },
    );

    req.on('timeout', () => {
      req.destroy(new Error(`連線逾時 (${timeoutMs}ms)`));
    });
    req.on('error', (err) => {
      const code = (err as NodeJS.ErrnoException).code;
      finish({
        url: pingUrl,
        reachable: false,
        status_code: 0,
        latency_ms: null,
        instance_matched: false,
        error: code ? `${code}: ${err.message}` : err.message || '邊緣連線失敗',
      });
    });
    req.end();
  });
}

/**
 * Runs a complete live connection diagnostic covering Loopback, LAN NIC,
 * Windows Firewall, and active External HTTPS Tunnel / Custom Remote URL.
 */
export async function runConnectionDiagnostics(opts: {
  port: number;
  selectedLanIp: string;
  hasPhysicalLan: boolean;
  instanceShort: string;
  lanEnabled: boolean;
  tunnelUrl?: string;
  customRemoteUrl?: string;
}): Promise<ConnectionDiagnosticsReport> {
  const checks: ConnectionDiagnosticItem[] = [];
  const lanOrigin = `http://${opts.selectedLanIp}:${opts.port}`;
  const externalOrigin = (opts.tunnelUrl || opts.customRemoteUrl || '').trim().replace(/\/+$/, '');

  const [loopbackProbe, lanProbe, firewall, externalProbe] = await Promise.all([
    probeHttpPing(`http://127.0.0.1:${opts.port}`, opts.instanceShort, 3000),
    opts.selectedLanIp && opts.selectedLanIp !== '127.0.0.1'
      ? probeHttpPing(lanOrigin, opts.instanceShort, 3500)
      : Promise.resolve(null),
    checkWindowsFirewallStatus(opts.port),
    externalOrigin ? probeHttpPing(externalOrigin, opts.instanceShort, 6000) : Promise.resolve(null),
  ]);

  checks.push({
    id: 'server_running',
    title: '本機遊戲伺服器狀態',
    ok: loopbackProbe.reachable && opts.lanEnabled,
    severity: loopbackProbe.reachable && opts.lanEnabled ? 'ok' : 'error',
    detail: !opts.lanEnabled
      ? '遠端連線服務目前已手動關閉'
      : loopbackProbe.reachable
        ? `運行正常（Port ${opts.port}，回應 ${loopbackProbe.latency_ms ?? 0}ms）`
        : `本機 Port ${opts.port} 無回應：${loopbackProbe.error}`,
    action_hint: !opts.lanEnabled ? '請先點擊「開啟（家裡 Wi-Fi）」啟動連線服務。' : undefined,
  });

  if (!opts.selectedLanIp || opts.selectedLanIp === '127.0.0.1') {
    checks.push({
      id: 'lan_nic',
      title: '家裡區網 IP 偵測',
      ok: false,
      severity: 'error',
      detail: '找不到有效的區網 IPv4 位址，請確認電腦已連上 Wi-Fi 或區域網路。',
      action_hint: '請檢查電腦網路連線，或改用「一鍵開外網」。',
    });
  } else {
    const lanOk = Boolean(lanProbe?.reachable);
    checks.push({
      id: 'lan_nic',
      title: '家裡區網位址連通性',
      ok: lanOk,
      severity: lanOk ? (opts.hasPhysicalLan ? 'ok' : 'warn') : 'error',
      detail: lanOk
        ? `本機可連通 ${lanOrigin}（${lanProbe?.latency_ms ?? 0}ms）${opts.hasPhysicalLan ? '' : '；注意：目前僅偵測到虛擬網卡'}`
        : `無法連通 ${lanOrigin}：${lanProbe?.error || '連線失敗'}`,
      action_hint: !lanOk
        ? '請在「切換區網網卡」下拉選單改選其他 IP（例如 192.168.x.x）。'
        : !opts.hasPhysicalLan
          ? '若電腦同時裝有虛擬機/WSL，請確認下拉選單已選擇與手機相同網段的 Wi-Fi 網卡。'
          : undefined,
    });
  }

  if (firewall.platform === 'win32') {
    const fwOk = firewall.status === 'allowed';
    checks.push({
      id: 'windows_firewall',
      title: 'Windows 防火牆放行規則',
      ok: fwOk,
      severity: fwOk ? 'ok' : 'warn',
      detail: firewall.summary,
      action_hint: fwOk
        ? undefined
        : '請點擊「一鍵開放 Windows 防火牆」，並確認 Wi-Fi 網路設定檔為「私人網路」而非公用網路。',
    });
  }

  if (externalOrigin) {
    const extOk = Boolean(externalProbe?.reachable);
    checks.push({
      id: 'external_tunnel',
      title: '外網 HTTPS 端對端連通性',
      ok: extOk,
      severity: extOk ? 'ok' : 'error',
      detail: extOk
        ? `外網網址已通過實際驗證：${externalOrigin}（${externalProbe?.latency_ms ?? 0}ms）`
        : `外網網址目前無法連通 (${externalOrigin})：${externalProbe?.error || '驗證失敗'}`,
      action_hint: extOk
        ? undefined
        : '請關閉外網後重新點擊「一鍵開外網」，系統會自動切換連線協定並重試驗證。',
    });
  } else {
    checks.push({
      id: 'external_tunnel',
      title: '外網 HTTPS 通道',
      ok: true,
      severity: 'ok',
      detail: '目前尚未開啟外網（僅使用家裡 Wi-Fi 時不需要開啟）',
    });
  }

  const overallLanOk =
    opts.lanEnabled &&
    loopbackProbe.reachable &&
    Boolean(lanProbe?.reachable) &&
    (firewall.platform !== 'win32' || firewall.status === 'allowed');

  const overallExternalOk = Boolean(externalOrigin && externalProbe?.reachable);

  return {
    checked_at: new Date().toISOString(),
    port: opts.port,
    selected_lan_ip: opts.selectedLanIp,
    lan_url: `${lanOrigin}/lan/`,
    external_url: externalOrigin ? `${externalOrigin}/lan/` : '',
    firewall,
    checks,
    overall_lan_ok: overallLanOk,
    overall_external_ok: overallExternalOk,
  };
}
