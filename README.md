# FapTool v3.0.18

專為 **RPG Maker MV / MZ**、**WOLF RPG** 與 **ADV 視覺小說／拔作（KiriKiri / XP3、Artemis / PFS、TyranoScript、Ren'Py）** 打造的繁體中文 AI 翻譯工作台、本機 AI 診斷修復 Agent、安全外掛與跨裝置遠端遊玩工具（Windows x64 免安裝隨身版）。

---

## 快速開始（Windows 免安裝版）

1. 至右側 **Releases** 下載最新 **`FapTool-v3.0.18-win-x64-portable.zip`**。
2. 解壓至任意資料夾（例如 `D:\Tools\FapTool\`），雙擊 **`FapTool.exe`** 啟動。
3. 所有設定、API Key 與翻譯快取皆保存在同目錄 `./data/`，不寫入系統登錄檔。

---

## 主要功能

| 模組 | 支援內容 |
| --- | --- |
| **多引擎翻譯** | RPG Maker MV / MZ、WOLF RPG（含 `Data.wolf` 自動解包與 LZ4／WolfPro）、KiriKiri（散檔與 `.xp3` 無損寫回）、Artemis（`root.pfs`／`root.pfs.000`～`002` 免解包直讀與遞增補丁封包無損寫回）、TyranoScript、Ren'Py |
| **雙階段 AI 翻譯** | Gemini／OpenAI 相容 API 輪詢、自選「初翻＋潤色」或「僅主力翻譯」、DeepSeek 失敗自動補譯、多風格提示詞庫、無術語表 ADV 角色名自動鎖定、KiriKiri 控制代碼零 Token 過濾 |
| **雙欄校對編輯** | 原文／主力／潤色／備援／最終語句五欄同屏對照、一鍵套用、篩選失敗或含控制碼句子、手動補譯與批次套用術語表 |
| **本機 AI 修復 Agent** | 遊玩報錯橫幅一鍵「AI 診斷與修復」與工作台「AI 修復」分頁雙入口，共用現有金鑰池並可指定高推理模型；自動排查 `:end` 腳本報錯、畫面與外掛漏翻、控制碼錯位及外掛 JS 修補，提供零 Token 靜態快速健檢、繁中根因與 Unified Diff 差異預覽、語法安全閘門、自動備份快照與一鍵無損回滾 |
| **安全外掛與字型** | RPG Maker 7 項 QoL 熱鍵（含僅移動／戰鬥加速與全情境文字瞬顯）、非破壞選單翻譯、思源黑體替換；**KiriKiri／Artemis 安全 CG／回想全開（`F8` 切換／還原，不更動音量設定）**；商業作免轉區啟動（Locale Emulator / Remulator） |
| **ADV 小說 PDF** | 將已翻譯的 ADV 劇本自動排版為附封面與目錄的 B5 繁體輕小說 PDF（直接存於遊戲資料夾） |
| **手機與遠端遊玩** | 區網與一鍵 Cloudflare HTTPS 外網通道、QR 配對與遠端僅限遊玩安全鎖、MV/MZ 存檔雙向同步、ADV／WOLF／Unity WebGL 滿版比例串流與虛擬手把、**手機關閉自動關閉主機遊戲＋防卡死自癒重開** |
| **自動更新** | 內建工作台右上角「更新」與 5 章節精簡「使用教學」，支援雙軌更新並保留 `./data/` |

---

## 外掛快捷鍵速查

- **RPG Maker MV / MZ**：`Ins` 穿牆、`F6` 智慧倍速（僅人物移動與戰鬥加速，文字全情境瞬間顯示）、`F7` 回想室傳送／返回、`F8` 安全全開關／CG 切換與還原、`F9` 無敵、`F10` 戰鬥秒勝、`F11` 滿血加錢。
- **KiriKiri／Artemis**：`F8`（或手機 `Q` 選單「安全全開 CG／回想」）一鍵切換全開／精確還原原存檔，不更動音量與系統設定；**KiriKiri 另支援 `F9` 遊戲內即時切換遠端字體大小（100%～155%）**。

---

## 更新重點

- **v3.0.18**：徹底根治 **RPG Maker MZ `UskCsvLoader.js`＋`ExternMessage.js` 跳出 `スクリプトが :endタグ で閉じられていません。`**、**`MessageAlignCenter.js` 樓層標題漏翻**與 **本機 AI 診斷 SSE 提早中斷**三大實測問題：① **執行期 `UskCsvLoader` 動態防呆升級（`GUARD_VER = 3018`）**：針對透過 `UskCsvLoader.js` 繞過 `$externMessage.setup()` 非同步寫入 `$externMessage._map` 的外部 CSV（如《迷宮街ダイダレイア》`data/unique/*.csv`），於 `Game_Interpreter.prototype.command101` 與 `getValue`/`add` 階段自動檢查並就地閉合未配對的 `:script`/`:end`（即使遇到後續 `:face`／`:page` 等指令也會精準插入 `:end`，並修正多行儲存格於原欄位收尾），完全杜絕執行期跳窗報錯；② **磁碟 CSV 跨欄 `:script` 保護與深層自癒**：修復多行儲存格跨欄開啟 `:script` 狀態遺失、列欄位數偏移未整列還原與缺少寫回後 `:script`/`:end` 成對驗證問題，且當 `faptool_extra_backup/` 曾留存舊版瑕疵時自動優先改採乾淨的 `data_backup/` 自我修復；③ **`MessageAlignCenter.js` 控制碼與動態樓層標題翻譯**：保護 `\ac`/`\al`/`\ar` 對齊控制碼，並升級 `FapTool_MenuTranslate.js`（v3.0.18 自動無損升級）支援剝離 `】ac`/`\ac` 與 `- ... -` 裝飾框後遞迴比對樓層數字（如 `ダイダレイアの迷宮 0階`）；④ **修正 Node 20/22 本機 AI 診斷 SSE 誤中止**：改監聽 `res.on('close')`（非 `req.on('close')`）並加入 15 秒 SSE 心跳保活、拉長代理推理逾時至 120 秒，同步補齊 Artemis 文本副檔名（`.iet`/`.ipt`/`.tbl`/`.art`）至 AI 修復沙盒。
- **v3.0.17**：新增 **本機 AI 診斷與修復 Agent（雙入口觸發、差異預覽、語法安全閘門與一鍵無損回滾）**：① **全方位問題排查與修補**：支援多輪唯讀沙盒探勘（比對原始備份、跨檔案關鍵字檢索、檢查外掛與翻譯快取），自動診斷並修復遊戲崩潰與 `:script`／`:end` 標籤未閉合報錯、補齊畫面與外掛硬編碼漏翻字串（自動持久化至 `faptool_agent_runtime_dict.json` 並跨版本保留於 `FapTool_MenuTranslate.js` v3.0.17）、修復控制碼／動態變數佔位符錯位，以及精準錨點修補資料檔或外掛 JS；② **零 Token 靜態快速健檢**：免消耗 API 額度即可掃描 JSON 損毀、外掛 JS 語法錯誤與未閉合 `:script`／`:end` 區塊，若存在乾淨備份更可直接產出快速修復差異預覽；③ **雙入口一鍵串接與遠端安全隔離**：於遊戲遊玩報錯橫幅與串流 `Q` 選單新增「**AI 診斷與修復**」（本機一鍵帶入執行期報錯堆疊與未譯日文樣本跳轉至工作台「**AI 修復**」分頁；手機／遠端裝置回報則安全排入主機待處理佇列，嚴格隔離遠端寫檔權限）；④ **共用金鑰池＋高推理模型＋原子快照回滾**：直接共用現有主力／潤色／備援金鑰池（支援自動繼承或指定專用高推理模型與思考強度），所有修補提案皆先通過 `JSON.parse`、`vm.Script`、`:end` 成對與控制碼預檢，經使用者檢視繁體中文根因與 Unified Diff 勾選確認後，自動建立 `.faptool_repair_snapshots/` 備份快照並支援隨時一鍵無損回滾。
- **v3.0.16**：**全棧效能與記憶體深度優化**：① **翻譯快取 O(1) 直查與防汙染記憶化**：`TranslationCache` 記憶體改以 `targetLang + sourceText` 直接索引（省去讀取／校對／寫回時成千上萬次重複 SHA-256 雜湊計算，僅於寫入新句子時延遲計算 `sourceHash` 保持磁碟格式 100% 相容），並以 `WeakMap` 快取防汙染正則驗證結果；② **高併發靜態資源驗證零磁碟讀取**：`loadConfig` 新增防競爭條件（50ms racy-filesystem 保護）的 `mtimeMs + size` 記憶體快取與安全複本隔離，大幅降低網頁／手機遊玩載入數百個圖片與音訊請求時的同步 JSON 解析開銷；③ **雙欄校對編輯器極速分頁與檢索**：`/api/editor/search` 改為前置篩選＋僅對當前分頁切片解析多階段譯文（2 萬句大型專案物件配置降低 99%），並為無控制碼字串加入關鍵字檢索短路加速；④ **遊戲內 60 FPS 執行期選單翻譯快取**：`FapTool_MenuTranslate.js`（升級至 `v3.0.16`）新增上限 4,096 筆的 O(1) 顯示結果快取，消除 HUD／狀態列每幀重繪 `drawText`／`drawTextEx` 時的重複正則與 `%1` 樣板掃描；⑤ **動態子目錄指紋與前端智慧輪詢**：`fastScanner` 升級 `parserVer:4` 動態納入任意非媒體自訂文本子目錄指紋，前端狀態輪詢新增背景分頁節流、閒置退避、日誌差異比對與翻譯完成自動刷新。
- **v3.0.15**：新增 **完整 `window.alert`／執行期／漏翻診斷報告**、**大幅擴充 RPG Maker MV/MZ 文本提取與執行期翻譯覆蓋率**並**全面優化核心效能**：① **一鍵擷取 `window.alert` 精確堆疊與執行期上下文**：攔截插件呼叫 `window.alert(...)`（如 `スクリプトが :endタグ で閉じられていません。`），自動擷取精確插件檔名／行號堆疊、執行中 `$gameMap._interpreter`（含子事件）前後指令、`$externMessage` 未閉合鍵值、啟用外掛清單、螢幕未翻譯日文樣本與伺服器端檔案結構掃描（`GET /api/games/:gid/diagnostics`），並於 `Q` 外掛選單新增「**除錯／漏翻診斷報告**」一鍵複製按鈕；② **全面補齊漏翻文本提取**：放寬外部 `.txt`／自訂 `.json` 掃描至任意非媒體子目錄（不再漏掉 `events/`、`scenes/`、`quest/`、`custom/` 等資料夾）、支援多欄 CSV 帶 `[ID]`／`<tag>` 前綴列的文字欄與 `.txt` 安全 `key: value` 行、擴充插件 JS 唯讀掃描（涵蓋三元運算子、UI 標籤陣列、靜態反引號字串、`return` 字串與多行插件參數）、擴充 MV `356` 文字指令、保護日文 `ExternMessage` `[MessageID]` 避免誤譯導致漏字或殘留 `]`，並升級 `FapTool_MenuTranslate.js` 支援首尾控制碼（`\C[2]...\C[0]`）、括號後綴動態比對與 MZ `setSpeakerName`；③ **全面程式碼優化**：`libraryLan` 靜態資源與檔案自癒新增 `mtimeMs+size` 記憶快取與引擎偵測 TTL 快取大幅降低重複磁碟 I/O，並統一共用 `:end` 冒號指令正則。
- **v3.0.14**：徹底根治 **RPG Maker MV/MZ `ExternMessage.js`（如《迷宮街ダイダレイア》）進入場景時跳出 `スクリプトが :endタグ で閉じられていません。`** 四大真正根因：① **修正執行期 CSV 解析器誤切 `\"` 導致 `:end` 被截斷**：修正 `__r18_save_sync.js`／`FapTool_MenuTranslate.js` 內建 `parseSafeExternCsv` 在遇到 JavaScript 函式參數 `\",`（如 `callCommand(this, \"A\", \"B\")`）或行尾 `\"\n` 時誤提前結束引號儲存格而把 `:end` 切到下一行的致命錯誤，改為完整相容原生 `ExternMessage.js` `\"` 跳脫；② **完整支援 `:script[immediate]` 與多欄／多行儲存格**：冒號指令正則補齊 `[` 參數語法（完整保護 `:script[immediate]`、`:face[...]`、`:name[...]`、`:page`、`:end`），CSV 解析與寫回支援單行多欄（`id,:script[immediate],code,:end`）、續行與多行儲存格內逐行分離翻譯（僅翻對話行、原樣保留 `:script...`～`:end` 與 JS 雙引號不轉成 `”` 或 `\""`）；③ **強化自癒與快取**：外部檔案自癒新增 `data_backup/` 備援回溯、修正 `libraryLan` 覆寫 `Cache-Control: no-store` 問題；④ **執行期 FailSafe 兜底**：於 `$externMessage.setup` 執行後自動正規化 `this._map` 內 `\r\n` 與 `:script`／`:end` 對齊與閉合，確保永遠不再跳出未閉合腳本警告。
- **v3.0.13**：徹底修復 **RPG Maker MV/MZ 劇情插件遊玩時跳出 `スクリプトが :endタグ で閉じられていません。` 警告錯誤**：① **全面保護冒號指令與 `:script ... :end` 腳本區塊**：在標準事件指令（`Map*.json`／`CommonEvents.json`／`Troops.json` 跨頁連續 `401`/`405` 顯示文字、`102` 選項、`357` 插件參數與 `note` 備註）、外部 `.txt`／`.csv`／自訂 `.json` 劇本檔與執行期 `FapTool_MenuTranslate.js` 全面排除 `:script`／`:eval`／`:js`～`:end` 區塊及所有 `:tag` 指令行（不再誤將 `:end` 或腳本內日文送出翻譯），同時自動將譯文中意外出現在句首的半形 `:` 轉為全形 `：` 防止誤觸發未閉合指令；② **已寫回遊戲免重翻即時自癒**：新增 `data/*.json`（對照 `data_backup/`）與外部 `.txt`／`.csv`／自訂 `.json`（對照 `faptool_extra_backup/`）網頁啟動即時自癒，更新後重新整理遊戲即可自動還原先前被誤譯的 `:script`／`:end` 標籤並保留原有中文對話翻譯。
- **v3.0.12**：徹底修復 **Artemis Engine（如《PRISON_ACADEMIA／監獄アカデミア》）可進入主選單但點「開始遊戲」立即閃退**與 **RPG Maker MV/MZ `DRS_AllDataExtractor.js` 網頁啟動 `SyntaxError: Unexpected end of JSON input`**兩項關鍵問題：① **Artemis 開始遊戲閃退根治（補丁版本升級至 v11）**：杜絕下載／寫入 OpenType 可變字型（`NotoSansTC[wght].ttf` 含 `fvar` 表，會在 2015–2018 舊版 Artemis 進入第一句對話渲染字形時閃退），改為優先離線解包 Windows 原生靜態正黑體（`msjh.ttc` → 靜態 `.ttf`）或下載靜態 `NotoSansTC-Regular.ttf` 並嚴格驗證 `.ttf`/`.otf` 格式一致且自動清理舊版可變字型快取；修正 Shift-JIS `.ast` 劇情腳本寫回未經 `0x5C`「ダメ文字」安全解碼導致進入第一章即觸發 Lua 字串語法錯誤問題；嚴格限制 `.ast` 僅翻譯明確對話／選項／人名區塊，杜絕誤譯 `fg`／`vo`／`chara`／`pose` 等日文內部指令參數；修正執行期 `mw_name`／`tag.name` 掛鉤誤覆寫 `a.name`／第一參數角色語音查詢鍵導致 `csv` 查表 `nil` 崩潰問題；並強化 `.asb` 內嵌 Shift-JIS `[lua]` 解碼、移除單段 `[print]` 殘留換行與限制 `.lua`／`.asb` 僅縮放明確字體大小屬性；② **RPG Maker MV/MZ 瀏覽器 `fs.readFileSync` 真實同步載入**：升級 `__r18_save_sync.js` 內建 `require('fs')` 墊片為同源同步 XHR 讀取並回傳支援 `.toString('utf8')` 的類 Node `Buffer` 物件與安全 JSON 回退，徹底解決 `DRS_AllDataExtractor.js` 啟動報 `Unexpected end of JSON input`。
- **v3.0.11**：全面修復五項重大問題：① **所有 ADV 遊戲動畫／影片場景畫面全黑但文字正常**（Windows 遠端串流全面升級為 `PerMonitorAwareV2`＋未遮蔽視窗優先採用 DWM 合成 `CopyFromScreen(SourceCopy | CaptureBlt)` 擷取 DirectShow／EVR／VMR／D3D 影片層與透明對話框，並自動偵測／復原黑背景動畫幀；同步修正 KiriKiri `Override.tjs` 誤攔無參數 `[playvideo]` 導致本機過場動畫全黑問題）；② **Artemis Engine（如《PRISON_ACADEMIA》）啟動畫面全黑完全無反應**（新增 Shift-JIS `0x5C`「ダメ文字」安全解碼器避免轉碼 UTF-8 後產生 `"機能\"` 未閉合字串語法錯誤；移除會將角色 `0` 覆蓋為無效按鍵且干擾 C++ 協程的 `e:tag{"keyconfig"}` 與 `_G.e.tag` 攔截；嚴格禁止覆寫 `"gothic"`／`"mincho"` 邏輯字體鍵名與將 CFF `.otf` 硬塞進 `.ttf` 字型檔，自動清理舊版殘留散裝字型檔，並升級 Lua 頂層 `return` 詞法分析與補丁版本至 v10）；③ **KiriKiri2（如 Lilith `LPK-30011`）啟動 `first.ks:272` `[image]` 找不到 `title2` 擴展名錯誤**（阻擋 `F8` 誤改標題圖變數並於 `Override.tjs` 內建純 TJS2 `[image]`／`[pimage]` 缺檔自動回退保護）；④ **RPG Maker MV/MZ 網頁／遠端遊玩載入 NW.js 插件（如 `DRS_AllDataExtractor.js`）跳出 `ReferenceError: require is not defined`**（於瀏覽器橋接層最頂端注入與 `Utils.isNwjs()` 完全相容的 `require`／`process` 瀏覽器安全墊片）；⑤ **RPG Maker MV/MZ 圖鑑／用語辭典／選單頁面未提取翻譯文本（如《操心的魔導具》`SceneGlossary.js` 人物介紹與 `収集率 016 %`）**（新增資料庫與地圖 `note` 備註欄安全標籤解析與無損寫回，支援 `<SGDescription:...>／<SGDescription2:...>／<SGCategory:...>` 與各類圖鑑／任務／簡介冒號及成對區塊標籤，嚴格排除立繪／開關／腳本並自動保護 `>` 分隔符；同步擴充 `js/plugins.js` 與 `.format()` 選單參數掃描，並於 `FapTool_MenuTranslate.js` 新增 `%1`～`%9` 動態格式樣板與數字標籤執行期翻譯）。
- **v3.0.10**：緊急修復 **Artemis Engine（如《PRISON_ACADEMIA／監獄アカデミア》）在 `CHARSET = UTF-8` 模式下因純文字 `.iet` 啟動腳本仍為 Shift-JIS 而導致黑畫面印出 Lua 原始碼無法開機**問題：全面將封包內所有純文字 `.iet`（如 `system/first.iet`／`main.iet`）、`.ast`、`.art`、`.ipt`、`.ini`、`.tbl`、`.csv`、`.txt` 與二進位 `.asb` 無損轉碼為無 BOM UTF-8（徹底杜絕 Shift-JIS `ー`＝`0x81 0x5B` 被誤判為 `[` 吞掉 `[lua]...[/lua]` 標籤）；嚴格跳過 `.lub` Lua 位元組碼與二進位資產；縮小 Lua 字體縮放範圍避免誤改 `system/adv/*.lua` 邏輯變數，並改為在頂層 `return` 前安全注入 Lua 5.1 外掛；升級補丁版本號至 v9，重新「寫回遊戲」或「免轉區啟動」即可自動修復。
- **v3.0.9**：徹底修復 **Artemis Engine（如《PRISON_ACADEMIA／監獄アカデミア》）寫回繁體中文後遊戲內顯示亂碼**問題：寫回時自動於補丁封包與遊戲根目錄鎖定 `system.ini` 為無 BOM **`[WINDOWS] CHARSET = UTF-8`**、自動將封包內未翻譯的 Shift-JIS `.asb`／`.iet`／`.tbl`／`.lua` 系統檔無損轉碼為 UTF-8、自動替換內嵌日文字型（`font/*.ttf`／`*.otf`）為繁體思源黑體（含本機繁體系統字型備援），並同步覆寫 `list_windows*.tbl` 與執行期 Lua 字型表；**新增手機遠端遊玩專用「ADV 遠端字體大小」調整功能（80%～160% 滑桿＋原尺寸／115%／手機推薦 125%／大字 140%／超大 155% 一鍵預設，按遊戲獨立記憶）**，完整涵蓋 **KiriKiri（支援寫回預設＋遊戲內按 `F9` 即時循環切換字體大小）、Artemis（`.tbl`／`.iet`／Lua 同步縮放）、TyranoScript（`Config.tjs` 冪等縮放）與 Ren'Py（自動產生 `z_faptool_font_scale.rpy`）**，所有更動皆可一鍵還原。
- **v3.0.8**：修復 **Artemis Engine 早期商業作（如 2017 年《PRISON_ACADEMIA／監獄アカデミア》）掃描到 4 個 `root.pfs` 封包卻顯示 0 句待翻譯文本**問題：新增完整 **`.asb`／`.iet` 二進位劇本引擎（`ASB\0\0` 格式）** 與 **`.txt`／`.art`／`.scr` 純文字劇本解析器**（補齊 2015–2018 年 Artemis 作品非 `.ast` 的所有劇本格式），採用**零位移原地更新**保留全部 `items.length` 與 `\x0bindex` 條件跳轉指標絕不當機；比照 KiriKiri 強制依術語表鎖定人物姓名（保留 `"0"` 角色語音 ID 並寫入 `"1"` 顯示譯名）、合併 `print`／`ruby`／`rt` 完整對話句子、翻譯選項與歷史紀錄、支援 `.asb` 掃描 CG／回想旗標與直出繁體小說 PDF；同步擴充 `pf4`／`pf5`／`pf9` 封包版本支援並於掃描橫幅與日誌顯示封包內實際劇本格式與副檔名診斷。
- **v3.0.7**：新增 **Artemis Engine（如 `PRISON_ACADEMIA` 等 `root.pfs`／`root.pfs.000`～`002` 商業 ADV 作品）比照 KiriKiri 的完整一條龍支援**（零記憶體佔用直讀 `pf8` SHA-1 XOR／`pf6`／`pf2` 多卷封包並自動依掛載優先權合併覆寫；升級 `.ast` Lua 劇本解析器支援多段對話、`ruby`／`rt2` 標籤保護、選項、`savetitle`、人物姓名 `name = { "原ID", "顯示名" }` 與**術語表強制人物姓名鎖定**；寫回時無損生成下一個遞增補丁封包如 `root.pfs.003` 絕不改動原始 GB 級封包，同步注入 Lua 5.1 **繁體字型覆寫＋執行期術語表人名掛載＋`F8` 安全全開 CG／場景／動畫回想外掛**與免轉區啟動檔；同步支援 `.pfs` 直出小說 PDF、根目錄 `autosave.dat`／`saveg.dat`／`system.dat` 存檔備份與一鍵還原）。
- **v3.0.6**：徹底根治 **RPG Maker MV/MZ `ExternMessage.js`（`into-vision` CSV 外部訊息插件）啟動新遊戲時 `Do not use '[',']' in MessageID.` 崩潰與 Shift-JIS 亂碼**（修正日文複合 ID 欄名如 `メッセージID` 誤判翻譯第 0 欄、全面防護 `ExternMessage.csv` 內引號 `"`／`\"`／尾端反斜線 `\` 與意外換行造成的 `CsvImportor` 引號錯位、新增 `.csv`／`.tsv` 伺服器即時自癒，並於網頁遊玩與單機選單插件加入非破壞執行期防護：自動將已寫回 UTF-8 的 CSV 編碼由 `shift_jis` 升級為 `utf-8`、強化 `CsvImportor.parseFromCSV` 防死循環與錯位、並為 `$externMessage.setup` 加上 FailSafe 安全復原）；同步修復 **Windows 唯讀字型檔覆寫 `EPERM: operation not permitted, copyfile` 略過警告**。
- **v3.0.5**：修復 **RPG Maker MV/MZ `ExternMessage.js` 啟動新遊戲時 `Do not use '[',']' in MessageID.` 崩潰**（嚴格保護外部 `.txt`／`.csv` 中的 `[MessageID]` 標頭、區塊註解、`MessageID`／駝峰式識別欄位與 `ExternMessage` 插件指令，自動將翻譯內容中非控制碼半形 `[...]` 轉為全形 `【...】` 並完整保留 `\C[2]`、`\N[1]` 等控制碼；網頁遊玩並會自動從備份即時自癒先前已受影響的 `.txt` 與自訂 `.json` 檔）。
- **v3.0.4**：修復 **KiriKiri 人物姓名未翻譯並強制嚴格套用術語表**（完整擷取與寫回 `@nm`／`[name]`／`[cn]`／`[chara_new]`／`#角色`／`【角色】`／合體說話者與句首說話者前綴，翻譯快取與執行期 `Override.tjs`（`emb`／`ch`／`MessageLayer.drawText`）同步以術語表覆蓋偏移譯名，舊補丁啟動即自動升級）；修復 **KiriKiri `F8` 場景回想與動畫回想失效問題**（恢復 `sys_kaisou`／`sys_anime`／`sys_cg` 等鑑賞劇本掃描，支援二維陣列、位元遮罩 OR、角色名旗標與深層還原）；修復 **RPG Maker MV/MZ 外部文本與防非公式翻譯遊戲抓不到待翻譯文檔**（完整支援外部 `.csv`／`.tsv`／`.txt`、自訂 `.json`、`TextScriptBase`／`SceneCustomMenuEx` 長參數、MZ `101`／`357` 與執行期 `convertEscapeCharactersEx` 翻譯）。
- **v3.0.3**：新增 **RPG Maker MV/MZ 非公式翻譯浮水印自動移除**（不破壞原插件檔案，透過伺服器即時淨化明文／`\uXXXX`／`String.fromCharCode`／字元碼陣列／Base64 與多層執行期攔截 `drawText`／`drawTextEx`／`addCommand`／Canvas／PIXI，徹底清除「【非公式翻訳 / Unofficial Translation】」重疊字樣並恢復選單翻譯）；擴充 **KiriKiri `F8` 全開至場景回想與動畫／影片回想**（支援 `scene`／`kaisou`／`hscene`／`movie`／`anime`／`video`／`motion` 旗標、位元遮罩、`trail_*` 劇本跳轉軌跡、`.mpg`／`.wmv`／`.mp4`／`.asd` 素材與 `[playvideo]` 空路徑防護，並自動升級舊版 `Override.tjs`）。
- **v3.0.2**：修復 **RPG Maker MZ 成就插件（`UskAchievementSave.js`／`MIRA.initPreg`）`removeAchievement` 空值 `findIndex` 崩潰**與損毀 `null` 存檔讀取防護（涵蓋所有空陣列方法自癒與重試）；修復 **KiriKiri 開啟全 CG（`F8`）誤觸標題語音變數導致 `sys_voice_ti.ks` `[playse]` 空媒體錯誤**（嚴格排除語音／音效／標題／字串旗標、新增 KAG3 空路徑 `playse`／`playbgm` 防護，並自動升級舊版 `Override.tjs`）。
- **v3.0.1**：全面修復 **KiriKiri 安全全開 CG（`F8`）失效問題**（改以 100% 純原生 TJS2 語意重寫，移除 TJS2 不支援的局部閉包與小寫 `typeof`，新增 `System.getKeyState(0x77)`＋`Window.onKeyDown` 雙通道 `F8` 偵測、畫面內非阻斷提示橫幅、子字典 `sf.cg["key"]` 與 KAG3 `*label` 軌跡 `trail_*` 掃描、以及 `Override.tjs`／`Override2.tjs`／`afterinit.tjs`／`afterinit2.tjs` 原腳本保留附加）；修復 **RPG Maker MZ 啟動崩潰（`PluginCommonBase.js`／`UskCsvLoader.js`／`UskMiraTerms.js`／`SceneCustomMenuEx.js` 在 `Scene_Boot.start` 的 `undefined.replace` 錯誤）**，新增啟動期非同步 CSV／資料檔載入完成閘門與日文括號控制碼（`\tx[...]`、`\term[...]`）自動保護及舊快取自癒。
- **v3.0.0** 正式大改版：新增 **KiriKiri 安全 CG／回想全開（`F8` 可逆切換與原值還原）**；新增 **KiriKiri／WOLF 遠端串流離線自動關閉主機遊戲（15 秒重連寬限、兩階段安全關閉與殘留程序自癒，徹底避免重複開啟失敗）**；升級 **RPG Maker QoL 僅移動／戰鬥智慧倍速與全情境文字瞬顯**；修復 **MZ 自訂標題／成就存檔（`UskAchievementSave.js`）空值崩潰**、**Windows 高 DPI 串流 1/4 黑框與手機等比例滿版顯示**、**ADV／WOLF 首幀卡住**、**KiriKiri 控制代碼過濾**與**無術語表角色名自動鎖定**；全面重寫 5 章節精簡使用教學與 README，並升級 GitHub Release 自動清理舊版 Releases、Tags、Artifacts 與舊版 Actions 執行紀錄。

---

## 開發指令

```bash
npm install      # 安裝相依套件
npm run dev      # 啟動開發伺服器 (http://0.0.0.0:3000)
npm run lint     # TypeScript 型別檢查
npm test         # 執行單元測試
npm run bundle   # 打包純淨單檔 server.cjs（含隱私檢查）
```
