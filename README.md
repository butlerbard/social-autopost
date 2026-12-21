# 社群自動發文（第二階段，開發中）

把照片和文案放進資料夾，通過審核後，n8n 自動發布到 FB 粉絲專頁和 IG。

**沒有通過審核的內容一律不會發布。** 送審時 Bot 會在你的私人 Discord 頻道貼出文案和預覽圖，你按 ✅ 才會發布（見「四、設定 Discord 審核」）。AI 寫文案還沒做好，目前發布的是你寫在 `text.txt` 的文案。

## 開始之前：指令都在 PowerShell 輸入

Windows 有兩種輸入指令的視窗：PowerShell 和「命令提示字元」（cmd）。**這份說明的指令全部在 PowerShell 輸入，不要用命令提示字元**，有些指令在命令提示字元無法執行。

分辨方式：PowerShell 每一行開頭有 `PS`，例如 `PS C:\Users\你的名字>`；命令提示字元沒有 `PS`。開錯時，輸入 `powershell` 按 Enter，就會切換成 PowerShell。

開啟方式有兩種，說明中會寫要用哪一種：

- **在 `social-autopost` 資料夾開啟 PowerShell**：在檔案總管進入 `social-autopost` 資料夾，在空白處按右鍵，選「在終端機中開啟」。`docker compose` 開頭的指令都要用這種方式，在其他資料夾執行會找不到設定檔。
- **以系統管理員身分開啟 PowerShell**：按「開始」，搜尋 `PowerShell`，在搜尋結果按右鍵，選「以系統管理員身分執行」，跳出的視窗按「是」。

輸入指令後按 Enter 執行。可以直接複製說明中的指令，在 PowerShell 視窗按右鍵貼上。

## 一、安裝

1. 在目標電腦安裝 WSL2 和 Docker Desktop。n8n 不用另外安裝，步驟 4 會由 Docker 自動下載並執行。
	1. 安裝 WSL2：Docker Desktop 靠它在 Windows 上執行 n8n。**以系統管理員身分開啟 PowerShell**，執行下面的指令。裝完要重新開機。

		```powershell
		wsl --install --no-distribution
		```

	2. 安裝 Docker Desktop：開啟 PowerShell（一般或系統管理員都可以），執行下面的指令。`winget` 是 Windows 11 內建的軟體安裝工具，會自動下載並安裝 Docker Desktop；過程中跳出「是否允許變更」的視窗時按「是」，看到「已成功安裝」（或 `Successfully installed`）就完成了。也可以改到 <https://www.docker.com/products/docker-desktop/> 下載安裝檔，點兩下安裝。

		```powershell
		winget install -e --id Docker.DockerDesktop
		```

	3. 開啟 Docker Desktop，同意使用條款（可以不登入）。到 Settings → General 勾選「Start Docker Desktop when you sign in to your computer」（登入 Windows 時自動啟動）。重開機後要**登入 Windows**，n8n 才會執行；停在登入畫面時不會發文。
	4. 關掉之前開的 PowerShell，重新開啟一個 PowerShell，執行 `docker version`，有顯示 Server 的版本就表示安裝成功。之前開的視窗找不到剛裝好的 `docker` 指令。
2. 把整個 `social-autopost` 資料夾複製到目標電腦。
3. 將 `.env.example` 複製成 `.env`。先維持 `DRY_RUN=true`，Meta 和 Discord 設定可以之後再填。
4. 在 `social-autopost` 資料夾開啟 PowerShell，執行：

	```powershell
	docker compose up -d
	```

5. 瀏覽器開啟 <http://localhost:5678>，建立 n8n 管理帳號。
6. 新增流程，從右上角選單選擇「Import from file」，匯入 `workflows\publish.json`。
7. 按「Execute workflow」試跑，確認 `materials\總覽.xlsx` 有產生。
8. 按「Publish」啟用流程。沒有啟用的話，排程和開機檢查都不會執行。

**從第一階段更新時**：先停用並刪除舊的「社群自動發文（第一階段）」流程，再匯入新的。舊流程沒有審核關卡，兩個同時啟用時，舊的可能把沒審核的內容發出去。

