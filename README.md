# 來賓即時簽到系統 (Guest Check-In System)

一套輕量、支援**本機／會場區網**與**雲端跨網公開部署**的即時來賓簽到系統，採用 `Node.js + WebSocket + SQLite (node:sqlite)` 架構，實現「前台簽到上傳資料」與「會場工作人員毫秒級即時接收」。

## 雲端一鍵免費部署（跨網路／4G・5G 免同一 Wi-Fi）

因 GitHub Pages 僅能託管靜態網頁，無法執行 Node.js 後端與 WebSocket 即時推播，建議直接從本 GitHub 儲存庫一鍵部署至 **Render**（支援免費方案與 WebSocket）：

[![Deploy to Render](https://render.com/images/deploy-to-render-button.svg)](https://render.com/deploy?repo=https://github.com/micky680219/guest-checkin-system)

部署完成後即可獲得公開 HTTPS 網址（例如 `https://guest-checkin-system.onrender.com`）：
- 前台簽到頁：`https://<您的網域>/`
- 工作人員即時看板：`https://<您的網域>/staff`

本專案同時內附 `Dockerfile`，亦支援一鍵部署至 **Zeabur**、**Railway** 或 **Fly.io**。

## 核心功能

### 1. 前台來賓簽到頁 (`/`)
- **現場填寫表單**：姓名、公司／單位、職稱、電話、Email、身分別（一般來賓 / VIP / 講者 / 媒體 / 工作人員）、備註。
- **預先名單快速報到**：支援姓名／單位／報到碼即時模糊搜尋（電話自動遮罩保護隱私），一鍵完成報到。
- **QR Code 報到核銷**：支援裝置鏡頭掃描（`BarcodeDetector`）、USB 掃碼槍直接掃入，或手動輸入報到碼（如 `VIP-001`）。
- **會場 QR Code 與個人電子憑證 (`/pass?code=...`)**：自動產生目前網域的 QR Code 供來賓手機掃碼簽到，並為每位來賓產生專屬電子報到證。

### 2. 會場工作人員即時看板 (`/staff`)
- **WebSocket 毫秒級即時推播**：前台一送出簽到，所有線上工作人員的看板自動更新、高亮新進場列，並播放提示音（支援瀏覽器桌面通知）。
- **「已介紹完畢」1 秒淡出**：每則即時簽到通知與 VIP 橫幅皆提供「已介紹完畢」按鈕，點擊後 1 秒淡出消失並同步至所有在線工作人員看板。
- **即時統計儀表板**：即時顯示總人數、已報到人數、報到率進度條、未報到人數、VIP 進度與線上工作人員人數。
- **名單管理與匯入匯出**：支援篩選搜尋、手動新增／編輯／補簽／取消、批次匯入 CSV（內建範例檔下載）、「刪除此簽到簿並匯出CSV」（檔名採本地年月日 `YYYYMMDD.csv` 編碼）。
- **通訊軟體 Webhook 推播**：支援串接 **LINE Messaging API**、**Slack**、**Discord** 或 **通用 JSON Webhook**。

## 本機啟動方式

需求：Node.js v22.5+

```powershell
npm install
node server.js
```

啟動後預設監聽 `3000` 埠：
- 前台來賓簽到頁：`http://localhost:3000/`
- 工作人員即時看板：`http://localhost:3000/staff`
