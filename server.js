const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');
const { WebSocketServer } = require('ws');
const QRCode = require('qrcode');
const db = require('./db');

const PORT = Number(process.env.PORT || 3000);
const HOST = process.env.HOST || '0.0.0.0';
const PUBLIC_DIR = path.join(__dirname, 'public');

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.csv': 'text/csv; charset=utf-8'
};

function getLocalNetworkUrls() {
  const interfaces = os.networkInterfaces();
  const urls = [];
  for (const iface of Object.values(interfaces)) {
    if (!iface) continue;
    for (const info of iface) {
      if (info.family === 'IPv4' && !info.internal) {
        urls.push(`http://${info.address}:${PORT}`);
      }
    }
  }
  return urls;
}

function sendJson(res, statusCode, data) {
  const body = JSON.stringify(data);
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store'
  });
  res.end(body);
}

function parseJsonBody(req, maxBytes = 12 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > maxBytes) {
        reject(new Error('上傳資料超過大小上限 (12MB)'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (chunks.length === 0) return resolve({});
      try {
        const text = Buffer.concat(chunks).toString('utf8');
        resolve(JSON.parse(text));
      } catch {
        reject(new Error('無效的 JSON 格式'));
      }
    });
    req.on('error', reject);
  });
}

function saveDataUrlImage(dataUrl, prefix) {
  if (!dataUrl || typeof dataUrl !== 'string') return '';
  const match = dataUrl.match(/^data:image\/(png|jpeg|jpg|webp);base64,([A-Za-z0-9+/=]+)$/);
  if (!match) return '';
  const ext = match[1] === 'jpeg' ? 'jpg' : match[1];
  const buffer = Buffer.from(match[2], 'base64');
  if (buffer.length > 5 * 1024 * 1024) {
    throw new Error('圖片檔案過大，請小於 5MB');
  }
  const filename = `${prefix}-${Date.now()}-${crypto.randomBytes(4).toString('hex')}.${ext}`;
  fs.writeFileSync(path.join(db.UPLOADS_DIR, filename), buffer);
  return `/uploads/${filename}`;
}

function parseCsvText(csvText) {
  const clean = csvText.replace(/^\uFEFF/, '');
  const rows = [];
  let row = [];
  let field = '';
  let inQuotes = false;

  for (let i = 0; i < clean.length; i++) {
    const ch = clean[i];
    const next = clean[i + 1];
    if (inQuotes) {
      if (ch === '"' && next === '"') {
        field += '"';
        i++;
      } else if (ch === '"') {
        inQuotes = false;
      } else {
        field += ch;
      }
    } else if (ch === '"') {
      inQuotes = true;
    } else if (ch === ',') {
      row.push(field.trim());
      field = '';
    } else if (ch === '\r' && next === '\n') {
      row.push(field.trim());
      if (row.some((cell) => cell !== '')) rows.push(row);
      row = [];
      field = '';
      i++;
    } else if (ch === '\n' || ch === '\r') {
      row.push(field.trim());
      if (row.some((cell) => cell !== '')) rows.push(row);
      row = [];
      field = '';
    } else {
      field += ch;
    }
  }
  if (field !== '' || row.length > 0) {
    row.push(field.trim());
    if (row.some((cell) => cell !== '')) rows.push(row);
  }
  return rows;
}

function csvEscape(val) {
  const str = String(val ?? '');
  if (/[",\r\n]/.test(str)) {
    return `"${str.replace(/"/g, '""')}"`;
  }
  return str;
}

function formatMethodLabel(method) {
  const map = {
    form: '現場表單',
    search: '名單搜尋',
    qrcode: 'QR Code 掃描',
    staff: '工作人員代簽'
  };
  return map[method] || method || '-';
}

function formatLocalYmd(date = new Date()) {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, '0');
  const d = String(date.getDate()).padStart(2, '0');
  return `${y}${m}${d}`;
}

