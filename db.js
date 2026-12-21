const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { DatabaseSync } = require('node:sqlite');

const DATA_DIR = path.join(__dirname, 'data');
const UPLOADS_DIR = path.join(DATA_DIR, 'uploads');
const DB_PATH = path.join(DATA_DIR, 'checkin.db');

fs.mkdirSync(UPLOADS_DIR, { recursive: true });

const db = new DatabaseSync(DB_PATH);
db.exec('PRAGMA journal_mode = WAL;');
db.exec('PRAGMA foreign_keys = ON;');

db.exec(`
  CREATE TABLE IF NOT EXISTS guests (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    code TEXT UNIQUE NOT NULL,
    name TEXT NOT NULL,
    organization TEXT DEFAULT '',
    title TEXT DEFAULT '',
    phone TEXT DEFAULT '',
    email TEXT DEFAULT '',
    category TEXT DEFAULT '一般來賓',
    notes TEXT DEFAULT '',
    status TEXT DEFAULT 'pending',
    checkin_method TEXT DEFAULT '',
    checked_in_at TEXT DEFAULT NULL,
    signature_url TEXT DEFAULT '',
    photo_url TEXT DEFAULT '',
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS checkin_events (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    guest_id INTEGER,
    event_type TEXT NOT NULL,
    message TEXT NOT NULL,
    payload TEXT DEFAULT '{}',
    dismissed INTEGER DEFAULT 0,
    created_at TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS settings (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL
  );

  CREATE INDEX IF NOT EXISTS idx_guests_status ON guests(status);
  CREATE INDEX IF NOT EXISTS idx_guests_category ON guests(category);
  CREATE INDEX IF NOT EXISTS idx_guests_name ON guests(name);
`);

// 相容既有資料庫：補上 dismissed 欄位
const eventCols = db.prepare('PRAGMA table_info(checkin_events)').all();
if (!eventCols.some((c) => c.name === 'dismissed')) {
  db.exec('ALTER TABLE checkin_events ADD COLUMN dismissed INTEGER DEFAULT 0;');
}

const DEFAULT_SETTINGS = {
  event_name: '2026 年度來賓簽到系統',
  event_subtitle: '請填寫資料、搜尋預先名單或掃描 QR Code 完成報到',
  webhook_url: '',
  webhook_type: 'generic',
  webhook_token: '',
  webhook_target_id: '',
  webhook_vip_only: 'false',
  require_signature: 'false'
};

function initDefaults() {
  const insertSetting = db.prepare('INSERT OR IGNORE INTO settings (key, value) VALUES (?, ?)');
  for (const [key, value] of Object.entries(DEFAULT_SETTINGS)) {
    insertSetting.run(key, value);
  }

  const seededRow = db.prepare("SELECT value FROM settings WHERE key = 'initialized_seed'").get();
  const countRow = db.prepare('SELECT COUNT(*) AS count FROM guests').get();
  if (!seededRow && countRow.count === 0) {
    const now = new Date().toISOString();
    const seedGuests = [
      {
        code: 'VIP-001',
        name: '林志明',
        organization: '星辰科技股份有限公司',
        title: '執行長',
        phone: '0912-345-678',
        email: 'ming.lin@example.com',
        category: 'VIP',
        notes: '主桌貴賓，抵達時請通知公關接待'
      },
      {
        code: 'SPK-002',
        name: '陳雅婷',
        organization: '台灣人工智慧研究院',
        title: '首席研究員',
        phone: '0928-111-222',
        email: 'yating.chen@example.com',
        category: '講者',
        notes: '上午場主題講者，需協助佩戴耳掛麥克風'
      },
      {
        code: 'VIP-003',
        name: '張建宏',
        organization: '遠見創投基金',
        title: '合夥人',
        phone: '0933-888-999',
        email: 'jh.chang@example.com',
        category: 'VIP',
        notes: '素食餐點，已保留前排座位 A2'
      },
      {
        code: 'MED-004',
        name: '王詩涵',
        organization: '數位時代媒體',
        title: '資深記者',
        phone: '0955-444-333',
        email: 'shihan.wang@example.com',
        category: '媒體',
        notes: '需領取媒體採訪證與新聞資料袋'
      },
      {
        code: 'GST-005',
        name: '李冠宇',
        organization: '未來設計工作室',
        title: '產品總監',
        phone: '0972-666-555',
        email: 'ky.lee@example.com',
        category: '一般來賓',
        notes: ''
      }
    ];

    const insertGuest = db.prepare(`
      INSERT INTO guests (
        code, name, organization, title, phone, email, category, notes,
        status, checkin_method, checked_in_at, signature_url, photo_url, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'pending', '', NULL, '', '', ?, ?)
    `);

    for (const g of seedGuests) {
      insertGuest.run(
        g.code, g.name, g.organization, g.title, g.phone, g.email, g.category, g.notes, now, now
      );
    }
  }
  db.prepare("INSERT OR IGNORE INTO settings (key, value) VALUES ('initialized_seed', 'true')").run();
}

