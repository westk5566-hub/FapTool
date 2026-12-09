# RPG Maker MV/MZ 高速翻譯工具 v2.5 (Node.js / Express Web UI)

專為 **RPG Maker MV / MZ** 設計的 Web UI 翻譯工具（已遷移至 Node.js + TypeScript + Express，監聽 Port 3000），針對 **Gemini 系列模型**進行翻譯流程與成本預估優化。

## 核心功能
* **Web UI 操作介面 (`server.ts` + `web_ui/index.html`)**：內建主控台、雙欄對照編輯器、術語表與 Prompt 管理、遊戲書庫與 HTML5 試玩入口。
* **Gemini 模型目錄與成本預估 (`src/lib/pricing.ts`)**：支援各模型費率、思考強度建議、`預估成本與時間` 與 `試譯 3 句 R18 預覽`。
* **高速多工翻譯引擎 (`src/lib/translator.ts`)**：支援多組 API Key 輪詢、批次打包、控制碼保護、單句降級重試、DeepSeek 備援與 Pass 2 潤色。
* **JSON 文本掃描、備份與寫回 (`src/lib/rpgmParser.ts`)**：支援 RPG Maker MV/MZ 資料庫與事件對話提取、自動折行、繁體字型替換 (`src/lib/fontManager.ts`) 與 QoL 外掛安裝 (`src/lib/qolPlugin.ts`)。
* **內建範例專案 (`demo_game/`)**：預設指向範例 RPG Maker MZ 結構與快取，開箱即可掃描、編輯與預覽。

## 啟動與測試

```bash
npm install
npm run dev      # 啟動於 http://0.0.0.0:3000
npm run build    # TypeScript 型別檢查
npm test         # 執行核心管線單元測試
```