## 二、放素材

一篇貼文一個子資料夾：

```
materials\
├─ 2026-12-21-咖啡展\
│  ├─ 01.jpg
│  ├─ 02.jpg
│  └─ text.txt
├─ 已發布\        ← 發布成功後自動移到這裡
└─ 總覽.xlsx      ← 自動產生，只供檢視
```

- 照片：1～10 張 JPG、PNG 或 HEIC，每張 50MB 以內，依檔名順序發布。其他格式和影片不支援，資料夾裡有這類檔案時整篇會停下來。
- 系統會自動把照片轉成 JPG、縮小、轉正，並移除拍攝地點等資訊，**原始照片不會更動**。IG 不接受太直或太橫的照片，而且同一篇會依第一張的比例裁切，所以系統會補白邊，不裁切。想減少白邊，同一篇請放相同方向的照片。
- `text.txt`：UTF-8 純文字，2,200 字元以內，寫什麼就發什麼。在 Discord 用「全文：」換過文案時，新文案存在同一個資料夾的 `draft-v1.txt`（之後是 `draft-v2.txt`……），`text.txt` 不會被修改；之後你又改了 `text.txt`，就改用 `text.txt` 重新送審。
- 依**資料夾名稱**排序，每週一發一篇。每月 20 日起會排到下個月底。
- 想加發時，在資料夾名稱加上 `[指定 日期]`，例如 `[指定 2027-01-05] 活動名稱`，就會在那一天發布，不占每週一篇的名額。錯過時，下次開機補發。很緊急的內容請直接到 FB、IG 發。
- 標記要寫成 `[指定 2027-01-05]`，一個資料夾只能有一個；全形括號 `【】`、`［］` 也可以，日期一定要用半形數字。寫錯時那一篇會停下來，原因寫在總覽的「說明」欄。名稱裡「指定」後面接數字（例如 `場地指定 2027`）也會被當成標記，請換個說法；`[指定席]`、`指定動作` 這類後面接文字的不受影響。
- 同一天最多發一篇。撞期時指定日期的先發，其他延到隔天。
- 活動宣傳請放 `note.txt`，寫上類型和最晚發布時間，超過就不會發布：

	```text
	類型：宣傳
	最晚發布時間：2027-01-14 18:00
	```

- 送審後會產生 `送審副本-v1` 資料夾（改過內容後數字會增加），發布時只用這份副本，請不要修改或刪除。
- 送審副本裡的照片會改名為 `01.jpg`、`02.jpg`，這是轉檔後的版本，也是實際發布的內容。
- 送審後又修改文案或照片，會自動產生新版本，並重新送審。
- 請勿複製已送審的資料夾來做新貼文，系統會把兩份都停下來。請建立新資料夾。
- 素材放好 5 分鐘後才會處理，避免檔案還沒複製完。
- 素材有問題時會跳過，改排下一篇；原因寫在總覽的「說明」欄。已排定日期的，到了發布時間仍沒修好才會讓出那一週。
- 還沒寫好、不想被發布的資料夾，名稱開頭加上 `_`，例如 `_草稿`。
- 不要在 `總覽.xlsx` 修改內容，更新時會整份覆蓋。

## 三、取得 Meta 設定

先確認 IG 專業帳號已連結粉絲專頁。Meta 的畫面時常調整，名稱可能略有不同。

1. 到 <https://developers.facebook.com/apps/> 建立應用程式，使用案例勾選這兩項：
	- 管理 Instagram 的訊息和內容：進入後選「含有 Facebook 登入的 API 設定」
	- 管理粉絲專頁的所有內容

	再到兩個使用案例的「權限和功能」，加入步驟 2 列出的權限。
2. 開啟「圖形 API 測試工具」（Graph API Explorer），選擇剛建立的應用程式，取得用戶 token，並勾選：
	- `pages_show_list`
	- `pages_read_engagement`
	- `pages_manage_posts`
	- `instagram_basic`
	- `instagram_content_publish`
	- `business_management`

	產生 token 時會跳出視窗，要選擇發文的粉專和 IG 帳號。

	如果你的粉專權限是透過 Meta 商業管理平台取得的，可能還需要 `ads_read` 或 `ads_management`。
