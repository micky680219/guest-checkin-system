# 來賓即時簽到系統 (Guest Check-In System)

一套輕量、可直接在會場單機或區域網路啟動的**即時來賓簽到系統**，採用 `Node.js + WebSocket + SQLite (node:sqlite)` 架構，實現「前台簽到上傳資料」與「會場工作人員毫秒級即時接收」。

## 核心功能

### 1. 前台來賓簽到頁 (`/`)
- **現場填寫表單**：姓名、公司／單位、職稱、電話、Email、身分別（一般來賓 / VIP / 講者 / 媒體 / 工作人員）、備註。
- **預先名單快速報到**：支援姓名／單位／報到碼即時模糊搜尋（電話自動遮罩保護隱私），一鍵完成報到。
- **QR Code 報到核銷**：支援裝置鏡頭掃描（`BarcodeDetector`）、USB 掃碼槍直接掃入，或手動輸入報到碼（如 `VIP-001`）。
- **電子簽名板與現場拍照**：支援觸控／滑鼠手寫簽名，以及相機現場拍照或上傳照片，自動存檔並同步給工作人員。
- **會場 QR Code 與個人電子憑證 (`/pass?code=...`)**：自動產生會場區網 QR Code 供來賓手機掃碼簽到，並為每位來賓產生專屬電子報到證。

### 2. 會場工作人員即時看板 (`/staff`)
- **WebSocket 毫秒級即時推播**：前台一送出簽到，所有線上工作人員的看板自動更新、高亮新進場列，並透過 Web Audio API 播放提示音（可選開啟瀏覽器桌面通知）。
- **VIP 貴賓專屬醒目提醒**：當 VIP 或講者簽到時，看板頂部立即彈出金色接待提醒橫幅（含單位、職稱與接待備註）並播放專屬提示音。
- **即時統計儀表板**：即時顯示總人數、已報到人數、報到率進度條、未報到人數、VIP 進度與線上工作人員人數。
- **名單管理與匯入匯出**：支援關鍵字／狀態／身分別篩選、手動新增／編輯／補簽／取消報到、批次匯入 CSV 預先名單（內附 `sample-guests.csv` 範本）及一鍵匯出 Excel 相容 UTF-8 BOM CSV。
- **通訊軟體 Webhook 推播**：內建設定介面，支援串接 **LINE Messaging API**、**Slack**、**Discord** 或 **通用 JSON Webhook**，並可選擇僅推播 VIP。

## 啟動方式

需求：Node.js v22.5+（本機已驗證於 Node.js v26）

```powershell
cd C:\Users\user\.gemini\antigravity\scratch\guest-checkin-system
npm.cmd install
node server.js
```

啟動後預設監聽 `3000` 埠（可用 `PORT=8080 node server.js` 調整）：
- 前台來賓簽到頁：`http://localhost:3000/`
- 工作人員即時看板：`http://localhost:3000/staff`
- 同一區域網路（Wi-Fi）的手機與平板，直接使用終端機顯示的區網 IP 網址或掃描畫面上的 QR Code 即可連線。

## 資料儲存位置
- SQLite 資料庫：`data/checkin.db`（WAL 模式）
- 簽名與照片圖檔：`data/uploads/`