function buildGuestsCsv(guests) {
  const headers = ['報到碼', '姓名', '單位/公司', '職稱', '電話', 'Email', '身分別', '狀態', '簽到方式', '簽到時間', '備註'];
  const lines = [headers.map(csvEscape).join(',')];
  for (const g of guests) {
    lines.push([
      g.code,
      g.name,
      g.organization,
      g.title,
      g.phone,
      g.email,
      g.category,
      g.status === 'checked_in' ? '已報到' : '未報到',
      formatMethodLabel(g.checkin_method),
      g.checked_in_at ? new Date(g.checked_in_at).toLocaleString('zh-TW', { hour12: false }) : '',
      g.notes
    ].map(csvEscape).join(','));
  }
  return '\uFEFF' + lines.join('\r\n');
}

// SSE fallback clients
const sseClients = new Set();

async function dispatchWebhook(guest, eventMessage) {
  const settings = db.getSettings();
  const type = settings.webhook_type || 'generic';
  const vipOnly = settings.webhook_vip_only === 'true';

  if (vipOnly && guest.category !== 'VIP') return { skipped: true, reason: '僅推播 VIP' };

  const timeStr = guest.checked_in_at
    ? new Date(guest.checked_in_at).toLocaleTimeString('zh-TW', { hour12: false })
    : new Date().toLocaleTimeString('zh-TW', { hour12: false });

  const textSummary = [
    `【${settings.event_name}】來賓報到通知`,
    `姓名：${guest.name}（${guest.category}）`,
    guest.organization ? `單位：${guest.organization}${guest.title ? ' / ' + guest.title : ''}` : null,
    `報到碼：${guest.code} ｜ 方式：${formatMethodLabel(guest.checkin_method)}`,
    `時間：${timeStr}`,
    guest.notes ? `備註：${guest.notes}` : null
  ].filter(Boolean).join('\n');

  try {
    if (type === 'line_messaging') {
      if (!settings.webhook_token || !settings.webhook_target_id) {
        return { skipped: true, reason: '未填寫 LINE Token 或目標 ID' };
      }
      const response = await fetch('https://api.line.me/v2/bot/message/push', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${settings.webhook_token}`
        },
        body: JSON.stringify({
          to: settings.webhook_target_id,
          messages: [{ type: 'text', text: textSummary }]
        })
      });
      return { ok: response.ok, status: response.status };
    }

    if (!settings.webhook_url) return { skipped: true, reason: '未設定 Webhook URL' };

    let bodyObj;
    if (type === 'slack') {
      bodyObj = { text: textSummary };
    } else if (type === 'discord') {
      bodyObj = { content: textSummary };
    } else {
      bodyObj = {
        event: 'guest_checked_in',
        eventName: settings.event_name,
        message: eventMessage,
        text: textSummary,
        guest
      };
    }

    const response = await fetch(settings.webhook_url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(bodyObj)
    });
    return { ok: response.ok, status: response.status };
  } catch (err) {
    console.error('[Webhook 錯誤]', err.message);
    return { ok: false, error: err.message };
  }
}

function serveStaticFile(res, filePath) {
  if (!fs.existsSync(filePath) || fs.statSync(filePath).isDirectory()) {
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('404 Not Found');
    return;
  }
  const ext = path.extname(filePath).toLowerCase();
  res.writeHead(200, {
    'Content-Type': MIME_TYPES[ext] || 'application/octet-stream',
    'Cache-Control': ['.html', '.js', '.css'].includes(ext) ? 'no-cache' : 'public, max-age=300'
  });
  fs.createReadStream(filePath).pipe(res);
}

const server = http.createServer(async (req, res) => {
  const parsedUrl = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
  const pathname = parsedUrl.pathname;
  const method = req.method;

  try {
    // 頁面路由（同時支援 HEAD 供雲端健康檢查使用）
    if ((method === 'GET' || method === 'HEAD') && pathname === '/') {
      if (method === 'HEAD') {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        return res.end();
      }
      return serveStaticFile(res, path.join(PUBLIC_DIR, 'index.html'));
    }
    if (method === 'GET' && (pathname === '/staff' || pathname === '/staff/')) {
      return serveStaticFile(res, path.join(PUBLIC_DIR, 'staff.html'));
    }
    if (method === 'GET' && (pathname === '/pass' || pathname === '/pass/')) {
      return serveStaticFile(res, path.join(PUBLIC_DIR, 'pass.html'));
    }

    // 上傳圖片靜態資源
    if (method === 'GET' && pathname.startsWith('/uploads/')) {
      const safeName = path.basename(pathname);
      return serveStaticFile(res, path.join(db.UPLOADS_DIR, safeName));
    }

    // 公開靜態檔案 (/css, /js)
    if (method === 'GET' && !pathname.startsWith('/api/')) {
      const normalized = path.normalize(pathname).replace(/^(\.\.[/\\])+/, '');
      const fullPath = path.join(PUBLIC_DIR, normalized);
      if (fullPath.startsWith(PUBLIC_DIR)) {
        return serveStaticFile(res, fullPath);
      }
    }

    // ===== API 路由 =====

    // 雲端健康檢查端點（Render / Railway / Zeabur，支援 GET 與 HEAD）
    if ((method === 'GET' || method === 'HEAD') && pathname === '/healthz') {
      if (method === 'HEAD') {
        res.writeHead(200);
        return res.end();
      }
      return sendJson(res, 200, { ok: true });
    }

    // 系統資訊（自動支援雲端公開網域、區網 URL 與即時線上工作人員數）
    if (method === 'GET' && pathname === '/api/info') {
      const settings = db.getSettings();
      const lanUrls = getLocalNetworkUrls();
      const reqHost = String(req.headers['x-forwarded-host'] || req.headers.host || '').split(',')[0].trim();
      const hostOnly = reqHost.split(':')[0].toLowerCase();
      const isLocalHost = !hostOnly || hostOnly === 'localhost' || hostOnly === '127.0.0.1';
      const isPrivateIp = /^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(hostOnly);
      const reqProto = String(req.headers['x-forwarded-proto'] || (isLocalHost || isPrivateIp ? 'http' : 'https')).split(',')[0].trim();
      const publicUrl = (!isLocalHost && !isPrivateIp) ? `${reqProto}://${reqHost}` : '';

      return sendJson(res, 200, {
        eventName: settings.event_name,
        eventSubtitle: settings.event_subtitle,
        localUrl: `http://localhost:${PORT}`,
        lanUrls,
        publicUrl,
        primaryCheckinUrl: publicUrl || lanUrls[0] || `http://localhost:${PORT}`,
        onlineStaff: getOnlineStaffCount()
      });
    }

    // QR Code SVG 產生器
    if (method === 'GET' && pathname === '/api/qr') {
      const text = parsedUrl.searchParams.get('text') || `http://localhost:${PORT}`;
      const svg = await QRCode.toString(text, {
        type: 'svg',
        margin: 1,
        width: 240,
        color: { dark: '#0f172a', light: '#ffffff' }
      });
      res.writeHead(200, {
        'Content-Type': 'image/svg+xml; charset=utf-8',
        'Cache-Control': 'public, max-age=3600'
      });
      return res.end(svg);
    }

    // SSE 備援即時事件串流
    if (method === 'GET' && pathname === '/api/events/stream') {
      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache',
        Connection: 'keep-alive'
      });
      res.write(`data: ${JSON.stringify({ type: 'connected', stats: db.getStats(), onlineStaff: getOnlineStaffCount() })}\n\n`);
      sseClients.add(res);
      req.on('close', () => sseClients.delete(res));
      return;
    }

    // 統計資料
    if (method === 'GET' && pathname === '/api/stats') {
      return sendJson(res, 200, {
        ...db.getStats(),
        onlineStaff: getOnlineStaffCount()
      });
    }

    // 最近動態紀錄
    if (method === 'GET' && pathname === '/api/events/recent') {
      const limit = Number(parsedUrl.searchParams.get('limit') || 50);
      return sendJson(res, 200, { events: db.getRecentEvents(limit) });
    }

    // 標記即時簽到通知為「已介紹完畢」並同步所有工作人員看板
    const dismissEventMatch = pathname.match(/^\/api\/events\/(\d+)\/dismiss$/);
    if (method === 'POST' && dismissEventMatch) {
      const eventId = Number(dismissEventMatch[1]);
      const dismissed = db.dismissEvent(eventId);
      if (!dismissed) return sendJson(res, 404, { error: '找不到此通知紀錄' });
      broadcastToStaff({ type: 'event_dismissed', eventId });
      return sendJson(res, 200, { ok: true, eventId });
    }

    // 前台名單模糊搜尋（遮罩敏感個資）
    if (method === 'GET' && pathname === '/api/guests/search') {
      const q = parsedUrl.searchParams.get('q') || '';
      return sendJson(res, 200, { guests: db.searchGuestsForKiosk(q) });
    }

    // 下載匯入範例 CSV（含 UTF-8 BOM，Excel 直接開啟不亂碼）
    if (method === 'GET' && pathname === '/api/guests/sample-csv') {
      const samplePath = path.join(__dirname, 'sample-guests.csv');
      let content = '';
      if (fs.existsSync(samplePath)) {
        content = fs.readFileSync(samplePath, 'utf8').replace(/^\uFEFF/, '').replace(/\r?\n/g, '\r\n');
      } else {
        content = [
          '編號,姓名,公司/單位,職稱,電話,Email,身分別,備註',
          'VIP-101,周明軒,台灣智慧雲端公司,董事長,0910-123-456,mh.chou@example.com,VIP,主桌貴賓，請安排專人引導'
        ].join('\r\n');
      }
      res.writeHead(200, {
        'Content-Type': 'text/csv; charset=utf-8',
        'Content-Disposition': 'attachment; filename="guest-import-sample.csv"',
        'Cache-Control': 'no-cache'
      });
      return res.end('\uFEFF' + content);
    }

    // 匯出 CSV（含 UTF-8 BOM，檔名以年月日編碼）
    if (method === 'GET' && pathname === '/api/guests/export') {
      const guests = db.listGuests();
      const csv = buildGuestsCsv(guests);
      const filename = `${formatLocalYmd()}.csv`;
      res.writeHead(200, {
        'Content-Type': 'text/csv; charset=utf-8',
        'Content-Disposition': `attachment; filename="${filename}"`
      });
      return res.end(csv);
    }

    // 刪除此簽到簿並匯出 CSV（先產生 CSV 再清空資料庫與圖檔，並廣播同步所有工作人員看板）
    if (method === 'POST' && pathname === '/api/checkbook/clear-and-export') {
      const guests = db.listGuests();
      const csv = buildGuestsCsv(guests);
      const filename = `${formatLocalYmd()}.csv`;
      const deletedCount = db.clearCheckbook();
      const stats = db.getStats();

      broadcastToStaff({
        type: 'checkbook_cleared',
        deletedCount,
        stats
      });

      return sendJson(res, 200, {
        ok: true,
        filename,
        csv,
        deletedCount,
        stats
      });
    }

    // 批次匯入 CSV 名單
    if (method === 'POST' && pathname === '/api/guests/import') {
      const body = await parseJsonBody(req);
      const csvText = String(body.csv || '');
      const rows = parseCsvText(csvText);
      if (rows.length < 2) {
        return sendJson(res, 400, { error: 'CSV 內容至少需包含標題列與一筆資料' });
      }

      const headerRow = rows[0].map((h) => h.toLowerCase().trim());
      const findCol = (aliases) => headerRow.findIndex((h) => aliases.some((a) => h.includes(a)));

      const idxName = findCol(['姓名', 'name']);
      const idxOrg = findCol(['單位', '公司', '機構', 'organization', 'company']);
      const idxTitle = findCol(['職稱', '頭銜', 'title', 'role']);
      const idxPhone = findCol(['電話', '手機', 'phone', 'mobile']);
      const idxEmail = findCol(['email', '信箱', '電子郵件']);
      const idxCat = findCol(['身分', '身分別', '類別', 'category', 'type', 'vip']);
      const idxCode = findCol(['編號', '報到碼', 'code', 'id']);
      const idxNotes = findCol(['備註', 'notes', 'note', 'remark']);

      if (idxName === -1) {
        return sendJson(res, 400, { error: '找不到「姓名」或「name」欄位，請確認 CSV 標題列' });
      }

      let created = 0;
      let skipped = 0;
      for (let i = 1; i < rows.length; i++) {
        const cols = rows[i];
        const name = (cols[idxName] || '').trim();
        if (!name) {
          skipped++;
          continue;
        }
        const code = idxCode !== -1 ? (cols[idxCode] || '').trim() : '';
        if (code && db.getGuestByCode(code)) {
          skipped++;
          continue;
        }
        db.createGuest({
          code: code || undefined,
          name,
          organization: idxOrg !== -1 ? cols[idxOrg] : '',
          title: idxTitle !== -1 ? cols[idxTitle] : '',
          phone: idxPhone !== -1 ? cols[idxPhone] : '',
          email: idxEmail !== -1 ? cols[idxEmail] : '',
          category: idxCat !== -1 && cols[idxCat] ? cols[idxCat] : '一般來賓',
          notes: idxNotes !== -1 ? cols[idxNotes] : ''
        });
        created++;
      }

      const event = db.addEvent(null, 'import', `工作人員匯入了 ${created} 筆預先名單`, { created, skipped });
      broadcastToStaff({ type: 'guests_updated', reason: 'import', event, stats: db.getStats() });
      return sendJson(res, 200, { ok: true, created, skipped });
    }

    // 查詢來賓名單（工作人員看板用）
    if (method === 'GET' && pathname === '/api/guests') {
      const q = parsedUrl.searchParams.get('q') || '';
      const status = parsedUrl.searchParams.get('status') || 'all';
      const category = parsedUrl.searchParams.get('category') || 'all';
      return sendJson(res, 200, {
        guests: db.listGuests({ q, status, category }),
        stats: db.getStats()
      });
    }

    // 新增來賓（工作人員預先建檔）
    if (method === 'POST' && pathname === '/api/guests') {
      const body = await parseJsonBody(req);
      if (!body.name || !String(body.name).trim()) {
        return sendJson(res, 400, { error: '請填寫來賓姓名' });
      }
      if (body.code && db.getGuestByCode(body.code)) {
        return sendJson(res, 409, { error: `報到碼 ${body.code} 已存在` });
      }
      const guest = db.createGuest(body);
      const event = db.addEvent(guest.id, 'new_guest', `新增預先名單：${guest.name}（${guest.category}）`, { guest });
      broadcastToStaff({ type: 'guest_created', guest, event, stats: db.getStats() });
      return sendJson(res, 201, { ok: true, guest });
    }

    // 單一來賓查詢 / 更新 / 刪除
    const guestMatch = pathname.match(/^\/api\/guests\/([^/]+)$/);
    if (guestMatch) {
      const idOrCode = decodeURIComponent(guestMatch[1]);
      const target = /^\d+$/.test(idOrCode) ? db.getGuestById(Number(idOrCode)) : db.getGuestByCode(idOrCode);

      if (method === 'GET') {
        if (!target) return sendJson(res, 404, { error: '找不到此來賓資料' });
        return sendJson(res, 200, { guest: target });
      }

      if (method === 'PATCH') {
        if (!target) return sendJson(res, 404, { error: '找不到此來賓資料' });
        const body = await parseJsonBody(req);
        const wasCheckedIn = target.status === 'checked_in';
        const updated = db.updateGuest(target.id, body);

        let event = null;
        if (!wasCheckedIn && updated.status === 'checked_in') {
          event = db.addEvent(
            updated.id,
            'checkin',
            `${updated.name}（${updated.category}）已完成報到（工作人員手動確認）`,
            { guest: updated }
          );
          broadcastToStaff({ type: 'guest_checked_in', guest: updated, event, stats: db.getStats() });
          dispatchWebhook(updated, event.message);
        } else if (wasCheckedIn && updated.status === 'pending') {
          event = db.addEvent(
            updated.id,
            'undo_checkin',
            `已取消 ${updated.name} 的報到狀態`,
            { guest: updated }
          );
          broadcastToStaff({ type: 'guest_updated', guest: updated, event, stats: db.getStats() });
        } else {
          broadcastToStaff({ type: 'guest_updated', guest: updated, stats: db.getStats() });
        }

        return sendJson(res, 200, { ok: true, guest: updated });
      }

      if (method === 'DELETE') {
        if (!target) return sendJson(res, 404, { error: '找不到此來賓資料' });
        db.deleteGuest(target.id);
        broadcastToStaff({ type: 'guest_deleted', guestId: target.id, stats: db.getStats() });
        return sendJson(res, 200, { ok: true });
      }
    }

    // ===== 核心 API：前台簽到上傳資料 =====
    if (method === 'POST' && pathname === '/api/checkin') {
      const body = await parseJsonBody(req);
      const checkinMethod = ['form', 'search', 'qrcode', 'staff'].includes(body.method) ? body.method : 'form';

      let existing = null;
      if (body.guestId) {
        existing = db.getGuestById(Number(body.guestId));
        if (!existing) return sendJson(res, 404, { error: '找不到該預先名單來賓' });
      } else if (body.code) {
        existing = db.getGuestByCode(String(body.code).trim());
        if (!existing) return sendJson(res, 404, { error: `查無報到碼「${body.code}」` });
      }

      const now = new Date().toISOString();
      let guest;
      let alreadyCheckedIn = false;

      if (existing) {
        alreadyCheckedIn = existing.status === 'checked_in';
        guest = db.updateGuest(existing.id, {
          phone: body.phone ? body.phone : existing.phone,
          email: body.email ? body.email : existing.email,
          notes: body.notes !== undefined && body.notes !== '' ? body.notes : existing.notes,
          status: 'checked_in',
          checkin_method: alreadyCheckedIn ? existing.checkin_method : checkinMethod,
          checked_in_at: alreadyCheckedIn ? existing.checked_in_at : now
        });
      } else {
        if (!body.name || !String(body.name).trim()) {
          return sendJson(res, 400, { error: '請填寫來賓姓名' });
        }
        guest = db.createGuest({
          name: body.name,
          organization: body.organization || '',
          title: body.title || '',
          phone: body.phone || '',
          email: body.email || '',
          category: body.category || '一般來賓',
          notes: body.notes || '',
          status: 'checked_in',
          checkin_method: checkinMethod,
          checked_in_at: now
        });
      }

      const stats = db.getStats();
      if (!alreadyCheckedIn) {
        const orgText = guest.organization ? `（${guest.organization}）` : '';
        const message = `[${guest.category}] ${guest.name}${orgText} 透過${formatMethodLabel(checkinMethod)}完成簽到`;
        const event = db.addEvent(guest.id, 'checkin', message, {
          guestId: guest.id,
          code: guest.code,
          name: guest.name,
          category: guest.category,
          organization: guest.organization,
          method: checkinMethod
        });

        // 1. 立即透過 WebSocket / SSE 推播給所有線上工作人員
        broadcastToStaff({
          type: 'guest_checked_in',
          guest,
          event,
          stats
        });

        // 2. 非同步推播至外部通訊軟體 Webhook（若有設定）
        dispatchWebhook(guest, message);
      } else {
        broadcastToStaff({ type: 'guest_updated', guest, stats });
      }

      return sendJson(res, 200, {
        ok: true,
        alreadyCheckedIn,
        guest,
        stats
      });
    }

    // 系統設定讀寫
    if (method === 'GET' && pathname === '/api/settings') {
      return sendJson(res, 200, { settings: db.getSettings() });
    }

    if (method === 'PUT' && pathname === '/api/settings') {
      const body = await parseJsonBody(req);
      const settings = db.updateSettings(body);
      broadcastToStaff({ type: 'settings_updated', settings });
      return sendJson(res, 200, { ok: true, settings });
    }

    if (method === 'POST' && pathname === '/api/settings/test-webhook') {
      const sampleGuest = {
        code: 'TEST-001',
        name: '系統測試來賓',
        organization: '會場測試單位',
        title: '測試專員',
        category: 'VIP',
        checkin_method: 'form',
        checked_in_at: new Date().toISOString(),
        notes: '這是一則 Webhook 連線測試通知'
      };
      const result = await dispatchWebhook(sampleGuest, 'Webhook 測試通知');
      return sendJson(res, 200, { result });
    }

    return sendJson(res, 404, { error: 'API 路徑不存在' });
  } catch (err) {
    console.error('[Server Error]', err);
    return sendJson(res, 500, { error: err.message || '伺服器內部錯誤' });
  }
});

