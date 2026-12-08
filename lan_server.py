"""One-click LAN HTTP server for playing translated RPG Maker MV/MZ games on mobile or desktop browsers."""

from __future__ import annotations

import html
import json
import mimetypes
import re
import threading
import urllib.parse
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any, Dict, Optional

from library_manager import GameLibrary, find_web_root, get_lan_ip, get_lan_ips, get_tailscale_info
from qol_plugin import PLUGIN_JS_TEMPLATE, find_recollection_maps

_EXTRA_MIME_TYPES: Dict[str, str] = {
    ".html": "text/html; charset=utf-8",
    ".htm": "text/html; charset=utf-8",
    ".js": "application/javascript; charset=utf-8",
    ".mjs": "application/javascript; charset=utf-8",
    ".json": "application/json; charset=utf-8",
    ".css": "text/css; charset=utf-8",
    ".wasm": "application/wasm",
    ".ogg": "audio/ogg",
    ".ogg_": "application/octet-stream",
    ".m4a": "audio/mp4",
    ".m4a_": "application/octet-stream",
    ".mp3": "audio/mpeg",
    ".wav": "audio/wav",
    ".png": "image/png",
    ".png_": "application/octet-stream",
    ".rpgmvp": "application/octet-stream",
    ".rpgmvo": "application/octet-stream",
    ".rpgmvm": "application/octet-stream",
    ".jpg": "image/jpeg",
    ".jpeg": "image/jpeg",
    ".webp": "image/webp",
    ".svg": "image/svg+xml",
    ".ttf": "font/ttf",
    ".otf": "font/otf",
    ".woff": "font/woff",
    ".woff2": "font/woff2",
}


def _guess_mime(file_path: Path) -> str:
    ext = file_path.suffix.lower()
    if ext in _EXTRA_MIME_TYPES:
        return _EXTRA_MIME_TYPES[ext]
    guessed, _ = mimetypes.guess_type(str(file_path))
    return guessed or "application/octet-stream"


