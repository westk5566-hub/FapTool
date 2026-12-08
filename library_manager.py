"""Multi-game library manager and LAN network helpers for RPG Maker MV/MZ."""

from __future__ import annotations

import hashlib
import json
import re
import socket
import threading
import time
from pathlib import Path
from typing import Any, Dict, List, Optional, Tuple

import httpx

from rpgm_parser import find_data_dir

RJ_CODE_RE = re.compile(r"([RBV]J\d{6,8})", re.IGNORECASE)
COVER_EXTENSIONS = (".jpg", ".jpeg", ".png", ".webp", ".gif")
LOCAL_COVER_NAMES = (
    "cover.jpg",
    "cover.jpeg",
    "cover.png",
    "cover.webp",
    "folder.jpg",
    "folder.png",
)


def extract_rj_code(game_dir: str | Path) -> str:
    """Extract DLsite RJ/BJ/VJ code from game path (e.g., E:\\Fapetool\\GAME\\RJ01047530\\Title)."""
    raw = str(game_dir)
    # Check path segments from deepest to shallowest first
    parts = re.split(r"[\\/]+", raw)
    for part in reversed(parts):
        m = RJ_CODE_RE.search(part)
        if m:
            return m.group(1).upper()
    m = RJ_CODE_RE.search(raw)
    return m.group(1).upper() if m else ""


def find_local_cover(game_dir: str | Path) -> Optional[Path]:
    """Look for cover.* or folder.* inside game_dir or its parent RJ folder."""
    root = Path(game_dir)
    for folder in (root, root.parent):
        if not folder.is_dir():
            continue
        for name in LOCAL_COVER_NAMES:
            cand = folder / name
            if cand.is_file():
                return cand
    return None


def _guess_image_ext(url_or_ct: str, default: str = ".jpg") -> str:
    low = url_or_ct.lower()
    if ".png" in low or "image/png" in low:
        return ".png"
    if ".webp" in low or "image/webp" in low:
        return ".webp"
    if ".gif" in low or "image/gif" in low:
        return ".gif"
    if ".jpeg" in low or ".jpg" in low or "image/jpeg" in low:
        return ".jpg"
    return default


def fetch_dlsite_cover_bytes(
    rj_code: str, timeout: float = 12.0
) -> Optional[Tuple[bytes, str]]:
    """Fetch cover image bytes and extension from DLsite for an RJ/BJ/VJ code."""
    code = rj_code.strip().upper()
    if not RJ_CODE_RE.fullmatch(code):
        return None

    headers = {
        "User-Agent": (
            "Mozilla/5.0 (Windows NT 10.0; Win64; x64) "
            "AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36"
        ),
        "Cookie": "[REDACTED_SESSION_COOKIE]",
        "Referer": "https://www.dlsite.com/",
    }
    sites = ("maniax", "home", "girls", "bl") if code.startswith("RJ") else ("maniax", "pro", "home")

    img_url = ""
    try:
        with httpx.Client(timeout=timeout, follow_redirects=True, headers=headers) as client:
            # 1. Try DLsite product.json API
            for site in sites:
                api_url = f"https://www.dlsite.com/{site}/api/=/product.json?workno={code}"
                try:
                    resp = client.get(api_url)
                    if resp.status_code == 200:
                        data = resp.json()
                        if isinstance(data, list) and data and isinstance(data[0], dict):
                            im = data[0].get("image_main") or {}
                            raw_u = str(im.get("url") or "").strip()
                            if raw_u:
                                img_url = ("https:" + raw_u) if raw_u.startswith("//") else raw_u
                                break
                except Exception:
                    continue

            # 2. Fallback: scrape og:image from DLsite product HTML page
            if not img_url:
                for site in sites:
                    page_url = f"https://www.dlsite.com/{site}/work/=/product_id/{code}.html"
                    try:
                        resp = client.get(page_url)
                        if resp.status_code == 200:
                            m = re.search(
                                r'<meta\s+property=["\']og:image["\']\s+content=["\']([^"\']+)["\']',
                                resp.text,
                                re.IGNORECASE,
                            )
                            if m:
                                raw_u = m.group(1).strip()
                                img_url = ("https:" + raw_u) if raw_u.startswith("//") else raw_u
                                break
                    except Exception:
                        continue

            if not img_url:
                return None

            img_resp = client.get(img_url)
            if img_resp.status_code == 200 and len(img_resp.content) > 256:
                ct = img_resp.headers.get("content-type", "")
                ext = _guess_image_ext(ct or img_url)
                return img_resp.content, ext
    except Exception:
        return None
    return None