3. 到「存取權杖偵錯工具」（Access Token Debugger）貼上這個 token，按「延伸存取權杖」，換成長期 token。
4. 回到測試工具，把長期 token 貼到 token 欄位，查詢：

	```
	me/accounts?fields=id,name,access_token,instagram_business_account
	```

5. 依查詢結果填寫 `.env`：

	| 查詢結果 | `.env` |
	|---|---|
	| `id` | `FB_PAGE_ID` |
	| `instagram_business_account` 裡的 `id` | `IG_USER_ID` |
	| `access_token` | `META_PAGE_TOKEN` |

	查詢結果裡的雙引號 `"` 和逗號不要填進去。`GRAPH_VERSION` 使用 `v27.0`，這是實際發文測試成功的版本。

6. 檢查設定：在 `social-autopost` 資料夾開啟 PowerShell，執行下面的指令。這只會讀取資料，不會發文，也無法確認發文權限：

	```powershell
	powershell -ExecutionPolicy Bypass -File scripts\check-meta.ps1
	```

應用程式尚未發佈時，程式發的 FB 貼文別人看不到。正式使用前，請在應用程式設定填入公開的隱私政策網址，再到左側「發佈」頁面發佈應用程式，並請不是粉專管理員的人確認看得到貼文。發佈不會讓別人能使用你的粉專。

token 等同粉專的發文權限，不要貼到對話、Discord 或上傳到網路。

## 四、設定 Discord 審核

Bot 會在你的私人頻道貼出每篇的送審訊息，n8n 每 5 分鐘讀取一次你按的圖示和回覆，不需要對外開放網址。也會通知素材不足、到時間還沒審核、發布成功（附連結）和發布失敗（附原因）。

**送審的預覽圖會傳到 Discord**，審核前就會被看到，沒把握能公開的照片不要放進素材資料夾。token 等同 Bot 的帳號密碼，不要貼到對話或上傳到網路。

Discord 的畫面時常調整，名稱可能略有不同。

### 1. 準備私人頻道

1. 打開 Discord，左側按「＋」建立一個只有你自己的伺服器（已經有的也可以）。
2. 在伺服器裡建立一個文字頻道，例如 `#社群審核`。建立時開啟「私人頻道」。

### 2. 建立 Bot

1. 用瀏覽器打開 <https://discord.com/developers/applications>，登入同一個 Discord 帳號。
2. 按右上角「New Application」，名稱填「社群審核小幫手」之類，勾選同意條款後按「Create」。
3. 左側選「Installation」，把「Install Link」改成「None」，按「Save Changes」。（下一步關閉「Public Bot」前要先這樣做，否則會無法存檔。）
4. 左側選「Bot」：
	- 關閉「Public Bot」，別人才無法把它加到其他伺服器。
	- 在「Privileged Gateway Intents」開啟「**Message Content Intent**」。沒開的話，Bot 讀不到你回覆的文字（例如「全文：」）。
	- 按「Save Changes」。
	- 按「Reset Token」，確認後複製出現的 token，貼到 `.env` 的 `DISCORD_BOT_TOKEN=` 後面。token 只會顯示一次，遺失時再按一次「Reset Token」並更新 `.env`。

### 3. 把 Bot 加到頻道

1. 左側選「OAuth2」，往下找到「OAuth2 URL Generator」，「Scopes」勾選 `bot`。
2. 下方出現「Bot Permissions」，勾選：
	- View Channels
	- Send Messages
	- Embed Links
	- Attach Files
	- Read Message History
	- Add Reactions
3. 複製最下方產生的網址，貼到瀏覽器打開，選擇步驟 1 的伺服器，按「授權」。
4. 回到 Discord，在 `#社群審核` 按右鍵 →「編輯頻道」→「權限」→「新增成員或身分組」，加入剛才的 Bot，並確認上面 6 項權限都是允許（綠色勾勾）。

### 4. 取得頻道和使用者 ID