// ===== WebSocket 即時通訊伺服器 =====
const wss = new WebSocketServer({ server, path: '/ws' });

function getOnlineStaffCount() {
  let count = 0;
  for (const client of wss.clients) {
    if (client.readyState === 1) count++;
  }
  return count + sseClients.size;
}

function broadcastToStaff(payload) {
  const data = JSON.stringify({
    ...payload,
    onlineStaff: getOnlineStaffCount(),
    serverTime: new Date().toISOString()
  });

  for (const client of wss.clients) {
    if (client.readyState === 1) {
      client.send(data);
    }
  }
  for (const sseRes of sseClients) {
    sseRes.write(`data: ${data}\n\n`);
  }
}

wss.on('connection', (ws) => {
  ws.isAlive = true;
  ws.on('pong', () => {
    ws.isAlive = true;
  });

  ws.send(JSON.stringify({
    type: 'connected',
    stats: db.getStats(),
    onlineStaff: getOnlineStaffCount(),
    serverTime: new Date().toISOString()
  }));

  broadcastToStaff({ type: 'staff_presence' });

  ws.on('close', () => {
    broadcastToStaff({ type: 'staff_presence' });
  });
});

// 心跳偵測，自動清理斷線連線
const heartbeat = setInterval(() => {
  for (const ws of wss.clients) {
    if (!ws.isAlive) {
      ws.terminate();
      continue;
    }
    ws.isAlive = false;
    ws.ping();
  }
}, 30000);

wss.on('close', () => clearInterval(heartbeat));

server.listen(PORT, HOST, () => {
  const lanUrls = getLocalNetworkUrls();
  console.log('\n=================================================');
  console.log('  來賓即時簽到系統已啟動 (Guest Check-In System)');
  console.log('=================================================');
  console.log(`  前台簽到頁 (本機)：http://localhost:${PORT}/`);
  console.log(`  工作人員看板(本機)：http://localhost:${PORT}/staff`);
  if (lanUrls.length > 0) {
    console.log('-------------------------------------------------');
    for (const url of lanUrls) {
      console.log(`  區網前台簽到頁：${url}/`);
      console.log(`  區網工作人員看板：${url}/staff`);
    }
  }
  console.log('=================================================\n');
});