def find_web_root(game_dir: str | Path) -> Path:
    """Return the directory containing index.html (www/ for MV, root for MZ)."""
    root = Path(game_dir).resolve()
    mv_index = root / "www" / "index.html"
    if mv_index.is_file():
        return root / "www"
    mz_index = root / "index.html"
    if mz_index.is_file():
        return root
    raise FileNotFoundError(f"找不到遊戲 index.html：{root}")


def detect_engine(game_dir: str | Path) -> str:
    root = Path(game_dir).resolve()
    if (root / "www" / "index.html").is_file():
        return "MV"
    if (root / "index.html").is_file():
        return "MZ"
    return "Unknown"


def read_game_title(game_dir: str | Path) -> str:
    root = Path(game_dir).resolve()
    try:
        sys_json = find_data_dir(root) / "System.json"
        if sys_json.is_file():
            data = json.loads(sys_json.read_text(encoding="utf-8-sig"))
            title = str(data.get("gameTitle", "")).strip()
            if title:
                return title
    except Exception:
        pass
    return root.name


def _is_tailscale_ipv4(ip: str) -> bool:
    parts = ip.strip().split(".")
    if len(parts) != 4:
        return False
    try:
        a, b = int(parts[0]), int(parts[1])
        return a == 100 and 64 <= b <= 127
    except ValueError:
        return False


def _lan_ip_priority(ip: str) -> int:
    """Lower score = more likely to be the real Wi-Fi/Ethernet LAN IP."""
    if ip.startswith("192.168."):
        # Deprioritize VirtualBox Host-Only (192.168.56.x) & WSL/VMware (.1)
        if ip.startswith("192.168.56."):
            return 50
        return 10
    if ip.startswith("10."):
        return 20
    if ip.startswith("172."):
        return 40
    return 60


def _collect_all_ipv4s() -> List[str]:
    import subprocess
    import sys

    found: List[str] = []

    def _add(ip: str) -> None:
        s = ip.strip()
        if not s or s.startswith("127.") or s.startswith("169.254.") or s == "0.0.0.0":
            return
        if re.fullmatch(r"\d{1,3}(?:\.\d{1,3}){3}", s) and s not in found:
            found.append(s)

    # 1. UDP route probe (primary default route)
    for target_host in ("192.168.1.1", "8.8.8.8"):
        sock = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
        try:
            sock.settimeout(0.4)
            sock.connect((target_host, 80))
            _add(sock.getsockname()[0])
        except Exception:
            pass
        finally:
            sock.close()

    # 2. Hostname resolution
    try:
        for info in socket.getaddrinfo(socket.gethostname(), None, socket.AF_INET):
            _add(str(info[4][0]))
    except Exception:
        pass

    # 3. Windows ipconfig (most reliable for Wi-Fi / Ethernet / Tailscale on Windows)
    if sys.platform == "win32":
        try:
            res = subprocess.run(
                ["ipconfig"],
                capture_output=True,
                text=True,
                errors="replace",
                timeout=2.0,
                creationflags=subprocess.CREATE_NO_WINDOW,
            )
            if res.returncode == 0:
                for m in re.finditer(r":\s*(\d{1,3}(?:\.\d{1,3}){3})\b", res.stdout):
                    cand = m.group(1)
                    # Skip subnet masks like 255.255.255.0
                    if not cand.startswith("255."):
                        _add(cand)
        except Exception:
            pass
    else:
        try:
            res = subprocess.run(
                ["hostname", "-I"],
                capture_output=True,
                text=True,
                timeout=1.5,
            )
            if res.returncode == 0:
                for tok in res.stdout.split():
                    _add(tok)
        except Exception:
            pass

    return found