initDefaults();

function generateCode(category = '一般來賓') {
  const prefixMap = {
    'VIP': 'VIP',
    '講者': 'SPK',
    '媒體': 'MED',
    '工作人員': 'STF',
    '一般來賓': 'GST'
  };
  const prefix = prefixMap[category] || 'GST';
  for (let i = 0; i < 10; i++) {
    const suffix = crypto.randomBytes(2).toString('hex').toUpperCase();
    const code = `${prefix}-${suffix}`;
    const exists = db.prepare('SELECT id FROM guests WHERE code = ?').get(code);
    if (!exists) return code;
  }
  return `${prefix}-${Date.now().toString(36).toUpperCase()}`;
}

function getSettings() {
  const rows = db.prepare('SELECT key, value FROM settings').all();
  const result = { ...DEFAULT_SETTINGS };
  for (const row of rows) {
    result[row.key] = row.value;
  }
  return result;
}

function updateSettings(updates) {
  const upsert = db.prepare(`
    INSERT INTO settings (key, value) VALUES (?, ?)
    ON CONFLICT(key) DO UPDATE SET value = excluded.value
  `);
  for (const [key, value] of Object.entries(updates)) {
    if (key in DEFAULT_SETTINGS) {
      upsert.run(key, String(value ?? ''));
    }
  }
  return getSettings();
}

function getStats() {
  const summary = db.prepare(`
    SELECT
      COUNT(*) AS total,
      SUM(CASE WHEN status = 'checked_in' THEN 1 ELSE 0 END) AS checkedIn,
      SUM(CASE WHEN status != 'checked_in' THEN 1 ELSE 0 END) AS pending,
      SUM(CASE WHEN category = 'VIP' THEN 1 ELSE 0 END) AS vipTotal,
      SUM(CASE WHEN category = 'VIP' AND status = 'checked_in' THEN 1 ELSE 0 END) AS vipCheckedIn
    FROM guests
  `).get();

  const categories = db.prepare(`
    SELECT
      category,
      COUNT(*) AS total,
      SUM(CASE WHEN status = 'checked_in' THEN 1 ELSE 0 END) AS checkedIn
    FROM guests
    GROUP BY category
    ORDER BY total DESC
  `).all();

  const total = Number(summary.total || 0);
  const checkedIn = Number(summary.checkedIn || 0);
  const pending = Number(summary.pending || 0);
  const vipTotal = Number(summary.vipTotal || 0);
  const vipCheckedIn = Number(summary.vipCheckedIn || 0);
  const checkInRate = total > 0 ? Math.round((checkedIn / total) * 1000) / 10 : 0;

  return {
    total,
    checkedIn,
    pending,
    checkInRate,
    vipTotal,
    vipCheckedIn,
    categories: categories.map((c) => ({
      category: c.category,
      total: Number(c.total || 0),
      checkedIn: Number(c.checkedIn || 0)
    }))
  };
}