def _render_portal_html(library: GameLibrary, lan_ip: str, port: int) -> bytes:
    games = library.list_games()
    cards_html = []
    for g in games:
        gid = html.escape(str(g.get("id", "")))
        title = html.escape(str(g.get("title") or "未命名遊戲"))
        engine = html.escape(str(g.get("engine") or "MV/MZ"))
        rj_code = html.escape(str(g.get("rj_code") or ""))
        cached = int(g.get("cached_count") or 0)
        exists = bool(g.get("exists", False))
        has_cover = bool(g.get("has_cover", False))
        cover_ver = int(g.get("cover_ver") or 0)

        if has_cover:
            cover_html = (
                f'<img class="card-cover" src="/cover/{gid}?v={cover_ver}" '
                f'alt="{title}" loading="lazy" />'
            )
        else:
            cover_html = '<div class="card-cover placeholder">🎮</div>'

        rj_badge = f'<span class="badge rj">{rj_code}</span> ' if rj_code else ""
        if exists:
            action_btn = (
                f'<a class="play-btn" href="/play/{gid}/">▶ 開始遊玩</a>'
            )
            status_badge = f'{rj_badge}<span class="badge ok">{engine} · 已翻譯 {cached} 句</span>'
        else:
            action_btn = '<span class="play-btn disabled">目錄不存在</span>'
            status_badge = f'{rj_badge}<span class="badge warn">找不到遊戲目錄</span>'

        cards_html.append(
            f"""
            <div class="card">
              {cover_html}
              <div class="card-info">
                <div class="card-title">{title}</div>
                <div class="card-meta">{status_badge}</div>
              </div>
              <div class="card-action">{action_btn}</div>
            </div>
            """
        )

    if not cards_html:
        cards_block = (
            '<div class="empty">目前書庫尚無遊戲。<br>'
            "請先在電腦端翻譯工具掃描或寫回遊戲，即可在此一鍵遊玩！</div>"
        )
    else:
        cards_block = "\n".join(cards_html)

    page = f"""<!DOCTYPE html>
<html lang="zh-Hant">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1, maximum-scale=1, user-scalable=no">
  <title>RPG Maker 區網遊戲庫</title>
  <style>
    :root {{
      --bg: #0f172a; --card: #1e293b; --border: #334155;
      --text: #f1f5f9; --muted: #94a3b8; --accent: #38bdf8; --green: #22c55e;
    }}
    * {{ box-sizing: border-box; }}
    body {{
      margin: 0; padding: 18px 14px 40px;
      background: var(--bg); color: var(--text);
      font-family: "Noto Sans TC", "Microsoft JhengHei", system-ui, sans-serif;
    }}
    .wrap {{ max-width: 720px; margin: 0 auto; }}
    header {{ margin-bottom: 18px; }}
    h1 {{ font-size: 20px; margin: 0 0 6px; color: var(--accent); }}
    .sub {{ font-size: 13px; color: var(--muted); line-height: 1.5; }}
    .tip {{
      background: rgba(56, 189, 248, 0.1);
      border: 1px solid rgba(56, 189, 248, 0.3);
      border-radius: 10px; padding: 10px 12px;
      font-size: 12px; color: #bae6fd; margin-bottom: 16px; line-height: 1.5;
    }}
    .card {{
      background: var(--card); border: 1px solid var(--border);
      border-radius: 12px; padding: 12px; margin-bottom: 12px;
      display: flex; align-items: center; justify-content: space-between; gap: 12px;
    }}
    .card-cover {{
      width: 96px; height: 72px; border-radius: 8px; object-fit: cover;
      flex-shrink: 0; border: 1px solid var(--border); background: #0f172a;
    }}
    .card-cover.placeholder {{
      display: flex; align-items: center; justify-content: center;
      font-size: 26px; color: var(--muted);
    }}
    .card-info {{ min-width: 0; flex: 1; }}
    .card-title {{
      font-size: 15px; font-weight: 700; margin-bottom: 6px;
      word-break: break-word;
    }}
    .badge {{
      display: inline-block; font-size: 11px; padding: 3px 8px;
      border-radius: 999px; font-weight: 600; margin-bottom: 3px;
    }}
    .badge.rj {{ background: rgba(236, 72, 153, 0.18); color: #f9a8d4; }}
    .badge.ok {{ background: rgba(34, 197, 94, 0.16); color: #86efac; }}
    .badge.warn {{ background: rgba(239, 68, 68, 0.16); color: #fca5a5; }}
    .play-btn {{
      display: inline-block; text-decoration: none;
      background: var(--green); color: #052e16; font-weight: 700;
      font-size: 14px; padding: 10px 16px; border-radius: 10px;
      white-space: nowrap;
    }}
    .play-btn.disabled {{
      background: #475569; color: #cbd5e1; cursor: not-allowed;
    }}
    .empty {{
      text-align: center; padding: 36px 16px; color: var(--muted);
      background: var(--card); border: 1px dashed var(--border); border-radius: 12px;
      line-height: 1.7; font-size: 14px;
    }}
  </style>
</head>
<body>
  <div class="wrap">
    <header>
      <h1>🎮 RPG Maker 繁中遊戲庫（區網手機版）</h1>
      <div class="sub">區網位址：http://{html.escape(lan_ip)}:{port}/</div>
    </header>
    <div class="tip">
      💡 <b>手機操作提示：</b>進入遊戲後，畫面左上角會出現 <b>「⚙ QoL」</b> 懸浮按鈕，點擊即可展開觸控工具列（穿牆、倍速、回想房、全CG、無敵、秒勝、加錢滿血）。建議橫屏遊玩體驗更佳！
    </div>
    {cards_block}
  </div>
</body>
</html>"""
    return page.encode("utf-8")