def get_lan_ips() -> List[str]:
    """Return candidate LAN IPv4 addresses (excluding Tailscale/loopback), sorted by likelihood."""
    cands = [ip for ip in _collect_all_ipv4s() if not _is_tailscale_ipv4(ip)]
    cands.sort(key=_lan_ip_priority)
    return cands or ["127.0.0.1"]


def get_lan_ip() -> str:
    """Best-effort primary LAN IPv4 address detection."""
    return get_lan_ips()[0]


def _find_tailscale_bin() -> Optional[str]:
    import shutil
    import sys

    found = shutil.which("tailscale")
    if found:
        return found
    if sys.platform == "win32":
        for cand in (
            r"C:\Program Files\Tailscale\tailscale.exe",
            r"C:\Program Files (x86)\Tailscale\tailscale.exe",
        ):
            if Path(cand).is_file():
                return cand
    return None


def get_tailscale_info() -> Dict[str, str]:
    """Detect local Tailscale IPv4 (100.64.0.0/10) and MagicDNS hostname if active."""
    import subprocess
    import sys

    ts_ip = ""
    ts_dns = ""
    ts_bin = _find_tailscale_bin()
    creationflags = subprocess.CREATE_NO_WINDOW if sys.platform == "win32" else 0

    if ts_bin:
        try:
            res = subprocess.run(
                [ts_bin, "status", "--json"],
                capture_output=True,
                text=True,
                timeout=2.0,
                creationflags=creationflags,
            )
            if res.returncode == 0 and res.stdout.strip():
                data = json.loads(res.stdout)
                self_node = data.get("Self") or {}
                for addr in self_node.get("TailscaleIPs") or []:
                    s = str(addr).strip()
                    if _is_tailscale_ipv4(s):
                        ts_ip = s
                        break
                dns = str(self_node.get("DNSName") or "").strip().rstrip(".")
                if dns:
                    ts_dns = dns
        except Exception:
            pass

        if not ts_ip:
            try:
                res = subprocess.run(
                    [ts_bin, "ip", "-4"],
                    capture_output=True,
                    text=True,
                    timeout=1.5,
                    creationflags=creationflags,
                )
                if res.returncode == 0:
                    for line in res.stdout.splitlines():
                        cand = line.strip()
                        if _is_tailscale_ipv4(cand):
                            ts_ip = cand
                            break
            except Exception:
                pass

    if not ts_ip:
        for cand in _collect_all_ipv4s():
            if _is_tailscale_ipv4(cand):
                ts_ip = cand
                break

    return {"ip": ts_ip, "dns": ts_dns}


def start_tailscale_serve(port: int) -> Tuple[bool, str]:
    """Configure Tailscale Serve HTTPS proxy to http://127.0.0.1:<port> (bypasses firewall)."""
    import subprocess
    import sys

    ts_bin = _find_tailscale_bin()
    if not ts_bin:
        return False, "找不到 tailscale 執行檔，請確認已安裝並登入 Tailscale"
    creationflags = subprocess.CREATE_NO_WINDOW if sys.platform == "win32" else 0
    try:
        res = subprocess.run(
            [ts_bin, "serve", "--bg", f"http://127.0.0.1:{int(port)}"],
            capture_output=True,
            text=True,
            timeout=6.0,
            creationflags=creationflags,
        )
        if res.returncode == 0:
            info = get_tailscale_info()
            dns = info.get("dns")
            url = f"https://{dns}/" if dns else (res.stdout.strip() or "已啟用 Tailscale Serve")
            return True, url
        err = (res.stderr or res.stdout or "").strip()
        return False, f"Tailscale Serve 啟用失敗：{err or '請確認 Tailnet 已開啟 HTTPS/Serve 權限'}"
    except Exception as exc:
        return False, f"Tailscale Serve 執行錯誤：{exc}"


