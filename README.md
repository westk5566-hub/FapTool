# FapTool v2.6 — RPG Maker MV/MZ 翻譯工作台與遠端無畫面串流平台

專為 **RPG Maker MV / MZ** 設計的在地化翻譯、多風格提示詞工作台、雙欄校對、安全外掛安裝與 **HTTPS 跨裝置遠端遊玩** 工具（Node.js + TypeScript + Express，**Windows 免安裝隨身版 + 私人雙軌自動更新**）。

完整功能說明與操作手冊請參閱：[`FEATURES_AND_GUIDE.md`](./FEATURES_AND_GUIDE.md)

## 從 GitHub 直接下載使用（Windows 免安裝版）

1. 開啟本倉庫右側的 **Releases** 頁面，下載最新版本 **`FapTool-v2.6.0-win-x64-portable.zip`**。
2. 解壓縮至任意資料夾（例如 `D:\Tools\FapTool\`），直接雙擊 **`FapTool.exe`** 啟動。
3. 系統匣常駐圖示與獨立工作台視窗會自動開啟，所有個人設定與金鑰皆存放於同目錄 `./data/` 內，不寫入系統登錄檔。

## 核心亮點
- **多風格翻譯提示詞庫（v2.6 新增）**：內建「預設風格（雙狀態直白 × 墮落重口）」與「輕量風格（柔情自然 × 忠實直譯 R18，避免三字經與低俗辱罵）」，支援在介面無限新增、複製、編輯與切換自訂風格，並自動同步套用於 Pass 1 主力翻譯、Pass 2 二次潤色、R18 試譯與單句 AI 潤色。
- **高速雙階段 Gemini 翻譯**：多組 API Key 輪詢、動態模型偵測、成本與耗時預估、防汙染攔截與一鍵補譯缺漏。
- **無痛寫回與安全外掛**：自動建立 `data_backup`、思源黑體繁體字型替換、7 項智慧安全 QoL 熱鍵外掛（排除自動／並列事件防卡動畫）、非破壞式選單翻譯外掛與一鍵匯出補丁 ZIP。
- **電腦零畫面跨裝置遠端遊玩**：背景串流至手機與其他電腦瀏覽器，自動雙向同步 MV/MZ 存檔，內建**一鍵開啟外網 HTTPS 通道（Cloudflare）**、5 分鐘單次配對 QR／6 位數配對碼、365 天已驗證裝置白名單與防跨機污染保護。
- **Windows 免安裝隨身版 + 私人雙軌自動更新**：支援連接您自己的私人（Private）GitHub 倉庫，偵測到新版時跳出通知由您決定是否更新，自動選擇**軌道 1（快速核心熱更新，~2 MB）**或**軌道 2（完整隨身版替換，完整保留 `./data/`）**。

## 開發與打包指令

```bash
npm install      # 安裝相依套件
npm run dev      # 啟動開發伺服器 (http://0.0.0.0:3000)
npm run lint     # TypeScript 型別檢查
npm test         # 執行核心單元測試
npm run bundle   # 打包純淨單檔 server.cjs + version.json（含隱私隔離檢查）
```

在 Windows 上手動建立免安裝隨身版雙軌發行包：
```powershell
.\scripts\package-windows.ps1
```