def _render_play_shell_html(gid: str, title: str) -> bytes:
    safe_gid = html.escape(gid)
    safe_title = html.escape(title or "RPG Maker Game")
    page = f"""<!DOCTYPE html>
<html lang="zh-Hant">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1, maximum-scale=1, user-scalable=no, viewport-fit=cover">
  <title>{safe_title} - 網頁試玩</title>
  <style>
    * {{ box-sizing: border-box; }}
    html, body {{
      margin: 0; padding: 0; width: 100%; height: 100%;
      overflow: hidden; background: #000;
      font-family: -apple-system, BlinkMacSystemFont, "Noto Sans TC", sans-serif;
    }}
    #game-frame {{
      position: fixed; inset: 0; width: 100%; height: 100%;
      border: none; background: #000; z-index: 1;
    }}
    #outer-qol {{
      position: fixed;
      top: calc(12px + env(safe-area-inset-top, 0px));
      left: calc(12px + env(safe-area-inset-left, 0px));
      z-index: 999999;
      touch-action: manipulation;
    }}
    #qol-toggle {{
      display: inline-flex; align-items: center; justify-content: center;
      width: 48px; height: 48px; padding: 0;
      border-radius: 50%; border: 2px solid #ec4899;
      background: rgba(15, 23, 42, 0.92); color: #f472b6;
      font-size: 22px; font-weight: 900; cursor: pointer;
      -webkit-appearance: none; appearance: none;
      -webkit-tap-highlight-color: rgba(236, 72, 153, 0.35);
      box-shadow: 0 4px 14px rgba(0, 0, 0, 0.45);
    }}
    #qol-panel {{
      display: none; grid-template-columns: repeat(2, minmax(106px, 1fr));
      gap: 7px; margin-top: 8px;
      background: rgba(15, 23, 42, 0.95); border: 1px solid #475569;
      border-radius: 12px; padding: 10px;
      box-shadow: 0 10px 28px rgba(0, 0, 0, 0.65);
    }}
    #qol-panel.open {{ display: grid; }}
    .qol-btn {{
      display: block; width: 100%; min-height: 38px;
      background: #1e293b; color: #f8fafc;
      border: 1px solid #334155; border-radius: 8px;
      padding: 8px 10px; font-size: 13px; font-weight: 600;
      cursor: pointer; text-align: center;
      -webkit-appearance: none; appearance: none;
      touch-action: manipulation;
    }}
    .qol-btn:active {{ background: #334155; }}
    .qol-back {{
      grid-column: span 2;
      display: block; text-decoration: none; text-align: center;
      background: #0f172a; color: #94a3b8;
      border: 1px solid #334155; border-radius: 8px;
      padding: 7px 10px; font-size: 12px; font-weight: 600;
    }}
    #outer-toast {{
      position: fixed;
      top: calc(12px + env(safe-area-inset-top, 0px));
      right: calc(12px + env(safe-area-inset-right, 0px));
      z-index: 999999; pointer-events: none; opacity: 0;
      background: rgba(15, 23, 42, 0.92); color: #f472b6;
      border: 1px solid #ec4899; border-radius: 8px;
      padding: 8px 14px; font-size: 13px; font-weight: 700;
      transition: opacity 0.25s;
    }}
  </style>
</head>
<body>
  <iframe id="game-frame" src="/game/{safe_gid}/" allow="autoplay; fullscreen" allowfullscreen></iframe>
  <div id="outer-qol">
    <button id="qol-toggle" type="button">Q</button>
    <div id="qol-panel">
      <button class="qol-btn" type="button" data-act="toggleWalkThrough">穿牆開關</button>
      <button class="qol-btn" type="button" data-act="cycleSpeed">遊戲倍速</button>
      <button class="qol-btn" type="button" data-act="warpRecollection">傳送回想</button>
      <button class="qol-btn" type="button" data-act="unlockAllSwitches">解鎖全CG</button>
      <button class="qol-btn" type="button" data-act="toggleGodMode">主角無敵</button>
      <button class="qol-btn" type="button" data-act="instantWinBattle">戰鬥秒勝</button>
      <button class="qol-btn" type="button" data-act="giveGoldAndHeal">加錢滿血</button>
      <button class="qol-btn" type="button" data-act="syncPcSaves">同步電腦存檔</button>
      <button class="qol-btn" type="button" data-act="triggerMenu" style="grid-column:span 2">選單 / 返回 (ESC)</button>
      <a class="qol-back" href="/">← 返回遊戲庫</a>
    </div>
  </div>
  <div id="outer-toast"></div>
  <script>
    window.__R18_QOL_OUTER__ = true;
    var frame = document.getElementById("game-frame");
    var toggleBtn = document.getElementById("qol-toggle");
    var panel = document.getElementById("qol-panel");
    var toastEl = document.getElementById("outer-toast");
    var toastTimer = null;

    function showOuterToast(msg) {{
      toastEl.textContent = msg;
      toastEl.style.opacity = "1";
      clearTimeout(toastTimer);
      toastTimer = setTimeout(function() {{ toastEl.style.opacity = "0"; }}, 2200);
    }}

    function callQoL(action) {{
      try {{
        var cw = frame.contentWindow;
        var api = cw && cw.__R18_QOL_API__;
        if (!api || typeof api[action] !== "function") {{
          showOuterToast("遊戲尚在載入引擎，請稍候 1~2 秒再試");
          return;
        }}
        api[action]();
        try {{ cw.focus(); }} catch (_) {{}}
      }} catch (err) {{
        showOuterToast("操作失敗：" + err);
      }}
    }}

    function bindFastTap(el, fn) {{
      var last = 0;
      function run(ev) {{
        var now = Date.now();
        if (now - last < 240) return;
        last = now;
        if (ev) {{
          ev.stopPropagation();
          if (ev.cancelable) ev.preventDefault();
        }}
        fn(ev);
      }}
      el.addEventListener("touchend", run, {{ passive: false }});
      el.addEventListener("click", run);
    }}

    bindFastTap(toggleBtn, function() {{
      panel.classList.toggle("open");
    }});

    document.querySelectorAll(".qol-btn").forEach(function(btn) {{
      bindFastTap(btn, function() {{
        callQoL(btn.getAttribute("data-act"));
      }});
    }});
  </script>
</body>
</html>"""
    return page.encode("utf-8")