def allow_windows_firewall_port(port: int) -> Tuple[bool, str]:
    """Add an inbound Windows Firewall rule for the LAN/Tailscale game server port."""
    import subprocess
    import sys

    if sys.platform != "win32":
        return False, "僅 Windows 系統需要設定 Windows 防火牆規則"
    p = int(port)
    rule_name = f"RPGM_LAN_Play_{p}"
    try:
        res = subprocess.run(
            [
                "netsh",
                "advfirewall",
                "firewall",
                "add",
                "rule",
                f"name={rule_name}",
                "dir=in",
                "action=allow",
                "protocol=TCP",
                f"localport={p}",
            ],
            capture_output=True,
            text=True,
            timeout=5.0,
            creationflags=subprocess.CREATE_NO_WINDOW,
        )
        if res.returncode == 0:
            return True, f"已新增 Windows 防火牆允許規則 (TCP Port {p})"
        # Request UAC elevation if not running as admin
        ps_cmd = (
            f"Start-Process netsh -ArgumentList 'advfirewall firewall add rule name=\"{rule_name}\" "
            f"dir=in action=allow protocol=TCP localport={p}' -Verb RunAs"
        )
        subprocess.Popen(
            ["powershell", "-NoProfile", "-Command", ps_cmd],
            creationflags=subprocess.CREATE_NO_WINDOW,
        )
        return True, f"已彈出系統管理員授權視窗，確認後即可放行 Port {p}"
    except Exception as exc:
        return False, f"防火牆設定失敗：{exc}"


def make_game_id(game_dir: str | Path) -> str:
    resolved = str(Path(game_dir).resolve())
    return hashlib.sha1(resolved.encode("utf-8")).hexdigest()[:10]


