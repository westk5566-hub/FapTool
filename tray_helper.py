"""System tray & stealth console window helper for RPG Maker Translator Server."""

from __future__ import annotations

import sys
import threading
from typing import Callable, Optional, Tuple


def set_console_visible(visible: bool) -> bool:
    """Show or hide the Windows console window so other PC users don't see it."""
    if sys.platform != "win32":
        return False
    try:
        import ctypes

        hwnd = ctypes.windll.kernel32.GetConsoleWindow()
        if not hwnd:
            return False
        # SW_SHOW = 5, SW_HIDE = 0
        ctypes.windll.user32.ShowWindow(hwnd, 5 if visible else 0)
        return True
    except Exception:
        return False


class TrayController:
    """Manages an optional background system tray icon and console visibility."""

    def __init__(
        self,
        *,
        on_open_ui: Callable[[], None],
        on_open_lan: Callable[[], None],
        on_quit: Callable[[], None],
    ) -> None:
        self._on_open_ui = on_open_ui
        self._on_open_lan = on_open_lan
        self._on_quit = on_quit
        self._console_visible = True
        self._icon = None
        self._thread: Optional[threading.Thread] = None
        self._lock = threading.Lock()

    @property
    def active(self) -> bool:
        return self._icon is not None

    def hide_to_tray(self) -> Tuple[bool, str]:
        """Hide console window and ensure system tray icon is running."""
        console_hidden = set_console_visible(False)
        if console_hidden:
            self._console_visible = False

        with self._lock:
            if self._icon is not None:
                return True, "已縮小至系統匣背景運行"

            try:
                import pystray
                from PIL import Image, ImageDraw
            except ImportError:
                if console_hidden:
                    return True, "已隱藏命令列視窗於背景運行（安裝 pystray 與 pillow 可顯示系統匣圖示）"
                return False, "目前環境未安裝 pystray / pillow，且非 Windows 平台無法隱藏命令列"

            img = Image.new("RGBA", (64, 64), (15, 23, 42, 255))
            draw = ImageDraw.Draw(img)
            draw.rounded_rectangle((4, 4, 60, 60), radius=14, outline=(236, 72, 153, 255), width=4)
            draw.text((16, 20), "R18", fill=(56, 189, 248, 255))

            def _toggle_console(icon, item) -> None:
                self._console_visible = not self._console_visible
                set_console_visible(self._console_visible)

            def _quit(icon, item) -> None:
                try:
                    icon.stop()
                finally:
                    self._on_quit()

            menu = pystray.Menu(
                pystray.MenuItem("開啟翻譯控制台 (Web UI)", lambda i, it: self._on_open_ui(), default=True),
                pystray.MenuItem("開啟手機/Tailscale 遊戲庫", lambda i, it: self._on_open_lan()),
                pystray.MenuItem("顯示 / 隱藏命令列視窗", _toggle_console),
                pystray.Menu.SEPARATOR,
                pystray.MenuItem("完全結束伺服器", _quit),
            )
            icon = pystray.Icon("rpgm_translator", img, "RPGM Translator 背景運行中", menu)
            self._icon = icon
            self._thread = threading.Thread(target=icon.run, daemon=True)
            self._thread.start()
            return True, "已縮小至系統匣並隱藏命令列視窗"

    def stop(self) -> None:
        with self._lock:
            if self._icon is not None:
                try:
                    self._icon.stop()
                except Exception:
                    pass
                self._icon = None
