# FapTool v2.10 — RPG Maker MV/MZ、ADV 拔作翻譯工作台與雲端串流平台

專為 **RPG Maker MV / MZ**、**ADV 視覺小說／拔作引擎（KiriKiri / XP3、TyranoScript、Ren'Py、Artemis）** 設計的在地化翻譯、多風格提示詞工作台、雙欄校對、安全外掛安裝，並支援 **Unity WebGL / RPG Maker / TyranoScript 跨裝置 HTTPS 雲端遠端遊玩**（Node.js + TypeScript + Express，**Windows 免安裝隨身版 + 私人雙軌自動更新**）。

完整功能說明與操作手冊請參閱：[`FEATURES_AND_GUIDE.md`](./FEATURES_AND_GUIDE.md)

## 從 GitHub 直接下載使用（Windows 免安裝版）

1. 開啟本倉庫右側的 **Releases** 頁面，下載最新版本 **`FapTool-v2.10.15-win-x64-portable.zip`**。
2. 解壓縮至任意資料夾（例如 `D:\Tools\FapTool\`），直接雙擊 **`FapTool.exe`** 啟動。
3. 系統匣常駐圖示與獨立工作台視窗會自動開啟，所有個人設定與金鑰皆存放於同目錄 `./data/` 內，不寫入系統登錄檔。

## 核心亮點
- **ADV／WOLF 遠端串流首幀凍結修復、KiriKiri 控制代碼零 Token 過濾 & 無術語表 ADV 角色名自動鎖定（v2.10.15）**：徹底修復 Windows PowerShell 5.1 下因 `[Task]::Run([Action]{...})` 缺少獨立 PowerShell Runspace 導致擷取工作程序啟動後立刻以 `code 0` 結束、使 ADV 與 WOLF RPG 遠端畫面一直卡在「正在偵測遊戲視窗並傳回第一幀畫面...」選單的問題（改將背景 `stdin` 讀取執行緒、`RunLoop` 主擷取迴圈、`CreateToolhelp32Snapshot` 子程序樹與 `LEProc`/`LRProc` 追蹤、Borland 隱藏 `TApplication` 排除與啟動設定小視窗自動升級主視窗全面移入純編譯 C# `FapRemoteHost`，並加入 `no_window` 握手避免已開啟遊戲重複彈出「既に起動しています」與支援 WOLF Pro `GamePro.exe`）；全面升級 KiriKiri `.ks` 腳本語法剖析器，精準濾除 `[if exp="..."]\`、`[image ...]`、`[position ...]`、`[layopt ...]`、`[eval exp="..."]`、跨行未閉合 KAG 標籤、尾端 `\` 續行符與 TJS 運算式，大幅減少無效 Token 消耗並保護原始腳本代碼；同時強化無術語表 ADV 遊戲的角色名自動提取（涵蓋 `@nm`、`[name]`、`[chara_new]`、`[角色巨集]`、`【角色】`、`角色「台詞」`、對話敬稱與高頻片假名人名），搭配預設開啟的「翻譯前自動建立術語表」即可全劇固定角色譯名。
- **非 MV/MZ 遠端串流 `ENAMETOOLONG`／黑屏修復 & ADV 小說 PDF 純淨繁體書冊排版（v2.10.14）**：徹底解決 Windows 主機啟動非 MV/MZ 遠端串流（KiriKiri／WOLF RPG／Ren'Py／Artemis）時因 PowerShell `-EncodedCommand` 超過 32KB 命令列上限導致 `spawn ENAMETOOLONG` 失敗的問題（改採暫存 UTF-8-BOM `.ps1` `-File` 執行與自動清理），並升級 `QueryFullProcessImageName` 跨 32/64 位元與 NTFS Junction 視窗比對、Direct3D／OpenGL `PrintWindow` 全黑畫面自動切換 `CopyFromScreen` 擷取、`AttachThreadInput` 可靠前景喚醒、重連幀序號重置，以及 TyranoScript／Unity WebGL `<canvas>` 鍵盤派發；同時全面重構 ADV 小說 PDF 排版與語句過濾——自動剔除未翻譯日文殘留句／標籤標題／角色名與多字平假名原句、支援書名與多段 `[r]` 分行譯文自動合併順暢段落，並升級為移除內部檔名雜訊、獨立角色名標頭（連續同角色自動去重且防頁底孤行）、齊整引號懸掛縮排與點狀目錄引導線的精裝 B5 輕小說版面。
- **ADV 小說 PDF 亂碼徹底修復 & 全引擎一致遠端遊玩串流（v2.10.13）**：徹底修復 ADV 小說 PDF 出現亂碼、豆腐塊與劇本巨集外洩問題——改用靜態 TrueType（`glyf` 輪廓，優先離線系統 `msjh.ttc`／`kaiu.ttf`／`PingFang.ttc` 或自動快取靜態 `LXGWWenKaiTC-Regular.ttf`）搭配完整嵌入（`subset: false`）徹底繞過 `pdf-lib`/`fontkit` 對 CID-CFF `.otf` 與 CJK 子集化的缺字毀損，並完整過濾 KiriKiri `[macro]..[endmacro]` 定義、`anim*.ks` 動畫腳本與尾端 `\` 續行標籤；同時全面開放 **KiriKiri、WOLF RPG、Ren'Py、Artemis、TyranoScript、Unity WebGL** 與 RPG Maker MV/MZ 一致的跨裝置遠端遊玩，透過內建 Windows 零依賴原生視窗串流與鍵鼠／觸控／虛擬手把轉發，所有遊戲在書庫、`/lan/` 與 `/play/:gid/` 皆具備一致的「遠端遊玩」、「手機 QR」、左上角 `Q` 懸浮選單、虛擬手把、倍速／快轉、通用存檔檢視與一鍵雲端備份、全螢幕與小說 PDF 快捷閱讀。
- **ADV 遊戲（KiriKiri／TyranoScript／Ren'Py／Artemis）劇本自動整理輸出繁體小說 PDF（v2.10.12）**：支援將已翻譯的 ADV 劇本（含 KiriKiri `.ks` 散檔與 `.xp3`／`patch.xp3` 多封包優先覆寫去重）自動過濾系統設定巨集、依章節時序重組並識別角色名稱（支援 `@nm`、`[name]`、`#角色`、`【角色】`、Ren'Py `Character` 與 Artemis `name`）、合併跨行台詞、標示分岐選項並徹底清除 `[l][r][p][ruby]` 等引擎控制碼，排版為附封面、精確頁碼目錄、頁首章節與禁則換行的 **B5 文庫本繁體小說 PDF（`<遊戲名稱>_繁體小說.pdf`）** 直接存放於遊戲資料夾下；工作台預設開啟「自動小說 PDF」（ADV 翻譯或批量潤色完成即自動生成），亦於工作台、ADV 引擎橫幅與遊戲書庫提供一鍵「輸出小說 PDF」按鈕，已翻譯完成的遊戲免重翻即可秒速產出。
- **自選是否啟用二次潤色 & 校對編輯五欄多階段譯文檢視／手動翻譯（v2.10.11）**：於工作台提供清晰明確的「是否需要二次潤色」雙模式切換（支援「需要潤色（初翻＋精修）」與「不需潤色（僅主力翻譯）」即時切換與自動存檔，並同步於執行列與步驟條提示）；全面升級翻譯快取與「校對編輯」單句詳情面板，為每句獨立記錄並同屏對照 **原文、主力翻譯、潤色翻譯、備援翻譯、最終語句** 五項內容，可一鍵「套用」任一階段譯文至最終語句或自由修改儲存（保留所有 AI 階段草稿不遺失），遇到失敗句或未譯句亦直接提供乾淨輸入框與原因提示方便手工翻譯救回。
- **商業 KiriKiri2／Black Lilith 遊戲翻譯載入徹底修復、無損 XP3 原地寫回與啟動前自動補丁防呆（v2.10.10）**：徹底解決商業 KiriKiri2 作品（如 Black Lilith `LBK-*` 系列）翻譯完成後免轉區進入遊戲仍顯示日文原文的問題；針對未加密 `.xp3` 封包（`data.xp3`、`scn.xp3` 等）新增**零巨量複製的無損尾端附加原地寫回（Lossless In-Place XP3 Append-Patching）**並搭配**多路徑共用區段 `patch.xp3`**（同時索引根目錄檔名 `01_01.ks` 與子路徑 `scenario/01_01.ks`），即使商業作自訂 `startup.tjs`／`Initialize.tjs` 未掛載 `patch.xp3`、`patch2.xp3` 或於 `patch.xp3` 之後才掛載 `scn.xp3` 亦能 100% 載入繁體劇本，且點「還原備份」可在 1 毫秒內 `ftruncate` 位元級無損復原原封包；針對加密 `data.xp3` 解包散檔遊戲則自動鏡像至 `scenario/` 並避免明文 `patch.xp3` 遭 `cxdec` 解密濾鏡破壞；升級 `Override.tjs`＋`afterinit2.tjs` 置頂註冊 `Storages.addAutoPath` 與延遲掛鉤 `Microsoft JhengHei` 繁體字型、防範 AI 誤產半形 `[中文]` 觸發 KAG 未知標籤中斷；同時於「遊戲書庫」清楚標示**「已寫回繁體 / 尚未寫回」**與一鍵「寫回」按鈕，並在未寫回或舊版補丁狀態下點「免轉區啟動」時自動攔截提示**「一鍵寫回並啟動」**／自動升級補丁（既有翻譯快取直接套用免重翻）。
- **WOLF RPG v3.1–v3.5+／WolfPro（`GamePro.exe`）LZ4 與加密資料全面支援、GitHub Release 免配額發行（v2.10.9）**：徹底解決新版 WOLF RPG Editor v3.1／v3.3／v3.5 與商業版 `GamePro.exe` 解包後僅抓到標題 1 句而漏掉地圖、資料庫與共用事件的問題；新增完整 **LZ4 區塊解壓縮與寫回重壓縮**（支援 `Map*.mps` `0x65+`、`CommonEvent.dat` `0x93`/`0xCC` 與 `*DataBase.dat` `0xC4`）、原生 **WolfPro `.dat` 解密與兩階段 `UberWolfCli` 解保護**、真實 `FE FF FF FF` 資料表標頭與 UTF-8 `0x55` 檔頭辨識、v3.5 事件指令尾端結構／文字圖片（`picType=2`）／自訂共用事件對話參數提取（自動保護 `112` 字串條件分岐與事件名稱）與 `Game.dat` 內部偏移同步更新；修正工作台步驟 `04` 在僅完成解包備份時誤亮綠燈的問題，並移除 GitHub Release Action 佔用儲存配額的 `upload-artifact` 改為建置前自動清空舊 Artifacts／快取後直發 Release。
- **一鍵開外網 DNS 負快取污染與驗證失敗徹底修復（v2.10.8）**：徹底解決點擊「一鍵開外網」時因過早向本機 DNS 探測導致 Windows／路由器負快取 `NXDOMAIN`、使正常通道連串誤判 `外網網址未通過實測驗證（fetch failed）` 而失敗的問題；改為等待 `cloudflared` 確認完成邊緣節點註冊後，直接查詢 Cloudflare 權威名稱伺服器（完全不污染本機 DNS 快取）並以邊緣 IP 直連 TLS SNI 實測端對端連通性（約 6–8 秒完成驗證），同時自動過濾損毀的零位元組 `cloudflared` 執行檔、升級隨身版內建 `cloudflared` 至 `2026.12.2`，並修正書庫頁外網連結、即時狀態進度與失敗原因顯示。
- **Windows UTF-8 Beta（CP65001）與非 Shift-JIS 路徑亂碼崩潰修復（v2.10.7）**：徹底解決日文商業作（如 KiriKiri2 / Black Lilith）於免轉區啟動時跳出 `ANSI ... UNICODE` 亂碼視窗的問題；自動偵測遊戲路徑中的非 Shift-JIS 字元（如簡體字「风」）並建立免管理員、零複製的純英文 NTFS 目錄連結（Junction），於偵測到 Windows 開啟全域 UTF-8 Beta（`ACP = 65001`）時自動安裝並切換為直接攔截字碼頁的官方 **Locale Remulator（`LRProc.exe`）**、寫入 Windows 11 `ja-JP` 清單檔，並於介面提供一鍵「開啟 Windows 地區設定」快速排錯按鈕。
- **免轉區啟動 `exit code 3762504530`（`0xE0434352`）徹底修復（v2.10.6）**：解決官方 Locale Emulator 壓縮檔未單獨附帶 `LECommonLibrary.dll` 導致 `LEProc.exe` 觸發 .NET 執行期異常崩潰的問題；安裝與啟動時自動從 `LEInstaller.exe` 內嵌資源無介面萃取並補齊 `LECommonLibrary.dll` 與 `LEContextMenuHandler.dll`（現有舊安裝資料夾亦自動離線就地修復），同時強化 `LEProc.exe` 工作目錄隔離、擷取啟動 `stderr` 錯誤診斷、區分 64 位元直開錯誤訊息，並於偵測 `0xE0434352` 時自動修復重裝與重試。
- **本機／FapTool 存檔雙向同步修復、外掛全面強化與介面大改版（v2.10.5）**：徹底修復 RPG Maker MV/MZ 透過 FapTool 開啟與直接由電腦資料夾啟動遊戲的存檔雙向同步（修復瀏覽器內建 `window.StorageManager` 碰撞、突破 64 KiB `keepalive` 限制支援最大 16 MB 存檔、多目錄 `save/` 與 `www/save/` 自動鏡像寫入與即時刷新遊戲內存檔清單）；全面強化 QoL 外掛與選單翻譯（支援穿牆、倍速、回想傳送與返回、安全全 CG 切換與還原、無敵防即死、戰鬥秒勝、滿血加錢、選單與虛擬手把，本機直接開遊戲亦可點擊懸浮控制鈕，選單插件預設開啟並支援多行翻譯）；開放主力／潤色／備援模型支援各家熱門 AI 模型；後端與介面全面模組化加速掃描、新增拖入遊戲 `.exe` 自動掃描資料夾，並重新設計簡潔的工作台（內建 4 步驟進度條與術語表）與雙欄校對器（支援批次操作與控制碼即時防呆）。
- **轉區執行（Locale Emulator）實機相容性修復與 Gemini 思考等級自動適配（v2.10.4）**：全面修正 Windows 轉區啟動（修正 `.le.config` 的 `IsAdvancedRedirection=true` 與標準 UUID 讓 UI 語言與登錄檔完整切換至 `ja-JP`、改採直接傳入主程式模式避免誤彈 LEGUI、預先寫入 `LEConfig.xml`、啟動前檢查 `LoaderDll.dll`/`LocaleEmulator.dll` 是否遭防毒隔離、批次檔補齊 `/D "%~dp0"` 工作目錄，並自動辨識 64 位元主程式改為直接啟動不崩潰）；修復 Gemini 新模型回傳 `Thinking level MINIMAL is not supported`（HTTP 400）被誤判授權失敗並改交 DeepSeek 的問題，改由 Gemini 本身自動降階學習最適思考等級並保留介面批次使用者設定。
- **WOLF RPG `Data.wolf` 全自動解包與原封包備份還原（v2.10.3）**：掃描未解包的 `Data.wolf`（或 `Data/*.wolf`）時，於 Windows 端自動下載官方 `UberWolfCli`（含 `WolfDec` 自動備援與執行檔驗證）、自動解包並正規化為標準 `Data/` 目錄、安全移轉原封包至 `faptool_wolf_backup/archives/` 讓遊戲直接讀取繁體 `Data/`（點擊「還原備份」自動復原原封包），並於工作台提供「一鍵自動解包並掃描」按鈕。
- **遠端僅限遊玩安全鎖定、WOLF RPG 支援與商業作轉區修復（v2.10.2）**：遠端連線（區網／外網通道／反向代理）現已於伺服器端嚴格鎖定為僅開放遊戲書庫遊玩與存檔同步，封鎖所有管理／設定／磁碟瀏覽介面並隱藏工作台入口；新增 **WOLF RPG Editor（v2 Shift-JIS→Big5 與 v3 UTF-8）** 完整翻譯、寫回與還原支援；強化 Lilith／Miel 等商業 ADV 作品的免轉區修補（自動修補 TJS 區碼檢查、注入 `Override.tjs` 並產生 Locale Emulator 設定與免轉區啟動檔）。
- **RPG Maker MV 開局 `$plugins is not defined` 徹底修復（v2.10.1）**：伺服器於提供 `js/plugins.js` 時一律自動處理 Shift-JIS（含 `0x5C` 跳脫字元）／UTF-16LE 編碼、缺少或損毀檔案（含自 `plugins.js.bak` 自動復原與安全保底）並於 404 判斷前優先回應合法 UTF-8 外掛清單；確保 MV `index.html` 必於 `js/main.js` 前同步載入 `js/plugins.js`、於瀏覽器端加入載入失敗同步重試防護，並修正錯誤診斷條保留第一筆根因錯誤而不被連帶錯誤覆蓋。
- **ADV 拔作引擎支援、全系統穩定性修復與電腦／手機介面全面升級（v2.10.0）**：新增支援 **KiriKiri（含 `.xp3` 封包解包與自動打包 `patch.xp3` + UTF-16LE 繁體編碼，相容 Miel／Lilith 等常見拔作）、TyranoScript（含雲端網頁直玩）、Ren'Py（`.rpy`）與 Artemis（`.ast`）**完整提取、控制碼保護、翻譯、寫回與一鍵還原；精簡 Unity 功能為純 **Unity WebGL 雲端遊玩**並移除舊版 BepInEx／XUnity 翻譯模組；通盤修正後端設定保護、目錄與空原文檢查、RPG Maker 還原書庫狀態同步、DLsite `VJ`/`BJ` 封面站點順序、Ren'Py 跳脫與 KiriKiri 行首指令字元防護、Windows CI 換行符號測試相容性；全面優化電腦端與手機端介面（修復更新中心／步驟卡片底色變數、裝置改名 Enter 快捷、含單引號路徑按鈕、手機觸控懸浮提示卡住、44px 觸控按鈕與 iOS 全螢幕提示）。
- **Unity XUnity 即時翻譯橋接修復與診斷升級（v2.9.9）**：修復 XUnity `CustomTranslate` 在設定網址後硬接 `?from=...&to=...&text=...` 導致原含 `?game_id=&token=` 的橋接網址被拼出雙問號而全數遭 401 拒收的問題，改採無問號路徑式橋接端點並同時相容舊設定；新增 TextMeshPro 繁體備援字型、UIElements／FairyGUI 支援、`EnableShortDelay=True` 加速與啟動遊戲前自動刷新最新設定；於 Unity 面板加入即時請求與快取計數、BepInEx 執行日誌診斷、「重裝／升級 XUnity」（強制升級最新 BE 版）與「測試即時翻譯」一鍵驗證。
- **Unity IL2CPP 一鍵安裝修復（v2.9.8）**：修復 Unity IL2CPP（x64／x86）遊戲點擊一鍵安裝 BepInEx 6 時找不到安裝檔的問題；現已優先向官方 `builds.bepinex.dev` 取得最新 Bleeding Edge 建置，並於該站暫時無回應時自動備援跨多筆發行版本抓取 GitHub 官方 `BepInEx-Unity.IL2CPP-win-x64/x86` 預發行檔，再自動安裝 IL2CPP 版 XUnity.AutoTranslator 並寫入本機橋接設定。
- **全面支援 Unity 遊戲（v2.9.7）**：完整保留既有 RPG Maker MV/MZ 與全部外掛功能，並新增 **Unity-Mono、Unity-IL2CPP 桌面版與 Unity-WebGL 網頁版**自動辨識（含 x64/x86 架構與 Unity 版本偵測）；支援非破壞式提取、翻譯、備份、寫回與還原外部文字檔（JSON、CSV/TSV、XML、PO、NaniNovel、XUnity 辭典），內建 Unity Rich Text（`<color>`、`<b>`、`<sprite>`）與 C# `{0}`/`{name}` 佔位符保護；桌面版 Unity 內建專屬控制列，可**一鍵安裝官方 BepInEx + XUnity.AutoTranslator**、自動寫入本機 HMAC 驗證即時 AI 翻譯橋接（直接套用 FapTool 快取、風格庫、術語表與 Gemini／DeepSeek 備援）並直接啟動 `.exe`，WebGL 版亦支援 `gzip`/`br`/`wasm` 正確標頭與遠端串流遊玩。
- **區網與外網連線系統全面重寫（v2.9.6）**：重新撰寫區網網卡偵測、Windows 防火牆放行、外網通道與 QR 裝置配對流程（完整保留既有外掛、選單翻譯與存檔同步功能）：區網自動優先實體 Wi-Fi／有線網卡並排除 WSL／虛擬機／Hyper-V／Docker 虛擬網卡且支援手動切換與一鍵開放 Windows 防火牆；外網通道改採 IPv4 優先與 `HTTP/2 → QUIC → 自動` 多協定自動備援，建立後自動實測端對端連通性才顯示 QR（消除過早掃碼的 DNS／502 錯誤），缺元件時自動下載官方 `cloudflared` 並附 45 秒連線監控；修正 iOS／Android 掃碼預載提前耗盡單次 QR 與手機端 HTTPS Cookie 遺失問題，並新增一鍵「連線健檢」即時排錯。
- **第三方插件啟動 `JSON.parse(undefined)` 崩潰徹底修復（v2.9.5）**：修正如 `villaA_AnimationTitleButtonFilter1.js` 等插件於載入期存取參數時因「末位插件名稱偏移（加入 FapTool 外掛導致 `scripts[last]` / `PluginManager._scripts[last]` 移位）」、「`plugins.js` 缺少 `@default` 參數鍵」或「舊版遺留 `.js.bak` 改寫參數鍵」而觸發 `SyntaxError: "undefined" is not valid JSON` 的問題；於瀏覽器端自動以 `document.currentScript` 校正 `PluginManager.parameters`、載入 `plugins.js` 時非破壞補齊缺少的 `@default` 參數並修復損毀參數與舊版 `.js.bak`，同時優化錯誤診斷來源定位。
- **全系統穩定性、遊戲防崩潰與介面操作總體檢（v2.9.4）**：修復手機端虛擬手把／鍵盤事件重複派發、外掛「選單 (ESC)」按鈕無效與虛擬手把切出視窗後卡鍵問題；強化 F7 傳送（標題／戰鬥中保護）、F8 復原（僅復原 F8 開啟的開關，不覆寫玩家進度）與 F10/F11 戰鬥相容性；字型替換自動略過圖示／數字字型並驗證字型檔頭與原子寫入；保護 `\SE[...]`、`\C[#rrggbb]`、`\PX[-10]`、`\fb`/`\fr` 等進階控制碼；所有快取與設定改採原子寫入防損毀；僅填寫 DeepSeek Key 亦可使用批量潤色、單句 AI 潤色與自動術語表；新增「還原備份」二次確認與翻譯進行中禁止寫回／還原防護。
- **手機懸浮選單修復、遠端設定三步驟化與 JSON 防護強化（v2.9.3）**：修復 v2.9.2 遊戲頁腳本語法錯誤導致手機端 `Q`／`1x`／`手把` 等懸浮鈕失效問題；將「手機／其他電腦遠端遊玩」簡化為直覺三步驟引導；載入遊戲時自動從 `plugins.js.bak` 修復曾遭舊版損毀的 `js/plugins.js`、翻譯提取自動跳過 JSON 字串並原子驗證寫回檔，且內建早期 `SceneManager`/`JSON.parse` 堆疊攔截診斷條。
- **開局 `SyntaxError: "undefined" is not valid JSON` 全面修復（v2.9.2）**：修復 MZ 雲端存檔同步在無存檔時回傳 Reject 導致第三方插件誤傳 `undefined` 進 `JSON.parse()`、MV/MZ 空白與損壞存檔防呆、`js/plugins.js` 改用安全 JS 語法解析（含 `plugins.js.bak` 自動復原，徹底避免含註解的遊戲被清空插件參數）、修正範本 `$` 符號逸出，並於遊戲頁內建錯誤堆疊診斷條（僅在遊戲報錯時顯示精確來源與行號）。
- **Windows 一鍵更新 EBUSY 修復（v2.9.1 修復）**：修復啟動器鎖定 `app` 目錄導致 `EBUSY: rename app -> app.bak` 無法更新的問題，並新增目錄鎖定自動退避與原地安全覆寫機制；舊版升級至 v2.9.1+ 將自動切換軌道 2 完整替換啟動器並完整保留 `./data/`。
- **手機端 F6 倍速修復與單手快捷鈕（v2.9.1 防崩潰強化）**：等待遊戲與外掛完整載入後才掛載倍速，RPG Maker MZ 改採原生 `determineRepeatNumber` 推進、MV 採場景切換安全防護與異常自動退回 `1x` 機制（啟動／存讀檔／過場自動暫停倍速防崩潰），並於手機遊玩畫面左上角提供一鍵倍速切換鈕（`1x` / `1.5x` / `2x` / `3x`）。
- **DeepSeek 備援模型接力潤色（v2.8 新增）**：於模型設定填入 DeepSeek API Key 即可自動啟用 `deepseek-chat` / `deepseek-reasoner` 備援；當主力模型翻譯失敗或遭拒時自動改由 DeepSeek 補譯，並無縫接續送交潤色模型精修。
- **外網通道與驗證頁體驗升級（v2.8 修正）**：一鍵外網 HTTPS 通道改採更穩定的 HTTP/2 連線、支援啟動中隨時取消與所有視窗固定關閉按鈕；修正本機 HTTP 環境 Cookie 誤跳驗證頁問題，並於驗證頁提供免輸入返回按鈕。
- **內建互動式使用教學（v2.7 新增）**：工作台右上角更新按鈕旁新增橘黃色 **「使用教學」** 按鈕，提供 6 大章節完整圖文指南（快速上手、翻譯風格庫、校對與術語、寫回與 7 項外掛熱鍵速查、遠端無畫面遊玩、私人更新與排錯）。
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
