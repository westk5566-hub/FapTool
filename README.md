# RPG Maker MV/MZ 高速翻譯工具 v2.5 (Gemini R18 Web UI 版)

專為 **RPG Maker MV / MZ** 設計的開源路線 A 翻譯工具，支援 **Web UI（方案 B，可打包為單一 `.exe`）**、Tkinter 桌面版與 CLI，並針對 **Gemini 系列模型** 與 **DLsite R18 作品**進行深度優化。

## 核心功能
* **Web UI 現代化操作介面 (`web_app.py`)**：啟動後自動開啟瀏覽器，支援設定自動記憶 (`config.json`)。
* **Gemini 家族適配與成本預估 (`pricing.py`)**：
  * 內建 `gemini-3.8-flash`、`gemini-4-hydrogen`、`gemini-3.1-flash-lite`、`gemini-3.5-flash-lite`、`gemini-4-neon` 費率與思考強度 (`reasoning_effort`) 建議。
  * 支援「預估成本與時間」與「試譯 3 句 R18 預覽」。
* **高速多工與容錯 (`translator_api.py`)**：
  * 20 句批次打包、多組 API Key 輪詢、自動單句降級重試、失敗句追蹤與一鍵重試。
* **R18 極致色氣與狀聲詞強化 (`prompts.py`)**：
  * 強化呻吟嬌喘、重口淫語詞庫與狀聲詞音畫同步描寫，並支援 Pass 2 二次潤色與 AI 一鍵潤色。
* **思源黑體 (`Noto Sans TC`) 自動替換 (`font_manager.py`)**：
  * 寫回遊戲時自動備份原字型並替換為繁體中文字型，解決日文遊戲繁體缺字/拼裝字問題。
* **全自動 AI 術語表 (`rpgm_parser.py`)** & **雙欄對照編輯器 (`cache_db.py`)**。

## 安裝與執行

```bash
pip install -r requirements.txt

# 啟動 Web UI（推薦，自動開啟瀏覽器）
python web_app.py
```

### 打包為 Windows 單一執行檔 (`.exe`)
```bash
pip install pyinstaller
pyinstaller --onefile --add-data "web_ui;web_ui" --name RPGM_Translator web_app.py
```

## 執行測試
```bash
python3 -m unittest discover -s tests -v
```