class GameLibrary:
    """Thread-safe JSON persistence for translated RPG Maker games."""

    def __init__(self, library_path: Path, covers_dir: Optional[Path] = None) -> None:
        self.library_path = library_path
        self.covers_dir = covers_dir or (library_path.parent / "covers")
        self._lock = threading.Lock()

    def _load_unlocked(self) -> List[Dict[str, Any]]:
        if not self.library_path.is_file():
            return []
        try:
            data = json.loads(self.library_path.read_text(encoding="utf-8"))
            if isinstance(data, list):
                return [item for item in data if isinstance(item, dict)]
        except Exception:
            pass
        return []

    def _save_unlocked(self, items: List[Dict[str, Any]]) -> None:
        self.library_path.parent.mkdir(parents=True, exist_ok=True)
        self.library_path.write_text(
            json.dumps(items, ensure_ascii=False, indent=2),
            encoding="utf-8",
        )

    def _resolve_cover_for_entry(self, entry: Dict[str, Any]) -> Optional[Path]:
        gid = str(entry.get("id", ""))
        cp = str(entry.get("cover_path", "")).strip()
        if cp:
            p = Path(cp)
            if p.is_file():
                return p
        if gid and self.covers_dir.is_dir():
            for ext in COVER_EXTENSIONS:
                cand = self.covers_dir / f"{gid}{ext}"
                if cand.is_file():
                    return cand
        gdir = str(entry.get("game_dir", "")).strip()
        if gdir:
            local = find_local_cover(gdir)
            if local is not None:
                return local
        return None

    def _enrich_entry(self, entry: Dict[str, Any]) -> Dict[str, Any]:
        out = dict(entry)
        gdir = str(out.get("game_dir", ""))
        out["exists"] = bool(gdir and Path(gdir).is_dir())
        if not out.get("rj_code") and gdir:
            out["rj_code"] = extract_rj_code(gdir)
        cover = self._resolve_cover_for_entry(out)
        out["has_cover"] = cover is not None
        out["cover_ver"] = int(out.get("updated_at") or 0)
        return out

    def list_games(self) -> List[Dict[str, Any]]:
        with self._lock:
            items = self._load_unlocked()
        result = [self._enrich_entry(item) for item in items]
        result.sort(key=lambda x: float(x.get("updated_at", 0)), reverse=True)
        return result

    def register_game(
        self,
        game_dir: str,
        *,
        cached_count: Optional[int] = None,
        has_backup: Optional[bool] = None,
    ) -> Dict[str, Any]:
        clean_dir = str(Path(game_dir).resolve())
        gid = make_game_id(clean_dir)
        title = read_game_title(clean_dir)
        engine = detect_engine(clean_dir)
        rj_code = extract_rj_code(clean_dir)
        now = time.time()

        with self._lock:
            items = self._load_unlocked()
            existing = next((x for x in items if x.get("id") == gid), None)
            if existing is None:
                entry: Dict[str, Any] = {
                    "id": gid,
                    "title": title,
                    "game_dir": clean_dir,
                    "engine": engine,
                    "rj_code": rj_code,
                    "cached_count": int(cached_count or 0),
                    "has_backup": bool(has_backup),
                    "updated_at": now,
                }
                items.append(entry)
            else:
                existing["title"] = title
                existing["game_dir"] = clean_dir
                existing["engine"] = engine
                if rj_code:
                    existing["rj_code"] = rj_code
                if cached_count is not None:
                    existing["cached_count"] = int(cached_count)
                if has_backup is not None:
                    existing["has_backup"] = bool(has_backup)
                existing["updated_at"] = now
                entry = dict(existing)
            self._save_unlocked(items)
        return self._enrich_entry(entry)

    def get_game(self, game_id: str) -> Optional[Dict[str, Any]]:
        with self._lock:
            items = self._load_unlocked()
        for item in items:
            if item.get("id") == game_id:
                return self._enrich_entry(item)
        return None

    def get_cover_path(self, game_id: str) -> Optional[Path]:
        with self._lock:
            items = self._load_unlocked()
        for item in items:
            if item.get("id") == game_id:
                return self._resolve_cover_for_entry(item)
        return None

    def save_cover_bytes(
        self,
        game_id: str,
        data: bytes,
        ext: str = ".jpg",
        *,
        source: str = "local",
    ) -> Path:
        norm_ext = ext.lower() if ext.startswith(".") else f".{ext.lower()}"
        if norm_ext not in COVER_EXTENSIONS:
            norm_ext = ".jpg"
        self.covers_dir.mkdir(parents=True, exist_ok=True)
        for old_ext in COVER_EXTENSIONS:
            old_p = self.covers_dir / f"{game_id}{old_ext}"
            if old_p.is_file() and old_ext != norm_ext:
                old_p.unlink()
        dest = self.covers_dir / f"{game_id}{norm_ext}"
        dest.write_bytes(data)

        now = time.time()
        with self._lock:
            items = self._load_unlocked()
            for item in items:
                if item.get("id") == game_id:
                    item["cover_path"] = str(dest)
                    item["cover_source"] = source
                    item["updated_at"] = now
                    break
            self._save_unlocked(items)
        return dest

    def ensure_dlsite_cover(
        self, game_id: str, *, force: bool = False
    ) -> Optional[Path]:
        game = self.get_game(game_id)
        if not game:
            return None
        if not force:
            existing = self.get_cover_path(game_id)
            if existing is not None:
                return existing
        rj_code = str(game.get("rj_code") or extract_rj_code(game.get("game_dir", ""))).strip()
        if not rj_code:
            return None
        fetched = fetch_dlsite_cover_bytes(rj_code)
        if not fetched:
            return None
        raw_bytes, ext = fetched
        return self.save_cover_bytes(game_id, raw_bytes, ext=ext, source="dlsite")

    def remove_game(self, game_id: str) -> bool:
        with self._lock:
            items = self._load_unlocked()
            new_items = [x for x in items if x.get("id") != game_id]
            if len(new_items) == len(items):
                return False
            self._save_unlocked(new_items)
            return True
