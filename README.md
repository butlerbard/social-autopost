# 社群自動發文（第一階段）

把照片和文案放進資料夾，n8n 每週自動發布一篇到 FB 粉絲專頁和 IG。

目前還沒有 Discord 審核：**改成正式發布後，放進 `materials` 的素材時間一到就會直接發出。**

## 一、安裝

1. 在目標電腦安裝 Docker Desktop，並在設定中開啟「登入 Windows 時自動啟動」。重開機後要**登入 Windows**，n8n 才會執行；停在登入畫面時不會發文。
2. 把整個 `social-autopost` 資料夾複製到目標電腦。
3. 將 `.env.example` 複製成 `.env`。先維持 `DRY_RUN=true`，Meta 設定可以之後再填。
4. 在資料夾中開啟 PowerShell，執行：

	```powershell
	docker compose up -d
	```

5. 瀏覽器開啟 <http://localhost:5678>，建立 n8n 管理帳號。
6. 新增流程，從右上角選單選擇「Import from file」，匯入 `workflows\publish.json`。
7. 按「Execute workflow」試跑，確認 `materials\總覽.xlsx` 有產生。
8. 按「Publish」啟用流程。沒有啟用的話，排程和開機檢查都不會執行。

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

- 照片：1～10 張 JPG，每張 8MB 以內，依檔名順序發布。
- `text.txt`：UTF-8 純文字，2,200 字元以內，寫什麼就發什麼。
- 依**資料夾名稱**排序，每週發一篇。名稱中的日期只用來排序，不是指定發布日。
- 素材放好 5 分鐘後才會處理，避免檔案還沒複製完。
- 素材有問題時會跳過，改發下一篇；原因寫在總覽的「說明」欄。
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

6. 檢查設定。這只會讀取資料，不會發文，也無法確認發文權限：

	```powershell
	powershell -ExecutionPolicy Bypass -File scripts\check-meta.ps1
	```

應用程式尚未發佈時，程式發的 FB 貼文別人看不到。正式使用前，請在應用程式設定填入公開的隱私政策網址，再到左側「發佈」頁面發佈應用程式，並請不是粉專管理員的人確認看得到貼文。發佈不會讓別人能使用你的粉專。

token 等同粉專的發文權限，不要貼到對話、Discord 或上傳到網路。

## 四、正式發布

1. 把 `.env` 的 `DRY_RUN` 改成 `false`。
2. 重新建立容器，讓設定生效：

	```powershell
	docker compose up -d --force-recreate
	```

每小時的 30 分和 n8n 啟動時各檢查一次。錯過發布時間時，同一週（週一到週日）內會補發，跨週不補。

修改 `.env` 的任何設定後，都要執行上面的指令。

## 五、狀態說明

每篇的狀態存在該資料夾的 `status.json`，n8n 壞掉或重裝都不會遺失。除非下方步驟要求，否則**不要刪除**，以免重複發文。`已發布` 裡的舊照片可以刪，但請保留 `status.json` 和 `published.txt`，總覽需要用到。

| 總覽的狀態 | 意思 |
|---|---|
| 待發布 | 等待輪到這一篇 |
| 素材有問題 | 依「說明」修正即可 |
| 發布失敗，待重試 | 每小時自動重試，每篇累計最多 5 次 |
| 發布失敗（停止重試） | 兩邊都沒發出，這篇已停用，下週換下一篇 |
| 部分發布，待補發 | 只會補發失敗的平台 |
| 部分發布（已逾期）／（停止重試） | 不會再自動補發 |
| 需人工確認 | 送出時斷線或當機，不確定是否已發出 |

處理狀態前，先執行 `docker compose stop` 暫停 n8n；改完並存檔後，再執行 `docker compose start`。

**停止重試後想再試一次**：修正問題，把 `status.json` 的 `"attempts"` 改成 `0`。只適用於兩邊都沒發出，或同一週內的部分發布。

**自己手動補發**：發完後，把整個資料夾移到 `已發布`。留在原處可能會再發一次。

**需人工確認**：先到 FB、IG 查看貼文是否存在。剛發生時先等 10 分鐘以上，因為貼文可能延遲出現。再修改 `status.json` 中該平台（`fb` 或 `ig`）的 `state`：

- 已經發出：把 `"publishing"` 改成 `"done"`。
- 確定沒有發出：把 `"publishing"` 改成 `"failed"`。
- 無法確定：不要修改，保持停止。

說明寫著「status.json 內容異常」時，同樣先確認是否已發布：已發布就把資料夾移到 `已發布`；確定兩邊都沒發布，才可以刪除該篇的 `status.json`。

## 六、n8n 壞掉時

素材和狀態都在 `materials`，Meta 設定在 `.env`，不受影響。重新執行「一、安裝」的步驟 4～8 即可。

請定期把整個 `social-autopost` 複製到外接硬碟；裡面的 `.env` 含有 token，請妥善保管。

**從備份還原時，先把 `.env` 的 `DRY_RUN` 改成 `true`。** 備份之後才發布的貼文，在備份裡仍是「待發布」，直接啟動會重複發文。請先對照 FB、IG，把已發布的資料夾移到 `已發布`，再改回 `false`。