class LanGameServer:
    """Manages a background ThreadingHTTPServer for LAN HTML5 gameplay."""

    def __init__(self, library: GameLibrary) -> None:
        self.library = library
        self._lock = threading.Lock()
        self._server: Optional[ThreadingHTTPServer] = None
        self._thread: Optional[threading.Thread] = None
        self._port: int = 8888

    def start(self, port: int = 8888) -> Dict[str, Any]:
        with self._lock:
            if self._server is not None:
                return self.status()

            library = self.library
            parent_ref = self

            class _ReusableThreadingHTTPServer(ThreadingHTTPServer):
                allow_reuse_address = True
                daemon_threads = True

            class _LanHandler(BaseHTTPRequestHandler):
                def log_message(self, format: str, *args: Any) -> None:
                    return

                def do_HEAD(self) -> None:
                    self._handle_request(send_body=False)

                def do_GET(self) -> None:
                    self._handle_request(send_body=True)

                def do_POST(self) -> None:
                    parsed = urllib.parse.urlparse(self.path)
                    path = parsed.path
                    if path.startswith("/game/"):
                        rest = path[len("/game/"):]
                        parts = rest.split("/", 1)
                        gid = parts[0]
                        rel_raw = urllib.parse.unquote(parts[1]).lstrip("/") if len(parts) > 1 else ""
                        if rel_raw == "__r18_saves/write":
                            game = library.get_game(gid)
                            if not game:
                                self.send_error(404, "Game not found")
                                return
                            qs = urllib.parse.parse_qs(parsed.query)
                            name = (qs.get("name") or [""])[0].strip()
                            if not re.fullmatch(r"[A-Za-z0-9_-]{1,32}", name):
                                self.send_error(400, "Invalid save name")
                                return
                            length = int(self.headers.get("Content-Length", "0") or 0)
                            body = self.rfile.read(min(length, 16 * 1024 * 1024))
                            try:
                                web_root = find_web_root(game["game_dir"]).resolve()
                                save_dir = web_root / "save"
                                save_dir.mkdir(parents=True, exist_ok=True)
                                ext = "rmmzsave" if game.get("engine") == "MZ" else "rpgsave"
                                (save_dir / f"{name}.{ext}").write_bytes(body)
                                resp = json.dumps({"ok": True}).encode("utf-8")
                                self._send_bytes(resp, "application/json; charset=utf-8", no_cache=True)
                            except Exception as exc:
                                err_body = json.dumps({"ok": False, "error": str(exc)}, ensure_ascii=False).encode("utf-8")
                                self.send_response(500)
                                self.send_header("Content-Type", "application/json; charset=utf-8")
                                self.send_header("Content-Length", str(len(err_body)))
                                self.end_headers()
                                self.wfile.write(err_body)
                            return
                    self.send_error(404, "Not found")

                def _send_bytes(
                    self,
                    data: bytes,
                    mime: str,
                    *,
                    no_cache: bool = False,
                    send_body: bool = True,
                ) -> None:
                    total = len(data)
                    range_hdr = self.headers.get("Range")
                    if range_hdr and range_hdr.startswith("bytes="):
                        spec = range_hdr[len("bytes="):].split(",", 1)[0].strip()
                        if "-" in spec:
                            s_str, e_str = spec.split("-", 1)
                            try:
                                start = int(s_str) if s_str else 0
                                end = int(e_str) if e_str else total - 1
                                if s_str == "" and e_str:
                                    # suffix range: bytes=-500
                                    start = max(0, total - int(e_str))
                                    end = total - 1
                                start = max(0, start)
                                end = min(total - 1, end)
                                if start <= end and total > 0:
                                    chunk = data[start : end + 1]
                                    self.send_response(206)
                                    self.send_header("Content-Type", mime)
                                    self.send_header("Accept-Ranges", "bytes")
                                    self.send_header(
                                        "Content-Range", f"bytes {start}-{end}/{total}"
                                    )
                                    self.send_header("Content-Length", str(len(chunk)))
                                    self.end_headers()
                                    if send_body:
                                        try:
                                            self.wfile.write(chunk)
                                        except (BrokenPipeError, ConnectionResetError):
                                            pass
                                    return
                            except ValueError:
                                pass

                    self.send_response(200)
                    self.send_header("Content-Type", mime)
                    self.send_header("Accept-Ranges", "bytes")
                    if no_cache:
                        self.send_header("Cache-Control", "no-cache")
                    self.send_header("Content-Length", str(total))
                    self.end_headers()
                    if send_body:
                        try:
                            self.wfile.write(data)
                        except (BrokenPipeError, ConnectionResetError):
                            pass

                def _handle_request(self, *, send_body: bool) -> None:
                    parsed = urllib.parse.urlparse(self.path)
                    path = parsed.path

                    if path in ("/", "/index.html"):
                        body = _render_portal_html(
                            library, get_lan_ip(), parent_ref._port
                        )
                        self._send_bytes(
                            body,
                            "text/html; charset=utf-8",
                            no_cache=True,
                            send_body=send_body,
                        )
                        return

                    if path.startswith("/cover/"):
                        gid = path[len("/cover/"):].split("/", 1)[0].strip()
                        cover_p = library.get_cover_path(gid) if gid else None
                        if not cover_p or not cover_p.is_file():
                            self.send_error(404, "Cover not found")
                            return
                        self._send_bytes(
                            cover_p.read_bytes(),
                            _guess_mime(cover_p),
                            no_cache=True,
                            send_body=send_body,
                        )
                        return

                    if path.startswith("/play/"):
                        gid = path[len("/play/"):].split("/", 1)[0].strip()
                        game = library.get_game(gid) if gid else None
                        if not game:
                            self.send_error(404, "Game not found in library")
                            return
                        body = _render_play_shell_html(gid, str(game.get("title") or ""))
                        self._send_bytes(
                            body,
                            "text/html; charset=utf-8",
                            no_cache=True,
                            send_body=send_body,
                        )
                        return

                    if path.startswith("/game/"):
                        rest = path[len("/game/"):]
                        parts = rest.split("/", 1)
                        gid = parts[0]
                        if not gid:
                            self.send_error(404, "Game ID missing")
                            return
                        if len(parts) == 1:
                            # Redirect /game/<id> -> /game/<id>/ so relative paths work
                            self.send_response(302)
                            self.send_header("Location", f"/game/{gid}/")
                            self.end_headers()
                            return

                        game = library.get_game(gid)
                        if not game:
                            self.send_error(404, "Game not found in library")
                            return

                        rel_raw = urllib.parse.unquote(parts[1]).lstrip("/")
                        if not rel_raw:
                            rel_raw = "index.html"

                        # Always serve latest QoL script for both auto-injected and plugin-loaded requests
                        if rel_raw in ("__r18_qol_auto.js", "js/plugins/R18Translator_QoL.js"):
                            map_id = 0
                            try:
                                maps = find_recollection_maps(game["game_dir"])
                                if maps:
                                    map_id = int(maps[0]["id"])
                            except Exception:
                                pass
                            js_code = PLUGIN_JS_TEMPLATE.replace(
                                "__RECOLLECTION_MAP_ID__", str(map_id)
                            ).encode("utf-8")
                            self._send_bytes(
                                js_code,
                                "application/javascript; charset=utf-8",
                                no_cache=True,
                                send_body=send_body,
                            )
                            return

                        try:
                            web_root = find_web_root(game["game_dir"]).resolve()
                        except FileNotFoundError:
                            self.send_error(404, "Game web root not found")
                            return

                        if rel_raw.startswith("__r18_saves/"):
                            save_dir = web_root / "save"
                            qs = urllib.parse.parse_qs(parsed.query)
                            name = (qs.get("name") or [""])[0].strip()
                            if rel_raw == "__r18_saves/list":
                                files_map: Dict[str, str] = {}
                                total_cnt = 0
                                if save_dir.is_dir():
                                    for sf in sorted(save_dir.iterdir()):
                                        if sf.is_file() and sf.suffix.lower() in (".rpgsave", ".rmmzsave"):
                                            total_cnt += 1
                                            if sf.suffix.lower() == ".rpgsave":
                                                try:
                                                    files_map[sf.stem] = sf.read_text(encoding="utf-8", errors="replace")
                                                except Exception:
                                                    pass
                                payload = json.dumps(
                                    {"total": total_cnt, "files": files_map}, ensure_ascii=False
                                ).encode("utf-8")
                                self._send_bytes(
                                    payload,
                                    "application/json; charset=utf-8",
                                    no_cache=True,
                                    send_body=send_body,
                                )
                                return
                            if not re.fullmatch(r"[A-Za-z0-9_-]{1,32}", name):
                                self.send_error(400, "Invalid save name")
                                return
                            cand = None
                            for ext in (".rmmzsave", ".rpgsave"):
                                p = save_dir / f"{name}{ext}"
                                if p.is_file():
                                    cand = p
                                    break
                            if rel_raw == "__r18_saves/exists":
                                payload = json.dumps({"exists": cand is not None}).encode("utf-8")
                                self._send_bytes(
                                    payload,
                                    "application/json; charset=utf-8",
                                    no_cache=True,
                                    send_body=send_body,
                                )
                                return
                            if rel_raw == "__r18_saves/read":
                                if cand is None:
                                    self.send_error(404, "Save not found")
                                    return
                                self._send_bytes(
                                    cand.read_bytes(),
                                    "application/octet-stream",
                                    no_cache=True,
                                    send_body=send_body,
                                )
                                return

                        target = (web_root / rel_raw).resolve()
                        if not target.is_relative_to(web_root):
                            self.send_error(403, "Forbidden")
                            return
                        if target.is_dir():
                            target = (target / "index.html").resolve()
                        if not target.is_file():
                            self.send_error(404, "File not found")
                            return

                        mime = _guess_mime(target)
                        data = target.read_bytes()

                        # Inject auto QoL fallback script into game index.html
                        if target.name.lower() == "index.html" and target.parent == web_root:
                            try:
                                text = data.decode("utf-8", errors="replace")
                                tag = '<script src="__r18_qol_auto.js" defer></script>'
                                if "__r18_qol_auto.js" not in text:
                                    if re.search(r"</body>", text, re.IGNORECASE):
                                        text = re.sub(
                                            r"</body>",
                                            tag + "\n</body>",
                                            text,
                                            count=1,
                                            flags=re.IGNORECASE,
                                        )
                                    else:
                                        text += "\n" + tag
                                    data = text.encode("utf-8")
                            except Exception:
                                pass

                        no_cache = target.suffix.lower() in (".html", ".json", ".js")
                        self._send_bytes(
                            data,
                            mime,
                            no_cache=no_cache,
                            send_body=send_body,
                        )
                        return

                    self.send_error(404, "Not found")

            server = _ReusableThreadingHTTPServer(("0.0.0.0", int(port)), _LanHandler)
            self._server = server
            self._port = int(server.server_address[1])
            thread = threading.Thread(target=server.serve_forever, daemon=True)
            self._thread = thread
            thread.start()
            return self.status()

    def stop(self) -> Dict[str, Any]:
        with self._lock:
            if self._server is not None:
                try:
                    self._server.shutdown()
                    self._server.server_close()
                except Exception:
                    pass
                self._server = None
                self._thread = None
            return self.status()

    def status(self) -> Dict[str, Any]:
        running = self._server is not None
        lan_ips = get_lan_ips()
        lan_ip = lan_ips[0]
        ts = get_tailscale_info()
        ts_ip = ts.get("ip", "")
        ts_dns = ts.get("dns", "")
        return {
            "running": running,
            "port": self._port,
            "lan_ip": lan_ip,
            "lan_ips": lan_ips,
            "url": f"http://{lan_ip}:{self._port}/" if running else "",
            "tailscale_ip": ts_ip,
            "tailscale_dns": ts_dns,
            "tailscale_url": f"http://{ts_ip}:{self._port}/" if (running and ts_ip) else "",
            "tailscale_dns_url": f"http://{ts_dns}:{self._port}/" if (running and ts_dns) else "",
        }