1. Discord 左下角齒輪「使用者設定」→「進階」→ 開啟「開發者模式」。
2. 在 `#社群審核` 按右鍵 →「複製頻道 ID」，貼到 `.env` 的 `DISCORD_CHANNEL_ID=` 後面。
3. 在左下角自己的頭像按右鍵（或點頭像後按右鍵）→「複製使用者 ID」，貼到 `.env` 的 `DISCORD_USER_ID=` 後面。Bot 只接受這個帳號按的圖示和回覆。

ID 是一長串數字，不要有空格或引號。三項都要填；三項都空白時不使用 Discord（見下方「不使用 Discord 時」）。只填一部分時不會發布新貼文。

### 5. 讓設定生效並測試

1. 在 `social-autopost` 資料夾開啟 PowerShell，執行 `docker compose up -d --force-recreate`。
2. 到 n8n 重新匯入 `workflows\publish.json`（這一版新增了「每 5 分鐘讀取 Discord」），並停用、刪除舊的流程。
3. `.env` 維持 `DRY_RUN=true`，按「Execute workflow」。`#社群審核` 應該出現一則提到你的「連線測試成功」訊息，並帶有 ✅。執行結果寫「連線測試失敗」時，依說明修正。
4. 手機的 Discord 把這個頻道的通知設成「所有訊息」，才不會漏掉送審和提醒。

試跑模式不會送審，也不會讀取你按的圖示；正式模式（`DRY_RUN=false`）才會。

### 6. 審核方式

每篇貼文一則送審訊息，列出預定日期、預覽圖、FB 和 IG 文案、`note.txt` 的原始重點。Bot 已先放好圖示，點一下即可：

| 動作 | 結果 |
|---|---|
| ✅ | 通過，時間到自動發布。發布前取消 ✅ 就撤回 |
| ⏭️ | 這次不發，素材留到之後的週次（不會再排回那一週）。之後要發布：取消 ⏭️ 再按 ✅ |
| ❌ | 放棄這版文案，素材保留，等你用「全文：」給新文案 |
| 🔄 | 換語氣需要 AI，還沒啟用 |
| 在送審訊息按「回覆」，開頭寫「全文：」再貼上完整文案 | 換成你的文案，貼出新的送審訊息，要在新訊息按 ✅ |
| 在送審訊息按「回覆」，寫其他意見 | 依意見重寫需要 AI，還沒啟用 |

- **按 ✅ 表示照片已取得公開同意**，尤其是學童和長輩。
- 只有最新一則送審訊息有效；素材改過或換過文案後，舊訊息的圖示不再算數。
- 同時按 ✅ 和 ❌（或 ⏭️）時不會發布，Bot 會請你只留一個。
- 直接打字、沒有用「回覆」時，Bot 不會猜是哪一篇，會請你在送審訊息上按「回覆」。
- 處理後 Bot 會回覆結果，例如「已通過，預計 1/11（一）12:30 發布」。回覆和通知最多約 5 分鐘後出現。
- 到發文時間還沒審核，會提醒一次；每週的貼文到週日 23:59 仍未通過，那一週就不發，改排之後的週次。
- 送審訊息被刪除時，通過紀錄會撤回，Bot 會重新貼一次。
- 電腦關機期間按的圖示，開機後第一次檢查就會讀取。發布前還會再確認一次，所以照片上傳期間取消 ✅ 或換文案，也不會發出（上傳期間在頻道說任何話，這次都會先不發，下次檢查再發）。
- **讀不到 Discord 時（網路斷線、token 失效等）不會發布新貼文**，因為無法確認你有沒有撤回；總覽會出現「（Discord）」一列說明原因。
- Bot 讀不到你回覆的內容時（通常是沒開 Message Content Intent），那篇會先暫停，修正後取消再按一次 ✅，或重新回覆「全文：」。
- 開始使用 Discord 前已經手動通過的貼文，也會貼出送審訊息，要在 Discord 按 ✅ 才會發布。
- Bot 也會通知：素材不足、通過後素材被修改或改壞、複製的資料夾、已過期、發布成功（附連結）、發布失敗（附原因）。

### 不使用 Discord 時