function listGuests({ q = '', status = 'all', category = 'all' } = {}) {
  const conditions = [];
  const params = [];

  if (q && q.trim()) {
    const like = `%${q.trim()}%`;
    conditions.push('(name LIKE ? OR organization LIKE ? OR title LIKE ? OR phone LIKE ? OR email LIKE ? OR code LIKE ? OR notes LIKE ?)');
    params.push(like, like, like, like, like, like, like);
  }
  if (status && status !== 'all') {
    conditions.push('status = ?');
    params.push(status);
  }
  if (category && category !== 'all') {
    conditions.push('category = ?');
    params.push(category);
  }

  const where = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
  return db.prepare(`
    SELECT * FROM guests
    ${where}
    ORDER BY
      CASE WHEN status = 'checked_in' THEN 0 ELSE 1 END ASC,
      COALESCE(checked_in_at, created_at) DESC,
      id DESC
  `).all(...params);
}

function maskPhone(phone) {
  if (!phone) return '';
  const digits = phone.replace(/\s+/g, '');
  if (digits.length >= 7) {
    return `${digits.slice(0, 4)}***${digits.slice(-3)}`;
  }
  return digits;
}

function searchGuestsForKiosk(q = '') {
  const term = q.trim();
  if (!term) return [];
  const like = `%${term}%`;
  const rows = db.prepare(`
    SELECT id, code, name, organization, title, phone, category, status, checked_in_at
    FROM guests
    WHERE name LIKE ? OR organization LIKE ? OR phone LIKE ? OR code LIKE ?
    ORDER BY CASE WHEN status = 'pending' THEN 0 ELSE 1 END ASC, name ASC
    LIMIT 15
  `).all(like, like, like, like);

  return rows.map((row) => ({
    ...row,
    phoneMasked: maskPhone(row.phone),
    phone: undefined
  }));
}

function getGuestById(id) {
  return db.prepare('SELECT * FROM guests WHERE id = ?').get(Number(id));
}

function getGuestByCode(code) {
  return db.prepare('SELECT * FROM guests WHERE UPPER(code) = UPPER(?)').get(String(code || '').trim());
}

