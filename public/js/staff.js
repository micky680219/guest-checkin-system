(() => {
  let guests = [];
  let events = [];
  let soundEnabled = true;
  let desktopNotifyEnabled = false;
  let ws = null;
  let reconnectTimer = null;
  let audioCtx = null;
  let serverInfo = null;
  const highlightedIds = new Set();
  const dismissingEventIds = new Set();
  let vipFadeTimer = null;

  const $ = (id) => document.getElementById(id);

  function escapeHtml(str) {
    return String(str ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  function formatTime(iso) {
    if (!iso) return '-';
    return new Date(iso).toLocaleTimeString('zh-TW', { hour12: false });
  }

  function formatMethod(method) {
    const map = {
      form: '現場表單',
      search: '名單報到',
      qrcode: 'QR 掃描',
      staff: '工作人員手動'
    };
    return map[method] || '';
  }

  function categoryBadgeClass(cat) {
    if (cat === 'VIP') return 'badge-vip';
    if (cat === '講者') return 'badge-speaker';
    if (cat === '媒體') return 'badge-media';
    if (cat === '工作人員') return 'badge-staff';
    return 'badge-general';
  }

  function showToast(message, type = 'info') {
    const container = $('toastContainer');
    const el = document.createElement('div');
    el.className = `toast ${type}`;
    el.textContent = message;
    container.appendChild(el);
    setTimeout(() => el.remove(), 4200);
  }

  // ===== Web Audio API 即時合成提示音（免外部音檔）=====
  function playChime(isVip = false) {
    if (!soundEnabled) return;
    try {
      const Ctx = window.AudioContext || window.webkitAudioContext;
      if (!Ctx) return;
      if (!audioCtx) audioCtx = new Ctx();
      if (audioCtx.state === 'suspended') audioCtx.resume();

      const now = audioCtx.currentTime;
      const notes = isVip ? [587.33, 880, 1174.66] : [659.25, 987.77];
      notes.forEach((freq, idx) => {
        const osc = audioCtx.createOscillator();
        const gain = audioCtx.createGain();
        osc.type = isVip ? 'triangle' : 'sine';
        osc.frequency.setValueAtTime(freq, now + idx * 0.11);
        gain.gain.setValueAtTime(0.001, now + idx * 0.11);
        gain.gain.exponentialRampToValueAtTime(0.18, now + idx * 0.11 + 0.02);
        gain.gain.exponentialRampToValueAtTime(0.001, now + idx * 0.11 + 0.28);
        osc.connect(gain);
        gain.connect(audioCtx.destination);
        osc.start(now + idx * 0.11);
        osc.stop(now + idx * 0.11 + 0.3);
      });
    } catch {
      // ignore audio autoplay restrictions
    }
  }

  function sendDesktopNotification(guest) {
    if (!desktopNotifyEnabled || !('Notification' in window) || Notification.permission !== 'granted') return;
    const title = guest.category === 'VIP'
      ? `★ VIP 貴賓到場：${guest.name}`
      : `來賓簽到通知：${guest.name}`;
    const body = [
      guest.organization ? `${guest.organization}${guest.title ? ' / ' + guest.title : ''}` : null,
      `身分別：${guest.category} ｜ 報到碼：${guest.code}`,
      guest.notes ? `備註：${guest.notes}` : null
    ].filter(Boolean).join('\n');
    new Notification(title, { body });
  }

  // ===== 統計與畫面渲染 =====
  function renderStats(stats) {
    if (!stats) return;
    $('kpiTotal').textContent = stats.total;
    $('kpiCheckedIn').textContent = stats.checkedIn;
    $('kpiRate').textContent = `(${stats.checkInRate}%)`;
    $('kpiProgress').style.width = `${Math.min(100, stats.checkInRate)}%`;
    $('kpiPending').textContent = stats.pending;
    $('kpiVipChecked').textContent = stats.vipCheckedIn;
    $('kpiVipTotal').textContent = stats.vipTotal;
  }

  function getFilteredGuests() {
    const q = $('filterSearch').value.trim().toLowerCase();
    const status = $('filterStatus').value;
    const category = $('filterCategory').value;

    return guests.filter((g) => {
      if (status !== 'all' && g.status !== status) return false;
      if (category !== 'all' && g.category !== category) return false;
      if (q) {
        const hay = `${g.name} ${g.organization} ${g.title} ${g.phone} ${g.email} ${g.code} ${g.notes}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });
  }

  function renderTable() {
    const list = getFilteredGuests();
    const tbody = $('guestTableBody');

    if (list.length === 0) {
      tbody.innerHTML = '<tr><td colspan="7" class="empty-state">目前沒有符合篩選條件的來賓資料</td></tr>';
      return;
    }

    tbody.innerHTML = list.map((g) => {
      const checked = g.status === 'checked_in';
      const flash = highlightedIds.has(g.id) ? 'row-flash' : '';
      return `
        <tr class="${flash}" data-id="${g.id}">
          <td>
            <span class="badge ${checked ? 'badge-checked' : 'badge-pending'}">
              ${checked ? '● 已報到' : '○ 未報到'}
            </span>
          </td>
          <td>
            <div class="guest-name-cell">${escapeHtml(g.name)}</div>
            <div class="guest-sub">${escapeHtml(g.organization || '-')}${g.title ? ' · ' + escapeHtml(g.title) : ''}</div>
            <div class="guest-sub mono">${escapeHtml(g.code)}</div>
          </td>
          <td>
            <span class="badge ${categoryBadgeClass(g.category)}">${escapeHtml(g.category)}</span>
          </td>
          <td style="max-width:220px;">
            <div class="guest-sub">${escapeHtml(g.phone || '-')}</div>
            ${g.email ? `<div class="guest-sub">${escapeHtml(g.email)}</div>` : ''}
            ${g.notes ? `<div style="font-size:0.8rem; color:#b45309; margin-top:2px;">備註：${escapeHtml(g.notes)}</div>` : ''}
          </td>
          <td>
            ${checked
              ? `<div style="font-weight:600; font-variant-numeric:tabular-nums;">${formatTime(g.checked_in_at)}</div>
                 <div class="guest-sub">${formatMethod(g.checkin_method)}</div>`
              : '<span class="guest-sub">-</span>'}
          </td>
          <td>
            <div style="display:flex; gap:6px; align-items:center;">
              ${g.signature_url
                ? `<button class="thumb-btn" type="button" data-preview="${escapeHtml(g.signature_url)}" data-preview-title="${escapeHtml(g.name)} - 電子簽名" title="檢視電子簽名">
                     <img src="${escapeHtml(g.signature_url)}" alt="簽名" />
                   </button>`
                : ''}
              ${g.photo_url
                ? `<button class="thumb-btn" type="button" data-preview="${escapeHtml(g.photo_url)}" data-preview-title="${escapeHtml(g.name)} - 現場照片" title="檢視現場照片">
                     <img src="${escapeHtml(g.photo_url)}" alt="照片" />
                   </button>`
                : ''}
              ${!g.signature_url && !g.photo_url ? '<span class="guest-sub">-</span>' : ''}
            </div>
          </td>
          <td>
            <div style="display:flex; gap:5px; flex-wrap:wrap;">
              ${checked
                ? `<button class="btn btn-sm" type="button" data-action="undo" data-id="${g.id}">取消</button>`
                : `<button class="btn btn-sm btn-success" type="button" data-action="checkin" data-id="${g.id}">報到</button>`}
              <a class="btn btn-sm" href="/pass?code=${encodeURIComponent(g.code)}" target="_blank" rel="noopener" title="檢視電子報到證與 QR Code">憑證</a>
              <button class="btn btn-sm" type="button" data-action="edit" data-id="${g.id}">編輯</button>
              <button class="btn btn-sm btn-danger" type="button" data-action="delete" data-id="${g.id}">刪除</button>
            </div>
          </td>
        </tr>
      `;
    }).join('');
  }

  function renderFeed(newEventId = null) {
    const container = $('liveFeedList');
    if (events.length === 0) {
      container.innerHTML = '<div class="empty-state">尚無簽到動態，等待前台來賓報到...</div>';
      return;
    }

    container.innerHTML = events.map((ev) => {
      const isVip = ev.payload?.category === 'VIP' || ev.payload?.guest?.category === 'VIP';
      const isNew = newEventId && ev.id === newEventId;
      const isFading = dismissingEventIds.has(ev.id);
      return `
        <div class="feed-item ${isVip ? 'vip-item' : ''} ${isNew ? 'new-item' : ''} ${isFading ? 'fading-out' : ''}" data-event-id="${ev.id}">
          <div style="display:flex; justify-content:space-between; align-items:center; gap:8px;">
            <span class="feed-time">${formatTime(ev.created_at)}</span>
            ${isVip ? '<span class="badge badge-vip">VIP</span>' : ''}
          </div>
          <div class="feed-msg">${escapeHtml(ev.message)}</div>
          <div class="feed-item-footer">
            <button class="btn btn-sm btn-success" type="button" data-dismiss-event="${ev.id}" ${isFading ? 'disabled' : ''}>
              ${isFading ? '✓ 已介紹完畢' : '已介紹完畢'}
            </button>
          </div>
        </div>
      `;
    }).join('');
  }

  function fadeOutAndRemoveEvent(eventId) {
    if (dismissingEventIds.has(eventId)) return;
    dismissingEventIds.add(eventId);

    const itemEl = $('liveFeedList').querySelector(`.feed-item[data-event-id="${eventId}"]`);
    if (itemEl) {
      const btn = itemEl.querySelector('[data-dismiss-event]');
      if (btn) {
        btn.disabled = true;
        btn.textContent = '✓ 已介紹完畢';
      }
      // 強制重繪後觸發 1 秒淡出動畫
      void itemEl.offsetWidth;
      itemEl.classList.add('fading-out');
    }

    setTimeout(() => {
      dismissingEventIds.delete(eventId);
      events = events.filter((ev) => ev.id !== eventId);
      const currentEl = $('liveFeedList').querySelector(`.feed-item[data-event-id="${eventId}"]`);
      if (currentEl) currentEl.remove();
      if (events.length === 0) {
        $('liveFeedList').innerHTML = '<div class="empty-state">尚無簽到動態，等待前台來賓報到...</div>';
      }
    }, 1000);
  }

  $('liveFeedList').addEventListener('click', async (e) => {
    const btn = e.target.closest('[data-dismiss-event]');
    if (!btn) return;
    const eventId = Number(btn.dataset.dismissEvent);
    if (!eventId) return;

    fadeOutAndRemoveEvent(eventId);
    try {
      await fetch(`/api/events/${eventId}/dismiss`, { method: 'POST' });
    } catch {
      // ignore network error; local item already faded out
    }
  });

  function showVipBanner(guest) {
    clearTimeout(vipFadeTimer);
    const banner = $('vipBanner');
    banner.classList.remove('fading-out');
    $('btnDismissVip').disabled = false;
    $('btnDismissVip').textContent = '✓ 已介紹完畢';
    $('vipBannerTitle').textContent = `${guest.name}（${guest.category}）已抵達會場！`;
    $('vipBannerDesc').textContent = [
      guest.organization ? `${guest.organization}${guest.title ? ' / ' + guest.title : ''}` : null,
      `報到碼：${guest.code}`,
      `報到時間：${formatTime(guest.checked_in_at)}`,
      guest.notes ? `接待備註：${guest.notes}` : null
    ].filter(Boolean).join(' ｜ ');
    banner.classList.add('show');
  }

  $('btnDismissVip').addEventListener('click', () => {
    const banner = $('vipBanner');
    $('btnDismissVip').disabled = true;
    banner.classList.add('fading-out');
    clearTimeout(vipFadeTimer);
    vipFadeTimer = setTimeout(() => {
      banner.classList.remove('show', 'fading-out');
      $('btnDismissVip').disabled = false;
    }, 1000);
  });

  // ===== 資料載入 =====
  async function loadAllData() {
    try {
      const [infoRes, guestsRes, eventsRes] = await Promise.all([
        fetch('/api/info'),
        fetch('/api/guests'),
        fetch('/api/events/recent?limit=40')
      ]);
      serverInfo = await infoRes.json();
      const guestData = await guestsRes.json();
      const eventData = await eventsRes.json();

      if (serverInfo.eventName) {
        $('staffEventName').textContent = `${serverInfo.eventName} · 工作人員看板`;
        document.title = `${serverInfo.eventName} - 工作人員即時看板`;
      }
      guests = guestData.guests || [];
      events = eventData.events || [];
      renderStats(guestData.stats);
      renderTable();
      renderFeed();
    } catch {
      showToast('無法載入名單資料，請確認伺服器運行中', 'error');
    }
  }

  function upsertGuestLocal(guest, highlight = false) {
    const idx = guests.findIndex((g) => g.id === guest.id);
    if (idx >= 0) {
      guests[idx] = guest;
    } else {
      guests.unshift(guest);
    }
    guests.sort((a, b) => {
      if (a.status !== b.status) return a.status === 'checked_in' ? -1 : 1;
      const ta = a.checked_in_at || a.created_at || '';
      const tb = b.checked_in_at || b.created_at || '';
      return tb.localeCompare(ta);
    });

    if (highlight) {
      highlightedIds.add(guest.id);
      setTimeout(() => highlightedIds.delete(guest.id), 3000);
    }
    renderTable();
  }

  // ===== WebSocket 即時接收引擎 =====
  function setConnectionState(state, onlineStaff = null) {
    const pill = $('wsStatusPill');
    pill.classList.remove('online', 'reconnecting');
    if (state === 'online') {
      pill.classList.add('online');
      $('wsStatusText').textContent = '即時連線中';
    } else {
      pill.classList.add('reconnecting');
      $('wsStatusText').textContent = '重新連線中...';
    }
    if (onlineStaff !== null) {
      $('onlineStaffBadge').textContent = `(${onlineStaff} 位在線)`;
    }
  }

  function connectWebSocket() {
    clearTimeout(reconnectTimer);
    const protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
    ws = new WebSocket(`${protocol}//${window.location.host}/ws`);

    ws.addEventListener('open', () => {
      setConnectionState('online');
    });

    ws.addEventListener('message', (msg) => {
      try {
        const data = JSON.parse(msg.data);
        if (typeof data.onlineStaff === 'number') {
          setConnectionState('online', data.onlineStaff);
        }
        if (data.stats) renderStats(data.stats);

        if (data.type === 'guest_checked_in' && data.guest) {
          upsertGuestLocal(data.guest, true);
          if (data.event) {
            events.unshift(data.event);
            events = events.slice(0, 60);
            renderFeed(data.event.id);
          }
          const isVip = data.guest.category === 'VIP' || data.guest.category === '講者';
          playChime(isVip);
          sendDesktopNotification(data.guest);
          if (isVip) {
            showVipBanner(data.guest);
            showToast(`★ ${data.guest.category} 貴賓「${data.guest.name}」已抵達報到！`, 'vip');
          } else {
            showToast(`新來賓簽到：${data.guest.name}${data.guest.organization ? '（' + data.guest.organization + '）' : ''}`, 'success');
          }
        } else if (data.type === 'guest_created' && data.guest) {
          upsertGuestLocal(data.guest, false);
          if (data.event) {
            events.unshift(data.event);
            renderFeed(data.event.id);
          }
        } else if (data.type === 'guest_updated' && data.guest) {
          upsertGuestLocal(data.guest, false);
          if (data.event) {
            events.unshift(data.event);
            renderFeed(data.event.id);
          }
        } else if (data.type === 'guest_deleted') {
          guests = guests.filter((g) => g.id !== data.guestId);
          renderTable();
        } else if (data.type === 'guests_updated') {
          loadAllData();
        } else if (data.type === 'event_dismissed' && data.eventId) {
          fadeOutAndRemoveEvent(data.eventId);
        } else if (data.type === 'checkbook_cleared') {
          guests = [];
          events = [];
          dismissingEventIds.clear();
          $('vipBanner').classList.remove('show', 'fading-out');
          renderTable();
          renderFeed();
          showToast('簽到簿已清空並重置完成', 'info');
        } else if (data.type === 'settings_updated' && data.settings) {
          $('staffEventName').textContent = `${data.settings.event_name} · 工作人員看板`;
        }
      } catch {
        // ignore parse errors
      }
    });

    ws.addEventListener('close', () => {
      setConnectionState('reconnecting');
      reconnectTimer = setTimeout(connectWebSocket, 2000);
    });

    ws.addEventListener('error', () => {
      ws.close();
    });
  }

  // ===== 表格操作與篩選 =====
  $('filterSearch').addEventListener('input', renderTable);
  $('filterStatus').addEventListener('change', renderTable);
  $('filterCategory').addEventListener('change', renderTable);

  $('guestTableBody').addEventListener('click', async (e) => {
    const previewBtn = e.target.closest('[data-preview]');
    if (previewBtn) {
      $('previewImg').src = previewBtn.dataset.preview;
      $('previewTitle').textContent = previewBtn.dataset.previewTitle || '留存預覽';
      $('previewModal').classList.add('open');
      return;
    }

    const actionBtn = e.target.closest('[data-action]');
    if (!actionBtn) return;
    const id = Number(actionBtn.dataset.id);
    const action = actionBtn.dataset.action;
    const guest = guests.find((g) => g.id === id);
    if (!guest) return;

    if (action === 'checkin') {
      await fetch(`/api/guests/${id}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ status: 'checked_in', checkin_method: 'staff' })
      });
    } else if (action === 'undo') {
      await fetch(`/api/guests/${id}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ status: 'pending' })
      });
      showToast(`已將 ${guest.name} 恢復為未報到`, 'info');
    } else if (action === 'edit') {
      openGuestModal(guest);
    } else if (action === 'delete') {
      if (!confirm(`確定要刪除來賓「${guest.name}」的紀錄嗎？`)) return;
      await fetch(`/api/guests/${id}`, { method: 'DELETE' });
      showToast(`已刪除 ${guest.name}`, 'info');
    }
  });

  // ===== 新增／編輯來賓 =====
  function openGuestModal(guest = null) {
    $('guestModalTitle').textContent = guest ? `編輯來賓：${guest.name}` : '新增預先名單';
    $('mGuestId').value = guest ? guest.id : '';
    $('mName').value = guest ? guest.name : '';
    $('mCode').value = guest ? guest.code : '';
    $('mCode').disabled = Boolean(guest);
    $('mOrg').value = guest ? guest.organization : '';
    $('mTitle').value = guest ? guest.title : '';
    $('mPhone').value = guest ? guest.phone : '';
    $('mEmail').value = guest ? guest.email : '';
    $('mCategory').value = guest ? guest.category : '一般來賓';
    $('mNotes').value = guest ? guest.notes : '';
    $('guestModal').classList.add('open');
  }

  $('btnAddGuest').addEventListener('click', () => openGuestModal(null));

  $('guestForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    const id = $('mGuestId').value;
    const payload = {
      name: $('mName').value.trim(),
      code: $('mCode').value.trim(),
      organization: $('mOrg').value.trim(),
      title: $('mTitle').value.trim(),
      phone: $('mPhone').value.trim(),
      email: $('mEmail').value.trim(),
      category: $('mCategory').value,
      notes: $('mNotes').value.trim()
    };

    const url = id ? `/api/guests/${id}` : '/api/guests';
    const method = id ? 'PATCH' : 'POST';
    const res = await fetch(url, {
      method,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload)
    });
    const data = await res.json();
    if (!res.ok) {
      showToast(data.error || '儲存失敗', 'error');
      return;
    }
    $('guestModal').classList.remove('open');
    showToast(id ? '已更新來賓資料' : '已新增預先名單', 'success');
  });

  // ===== CSV 匯入 =====
  $('btnOpenImport').addEventListener('click', () => {
    $('csvFileInput').value = '';
    $('csvTextArea').value = '';
    $('importModal').classList.add('open');
  });

  $('csvFileInput').addEventListener('change', (e) => {
    const file = e.target.files?.[0];
    if (!file) return;
    const reader = new FileReader();
    reader.onload = () => { $('csvTextArea').value = reader.result; };
    reader.readAsText(file, 'utf-8');
  });

  $('btnSubmitImport').addEventListener('click', async () => {
    const csv = $('csvTextArea').value.trim();
    if (!csv) {
      showToast('請先選擇檔案或貼上 CSV 內容', 'error');
      return;
    }
    const res = await fetch('/api/guests/import', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ csv })
    });
    const data = await res.json();
    if (!res.ok) {
      showToast(data.error || '匯入失敗', 'error');
      return;
    }
    $('importModal').classList.remove('open');
    showToast(`成功匯入 ${data.created} 筆名單（略過 ${data.skipped} 筆重複或空白）`, 'success');
  });

  // ===== 系統設定與 Webhook =====
  function syncWebhookFields() {
    const isLine = $('sWebhookType').value === 'line_messaging';
    $('webhookUrlRow').style.display = isLine ? 'none' : 'flex';
    $('lineTokenRow').style.display = isLine ? 'flex' : 'none';
    $('lineTargetRow').style.display = isLine ? 'flex' : 'none';
  }

  $('sWebhookType').addEventListener('change', syncWebhookFields);

  $('btnOpenSettings').addEventListener('click', async () => {
    const res = await fetch('/api/settings');
    const { settings } = await res.json();
    $('sEventName').value = settings.event_name || '';
    $('sEventSubtitle').value = settings.event_subtitle || '';
    $('sRequireSig').checked = settings.require_signature === 'true';
    $('sWebhookType').value = settings.webhook_type || 'generic';
    $('sWebhookUrl').value = settings.webhook_url || '';
    $('sWebhookToken').value = settings.webhook_token || '';
    $('sWebhookTarget').value = settings.webhook_target_id || '';
    $('sWebhookVipOnly').checked = settings.webhook_vip_only === 'true';
    syncWebhookFields();
    $('settingsModal').classList.add('open');
  });

  async function saveSettingsFromForm() {
    const payload = {
      event_name: $('sEventName').value.trim(),
      event_subtitle: $('sEventSubtitle').value.trim(),
      require_signature: String($('sRequireSig').checked),
      webhook_type: $('sWebhookType').value,
      webhook_url: $('sWebhookUrl').value.trim(),
      webhook_token: $('sWebhookToken').value.trim(),
      webhook_target_id: $('sWebhookTarget').value.trim(),
      webhook_vip_only: String($('sWebhookVipOnly').checked)
    };
    const res = await fetch('/api/settings', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload)
    });
    return res.ok;
  }

  $('settingsForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    const ok = await saveSettingsFromForm();
    if (ok) {
      $('settingsModal').classList.remove('open');
      showToast('已儲存活動與 Webhook 設定', 'success');
    }
  });

  $('btnTestWebhook').addEventListener('click', async () => {
    await saveSettingsFromForm();
    const res = await fetch('/api/settings/test-webhook', { method: 'POST' });
    const { result } = await res.json();
    if (result?.ok) {
      showToast('測試推播發送成功！', 'success');
    } else if (result?.skipped) {
      showToast(`略過發送：${result.reason}`, 'error');
    } else {
      showToast(`推播失敗：${result?.error || 'HTTP ' + result?.status}`, 'error');
    }
  });

  // ===== 刪除此簽到簿並匯出 CSV（年月日檔名）=====
  $('btnClearAndExport').addEventListener('click', async () => {
    const now = new Date();
    const ymd = `${now.getFullYear()}${String(now.getMonth() + 1).padStart(2, '0')}${String(now.getDate()).padStart(2, '0')}`;
    const ok = confirm(
      `確定要「刪除此簽到簿並匯出 CSV」嗎？\n\n` +
      `系統將先下載完整簽到名單檔案（${ymd}.csv），接著清空目前所有來賓名單、即時通知與留存簽名／照片，此操作無法復原。`
    );
    if (!ok) return;

    const btn = $('btnClearAndExport');
    btn.disabled = true;
    btn.textContent = '匯出並清空中...';

    try {
      const res = await fetch('/api/checkbook/clear-and-export', { method: 'POST' });
      const data = await res.json();
      if (!res.ok) {
        throw new Error(data.error || '操作失敗');
      }

      const blob = new Blob([data.csv], { type: 'text/csv;charset=utf-8;' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = data.filename || `${ymd}.csv`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 1000);

      guests = [];
      events = [];
      dismissingEventIds.clear();
      $('vipBanner').classList.remove('show', 'fading-out');
      renderStats(data.stats);
      renderTable();
      renderFeed();
      showToast(`已匯出 ${a.download}，並清空 ${data.deletedCount} 筆簽到簿資料`, 'success');
    } catch (err) {
      showToast(err.message || '刪除此簽到簿失敗', 'error');
    } finally {
      btn.disabled = false;
      btn.textContent = '刪除此簽到簿並匯出CSV';
    }
  });

  // ===== 音效、桌面通知、會場 QR Code =====
  $('btnToggleSound').addEventListener('click', () => {
    soundEnabled = !soundEnabled;
    $('btnToggleSound').textContent = soundEnabled ? '🔊 提示音：開' : '🔇 提示音：關';
    if (soundEnabled) playChime(false);
  });

  $('btnTestSound').addEventListener('click', () => {
    const prev = soundEnabled;
    soundEnabled = true;
    playChime(true);
    soundEnabled = prev;
  });

  $('btnDesktopNotify').addEventListener('click', async () => {
    if (!('Notification' in window)) {
      showToast('此瀏覽器不支援桌面通知', 'error');
      return;
    }
    if (Notification.permission === 'granted') {
      desktopNotifyEnabled = !desktopNotifyEnabled;
      $('btnDesktopNotify').textContent = desktopNotifyEnabled ? '🔔 桌面通知：開' : '🔔 桌面通知：關';
      return;
    }
    const perm = await Notification.requestPermission();
    if (perm === 'granted') {
      desktopNotifyEnabled = true;
      $('btnDesktopNotify').textContent = '🔔 桌面通知：開';
      showToast('已啟用瀏覽器桌面推播通知', 'success');
    } else {
      showToast('未授權桌面通知權限', 'error');
    }
  });

  $('btnStaffQr').addEventListener('click', () => {
    const primaryUrl = serverInfo?.primaryCheckinUrl || window.location.origin;
    $('staffQrImg').src = `/api/qr?text=${encodeURIComponent(primaryUrl)}`;
    const allUrls = [serverInfo?.localUrl, ...(serverInfo?.lanUrls || [])].filter(Boolean);
    $('staffVenueLinks').innerHTML = `
      <div style="font-weight:700; margin-bottom:4px;">前台簽到網址：</div>
      ${allUrls.map((u) => `<div class="mono">${escapeHtml(u)}/</div>`).join('')}
      <div style="font-weight:700; margin:10px 0 4px;">工作人員看板網址：</div>
      ${allUrls.map((u) => `<div class="mono">${escapeHtml(u)}/staff</div>`).join('')}
    `;
    $('staffQrModal').classList.add('open');
  });

  // 關閉 Modal 共用邏輯
  document.querySelectorAll('[data-close-modal]').forEach((btn) => {
    btn.addEventListener('click', () => {
      $(btn.dataset.closeModal).classList.remove('open');
    });
  });

  document.querySelectorAll('.modal-backdrop').forEach((backdrop) => {
    backdrop.addEventListener('click', (e) => {
      if (e.target === backdrop) backdrop.classList.remove('open');
    });
  });

  loadAllData();
  connectWebSocket();
})();