`.env` 的三項 Discord 設定都空白時，系統照常排程和送審，但只能手動通過：先在 `social-autopost` 資料夾開啟 PowerShell，執行 `docker compose stop`，打開該篇的 `status.json`，把 `"approved": null` 改成和上一行 `"version"` 相同的數字，存檔後執行 `docker compose start`。

## 五、正式發布

1. 把 `.env` 的 `DRY_RUN` 改成 `false`。
2. 重新建立容器，讓設定生效：在 `social-autopost` 資料夾開啟 PowerShell，執行：

	```powershell
	docker compose up -d --force-recreate
	```

每小時的 30 分和 n8n 啟動時各檢查一次。錯過發布時間時，每週的貼文在同一週（週一到週日）內補發，跨週則重新排隊；加發的貼文在下次開機時補發。

修改 `.env` 的任何設定後，都要執行上面的指令。

## 六、狀態說明

每篇的狀態存在該資料夾的 `status.json`，n8n 壞掉或重裝都不會遺失。除非下方步驟要求，否則**不要刪除**，以免重複發文。`已發布` 裡的舊照片可以刪，但請保留 `status.json` 和 `published.txt`，總覽需要用到。

| 總覽的狀態 | 意思 |
|---|---|
| 排隊中 | 還沒排到日期 |
| 待轉檔 | 已排定，照片還沒轉檔，下次檢查時處理；試跑時要手動執行才會轉檔 |
| 待審核 | 等待通過審核。「審核狀態」欄會註明按了 ⏭️、❌ 或圖示衝突 |
| 待發布 | 已通過，等待預定日期 |
| 已過期 | 超過最晚發布時間，不會發布 |
| 缺素材 | 那一週還沒有貼文，請補素材 |
| 素材有問題 | 依「說明」修正即可 |
| 發布失敗，待重試 | 每小時自動重試，每篇累計最多 5 次 |
| 發布失敗（停止重試） | 兩邊都沒發出，這篇已停用，下週換下一篇 |
| 部分發布，待補發 | 只會補發失敗的平台 |
| 部分發布（已逾期）／（停止重試） | 不會再自動補發 |
| 部分發布（暫停補發） | 發出一邊後素材被改過，改回原本的內容才會繼續補發 |
| 需人工確認 | 送出時斷線或當機，不確定是否已發出 |
| Discord 有問題 | 「（Discord）」那一列，依「說明」修正；讀取失敗期間不會發布新貼文 |

處理狀態前，先在 `social-autopost` 資料夾開啟 PowerShell，執行 `docker compose stop` 暫停 n8n；改完並存檔後，再執行 `docker compose start`。

**停止重試後想再試一次**：修正問題，把 `status.json` 的 `"attempts"` 改成 `0`。只適用於兩邊都沒發出，或同一週內的部分發布。

**自己手動補發**：發完後，把整個資料夾移到 `已發布`。留在原處可能會再發一次。

**需人工確認**：先到 FB、IG 查看貼文是否存在。剛發生時先等 10 分鐘以上，因為貼文可能延遲出現。再修改 `status.json` 中該平台（`fb` 或 `ig`）的 `state`：

- 已經發出：把 `"publishing"` 改成 `"done"`。
- 確定沒有發出：把 `"publishing"` 改成 `"failed"`。
- 無法確定：不要修改，保持停止。

說明寫著「status.json 內容異常」時，同樣先確認是否已發布：已發布就把資料夾移到 `已發布`；確定兩邊都沒發布，才可以刪除該篇的 `status.json`。

## 七、n8n 壞掉時

素材和狀態都在 `materials`，Meta 和 Discord 設定在 `.env`，不受影響。重新執行「一、安裝」的步驟 4～8 即可。

請定期把整個 `social-autopost` 複製到外接硬碟；裡面的 `.env` 含有 token，請妥善保管。

**從備份還原時，先把 `.env` 的 `DRY_RUN` 改成 `true`。** 備份之後才發布的貼文，在備份裡仍是「待發布」，直接啟動會重複發文。請先對照 FB、IG，把已發布的資料夾移到 `已發布`，再改回 `false`。