function createGuest(data) {
  const now = new Date().toISOString();
  const category = (data.category || '一般來賓').trim() || '一般來賓';
  const code = (data.code && data.code.trim()) ? data.code.trim().toUpperCase() : generateCode(category);
  const status = data.status === 'checked_in' ? 'checked_in' : 'pending';
  const checkedInAt = status === 'checked_in' ? (data.checked_in_at || now) : null;

  const stmt = db.prepare(`
    INSERT INTO guests (
      code, name, organization, title, phone, email, category, notes,
      status, checkin_method, checked_in_at, signature_url, photo_url, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);

  const info = stmt.run(
    code,
    String(data.name || '').trim(),
    String(data.organization || '').trim(),
    String(data.title || '').trim(),
    String(data.phone || '').trim(),
    String(data.email || '').trim(),
    category,
    String(data.notes || '').trim(),
    status,
    String(data.checkin_method || '').trim(),
    checkedInAt,
    String(data.signature_url || '').trim(),
    String(data.photo_url || '').trim(),
    now,
    now
  );

  return getGuestById(info.lastInsertRowid);
}

function updateGuest(id, updates) {
  const existing = getGuestById(id);
  if (!existing) return null;

  const now = new Date().toISOString();
  const next = {
    name: updates.name !== undefined ? String(updates.name).trim() : existing.name,
    organization: updates.organization !== undefined ? String(updates.organization).trim() : existing.organization,
    title: updates.title !== undefined ? String(updates.title).trim() : existing.title,
    phone: updates.phone !== undefined ? String(updates.phone).trim() : existing.phone,
    email: updates.email !== undefined ? String(updates.email).trim() : existing.email,
    category: updates.category !== undefined ? String(updates.category).trim() : existing.category,
    notes: updates.notes !== undefined ? String(updates.notes).trim() : existing.notes,
    status: updates.status !== undefined ? updates.status : existing.status,
    checkin_method: updates.checkin_method !== undefined ? updates.checkin_method : existing.checkin_method,
    checked_in_at: updates.checked_in_at !== undefined ? updates.checked_in_at : existing.checked_in_at,
    signature_url: updates.signature_url !== undefined ? updates.signature_url : existing.signature_url,
    photo_url: updates.photo_url !== undefined ? updates.photo_url : existing.photo_url
  };

  if (updates.status === 'checked_in' && existing.status !== 'checked_in' && !updates.checked_in_at) {
    next.checked_in_at = now;
  }
  if (updates.status === 'pending') {
    next.checked_in_at = null;
    next.checkin_method = '';
  }

  db.prepare(`
    UPDATE guests
    SET name = ?, organization = ?, title = ?, phone = ?, email = ?,
        category = ?, notes = ?, status = ?, checkin_method = ?,
        checked_in_at = ?, signature_url = ?, photo_url = ?, updated_at = ?
    WHERE id = ?
  `).run(
    next.name, next.organization, next.title, next.phone, next.email,
    next.category, next.notes, next.status, next.checkin_method,
    next.checked_in_at, next.signature_url, next.photo_url, now, existing.id
  );

  return getGuestById(existing.id);
}

function deleteGuest(id) {
  const existing = getGuestById(id);
  if (!existing) return null;
  db.prepare('DELETE FROM guests WHERE id = ?').run(existing.id);
  return existing;
}

function addEvent(guestId, eventType, message, payload = {}) {
  const now = new Date().toISOString();
  const info = db.prepare(`
    INSERT INTO checkin_events (guest_id, event_type, message, payload, created_at)
    VALUES (?, ?, ?, ?, ?)
  `).run(guestId || null, eventType, message, JSON.stringify(payload), now);

  return {
    id: Number(info.lastInsertRowid),
    guest_id: guestId || null,
    event_type: eventType,
    message,
    payload,
    created_at: now
  };
}

function getRecentEvents(limit = 50) {
  const rows = db.prepare(`
    SELECT * FROM checkin_events
    WHERE COALESCE(dismissed, 0) = 0
    ORDER BY id DESC
    LIMIT ?
  `).all(Number(limit));

  return rows.map((row) => {
    let payload = {};
    try {
      payload = JSON.parse(row.payload || '{}');
    } catch {
      payload = {};
    }
    return { ...row, payload };
  });
}

function dismissEvent(id) {
  const existing = db.prepare('SELECT * FROM checkin_events WHERE id = ?').get(Number(id));
  if (!existing) return null;
  db.prepare('UPDATE checkin_events SET dismissed = 1 WHERE id = ?').run(Number(id));
  return existing;
}

function clearCheckbook() {
  const countRow = db.prepare('SELECT COUNT(*) AS count FROM guests').get();
  db.exec('BEGIN;');
  try {
    db.exec('DELETE FROM guests;');
    db.exec('DELETE FROM checkin_events;');
    db.exec('COMMIT;');
  } catch (err) {
    db.exec('ROLLBACK;');
    throw err;
  }

  // 清除已上傳的簽名與現場照片檔案
  if (fs.existsSync(UPLOADS_DIR)) {
    for (const file of fs.readdirSync(UPLOADS_DIR)) {
      const target = path.join(UPLOADS_DIR, file);
      try {
        if (fs.statSync(target).isFile()) fs.unlinkSync(target);
      } catch {
        // ignore file deletion errors
      }
    }
  }

  return Number(countRow.count || 0);
}

module.exports = {
  DATA_DIR,
  UPLOADS_DIR,
  generateCode,
  getSettings,
  updateSettings,
  getStats,
  listGuests,
  searchGuestsForKiosk,
  getGuestById,
  getGuestByCode,
  createGuest,
  updateGuest,
  deleteGuest,
  addEvent,
  getRecentEvents,
  dismissEvent,
  clearCheckbook
};
