(() => {
  let activeTab = 'form';
  let selectedGuest = null;
  let requireSignature = false;
  let hasSignature = false;
  let photoDataUrl = '';
  let cameraStream = null;
  let qrStream = null;
  let qrScanTimer = null;
  let venueUrl = window.location.origin;

  const $ = (id) => document.getElementById(id);

  function showToast(message, type = 'info') {
    const container = $('toastContainer');
    const el = document.createElement('div');
    el.className = `toast ${type}`;
    el.textContent = message;
    container.appendChild(el);
    setTimeout(() => el.remove(), 3600);
  }

  function categoryBadgeClass(cat) {
    if (cat === 'VIP') return 'badge-vip';
    if (cat === '講者') return 'badge-speaker';
    if (cat === '媒體') return 'badge-media';
    if (cat === '工作人員') return 'badge-staff';
    return 'badge-general';
  }

  function escapeHtml(str) {
    return String(str ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  // ===== 初始化系統資訊 =====
  async function loadInfo() {
    try {
      const res = await fetch('/api/info');
      const info = await res.json();
      if (info.eventName) {
        $('eventName').textContent = info.eventName;
        document.title = `${info.eventName} - 前台簽到`;
      }
      if (info.eventSubtitle) $('eventSubtitle').textContent = info.eventSubtitle;
      requireSignature = Boolean(info.requireSignature);
      if (requireSignature) {
        $('sigHint').textContent = '本次活動規定：送出前請先完成電子簽名';
        $('sigHint').style.color = '#dc2626';
      }
      venueUrl = info.primaryCheckinUrl || window.location.origin;
    } catch {
      // ignore
    }
  }

  // ===== 頁籤切換 =====
  function switchTab(tab) {
    activeTab = tab;
    document.querySelectorAll('.tab-btn').forEach((btn) => {
      btn.classList.toggle('active', btn.dataset.tab === tab);
    });
    document.querySelectorAll('.tab-panel').forEach((panel) => {
      panel.classList.toggle('active', panel.id === `tab-${tab}`);
    });
    if (tab !== 'qr') stopQrScanner();
    $('submitArea').style.display = tab === 'qr' ? 'none' : 'flex';
  }

  document.querySelectorAll('.tab-btn').forEach((btn) => {
    btn.addEventListener('click', () => switchTab(btn.dataset.tab));
  });

  // ===== 預先名單即時搜尋 =====
  let searchTimer = null;
  $('kioskSearchInput').addEventListener('input', (e) => {
    clearTimeout(searchTimer);
    const q = e.target.value.trim();
    if (!q) {
      $('kioskSearchResults').innerHTML = '<div class="empty-state">請輸入姓名、單位或報到碼查詢預先名單</div>';
      return;
    }
    searchTimer = setTimeout(() => runKioskSearch(q), 180);
  });

  async function runKioskSearch(q) {
    try {
      const res = await fetch(`/api/guests/search?q=${encodeURIComponent(q)}`);
      const data = await res.json();
      const list = data.guests || [];
      if (list.length === 0) {
        $('kioskSearchResults').innerHTML =
          '<div class="empty-state">查無相符名單，請確認輸入內容或切換至「1. 現場填寫簽到」直接登記。</div>';
        return;
      }

      $('kioskSearchResults').innerHTML = list.map((g) => {
        const checked = g.status === 'checked_in';
        const isSelected = selectedGuest && selectedGuest.id === g.id;
        return `
          <div class="guest-pick-card ${isSelected ? 'selected' : ''}" data-guest-id="${g.id}">
            <div>
              <div style="display:flex; align-items:center; gap:8px; flex-wrap:wrap;">
                <strong>${escapeHtml(g.name)}</strong>
                <span class="badge ${categoryBadgeClass(g.category)}">${escapeHtml(g.category)}</span>
                <span class="mono" style="color:var(--text-muted);">${escapeHtml(g.code)}</span>
                ${checked ? '<span class="badge badge-checked">已報到</span>' : '<span class="badge badge-pending">待報到</span>'}
              </div>
              <div class="guest-pick-meta">
                ${escapeHtml(g.organization || '未填單位')}${g.title ? ' · ' + escapeHtml(g.title) : ''}
                ${g.phoneMasked ? ' · ' + escapeHtml(g.phoneMasked) : ''}
              </div>
            </div>
            <div style="display:flex; gap:6px;">
              <button class="btn btn-sm ${isSelected ? 'btn-primary' : ''}" type="button" data-action="select">
                ${isSelected ? '已選取' : '選取'}
              </button>
              <button class="btn btn-sm btn-success" type="button" data-action="instant">
                ${checked ? '更新簽到' : '一鍵簽到'}
              </button>
            </div>
          </div>
        `;
      }).join('');

      $('kioskSearchResults').querySelectorAll('.guest-pick-card').forEach((card, idx) => {
        const guest = list[idx];
        card.querySelector('[data-action="select"]').addEventListener('click', () => {
          selectGuest(guest);
          runKioskSearch($('kioskSearchInput').value.trim());
        });
        card.querySelector('[data-action="instant"]').addEventListener('click', () => {
          selectGuest(guest);
          submitCheckin('search');
        });
      });
    } catch {
      showToast('搜尋失敗，請檢查連線', 'error');
    }
  }

  function selectGuest(guest) {
    selectedGuest = guest;
    $('selectedGuestBanner').style.display = 'block';
    $('selectedGuestTitle').textContent = `${guest.name}（${guest.category}｜${guest.code}）${guest.organization ? ' - ' + guest.organization : ''}`;
  }

  $('btnClearSelected').addEventListener('click', () => {
    selectedGuest = null;
    $('selectedGuestBanner').style.display = 'none';
    if ($('kioskSearchInput').value.trim()) {
      runKioskSearch($('kioskSearchInput').value.trim());
    }
  });

  // ===== QR Code 掃描與報到碼核銷 =====
  function extractCodeFromQr(raw) {
    const trimmed = String(raw || '').trim();
    if (!trimmed) return '';
    try {
      const url = new URL(trimmed);
      const codeParam = url.searchParams.get('code');
      if (codeParam) return codeParam.trim();
    } catch {
      // not a URL
    }
    return trimmed;
  }

  async function submitQrCode() {
    const code = extractCodeFromQr($('qrCodeInput').value);
    if (!code) {
      showToast('請輸入或掃描報到碼', 'error');
      return;
    }
    await submitCheckin('qrcode', { code });
  }

  $('btnLookupCode').addEventListener('click', submitQrCode);
  $('qrCodeInput').addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      submitQrCode();
    }
  });

  async function startQrScanner() {
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
      $('scannerStatus').textContent = '此瀏覽器不支援相機存取（區網環境請使用 localhost 或 HTTPS，或直接以掃碼槍／手動輸入報到碼）';
      return;
    }
    try {
      qrStream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: 'environment' } });
      const video = $('qrVideo');
      video.srcObject = qrStream;
      await video.play();
      video.style.display = 'block';
      $('scannerPlaceholder').style.display = 'none';
      $('btnStartScan').style.display = 'none';
      $('btnStopScan').style.display = 'inline-flex';

      if ('BarcodeDetector' in window) {
        const detector = new window.BarcodeDetector({ formats: ['qr_code'] });
        $('scannerStatus').textContent = '鏡頭已啟動，請將 QR Code 對準畫面...';
        qrScanTimer = setInterval(async () => {
          if (!qrStream || video.readyState < 2) return;
          try {
            const barcodes = await detector.detect(video);
            if (barcodes.length > 0 && barcodes[0].rawValue) {
              const code = extractCodeFromQr(barcodes[0].rawValue);
              $('qrCodeInput').value = code;
              stopQrScanner();
              showToast(`已掃描報到碼：${code}`, 'success');
              await submitCheckin('qrcode', { code });
            }
          } catch {
            // ignore detection frame error
          }
        }, 350);
      } else {
        $('scannerStatus').textContent = '鏡頭已啟動，但此瀏覽器未支援 BarcodeDetector，請手動輸入報到碼或使用 USB 掃碼槍。';
      }
    } catch (err) {
      $('scannerStatus').textContent = `無法開啟鏡頭：${err.message}`;
    }
  }

  function stopQrScanner() {
    if (qrScanTimer) {
      clearInterval(qrScanTimer);
      qrScanTimer = null;
    }
    if (qrStream) {
      qrStream.getTracks().forEach((t) => t.stop());
      qrStream = null;
    }
    $('qrVideo').style.display = 'none';
    $('scannerPlaceholder').style.display = 'block';
    $('btnStartScan').style.display = 'inline-flex';
    $('btnStopScan').style.display = 'none';
  }

  $('btnStartScan').addEventListener('click', startQrScanner);
  $('btnStopScan').addEventListener('click', stopQrScanner);

  // ===== 電子簽名板 =====
  const sigCanvas = $('signatureCanvas');
  const sigCtx = sigCanvas.getContext('2d');
  let drawing = false;

  function initSigCanvas() {
    sigCtx.fillStyle = '#ffffff';
    sigCtx.fillRect(0, 0, sigCanvas.width, sigCanvas.height);
    sigCtx.strokeStyle = '#0f172a';
    sigCtx.lineWidth = 2.6;
    sigCtx.lineCap = 'round';
    sigCtx.lineJoin = 'round';
    hasSignature = false;
  }

  function getCanvasPos(e) {
    const rect = sigCanvas.getBoundingClientRect();
    const scaleX = sigCanvas.width / rect.width;
    const scaleY = sigCanvas.height / rect.height;
    return {
      x: (e.clientX - rect.left) * scaleX,
      y: (e.clientY - rect.top) * scaleY
    };
  }

  sigCanvas.addEventListener('pointerdown', (e) => {
    drawing = true;
    sigCanvas.setPointerCapture(e.pointerId);
    const pos = getCanvasPos(e);
    sigCtx.beginPath();
    sigCtx.moveTo(pos.x, pos.y);
  });

  sigCanvas.addEventListener('pointermove', (e) => {
    if (!drawing) return;
    const pos = getCanvasPos(e);
    sigCtx.lineTo(pos.x, pos.y);
    sigCtx.stroke();
    hasSignature = true;
  });

  const endDraw = () => { drawing = false; };
  sigCanvas.addEventListener('pointerup', endDraw);
  sigCanvas.addEventListener('pointercancel', endDraw);
  $('btnClearSig').addEventListener('click', initSigCanvas);
  initSigCanvas();

  // ===== 現場拍照／上傳照片 =====
  function stopCamera() {
    if (cameraStream) {
      cameraStream.getTracks().forEach((t) => t.stop());
      cameraStream = null;
    }
    $('cameraVideo').style.display = 'none';
    $('btnCapturePhoto').style.display = 'none';
    $('btnOpenCamera').textContent = '開啟相機';
  }

  function setPhotoPreview(dataUrl) {
    photoDataUrl = dataUrl;
    if (dataUrl) {
      $('photoPreview').src = dataUrl;
      $('photoPreview').style.display = 'block';
      $('photoPlaceholder').style.display = 'none';
      $('btnClearPhoto').style.display = 'inline-flex';
    } else {
      $('photoPreview').style.display = 'none';
      $('photoPlaceholder').style.display = 'block';
      $('btnClearPhoto').style.display = 'none';
    }
  }

  $('btnOpenCamera').addEventListener('click', async () => {
    if (cameraStream) {
      stopCamera();
      return;
    }
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
      showToast('瀏覽器不支援直接開啟相機，請使用「上傳照片」', 'error');
      return;
    }
    try {
      cameraStream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: 'user' } });
      const video = $('cameraVideo');
      video.srcObject = cameraStream;
      await video.play();
      video.style.display = 'block';
      $('photoPlaceholder').style.display = 'none';
      $('photoPreview').style.display = 'none';
      $('btnCapturePhoto').style.display = 'inline-flex';
      $('btnOpenCamera').textContent = '關閉相機';
    } catch (err) {
      showToast(`無法開啟相機：${err.message}`, 'error');
    }
  });

  $('btnCapturePhoto').addEventListener('click', () => {
    const video = $('cameraVideo');
    const c = document.createElement('canvas');
    const maxW = 640;
    const ratio = video.videoWidth ? Math.min(1, maxW / video.videoWidth) : 1;
    c.width = (video.videoWidth || 640) * ratio;
    c.height = (video.videoHeight || 480) * ratio;
    c.getContext('2d').drawImage(video, 0, 0, c.width, c.height);
    const jpeg = c.toDataURL('image/jpeg', 0.82);
    stopCamera();
    setPhotoPreview(jpeg);
    showToast('已完成現場拍照', 'success');
  });

  $('photoFileInput').addEventListener('change', (e) => {
    const file = e.target.files?.[0];
    if (!file) return;
    const reader = new FileReader();
    reader.onload = () => {
      const img = new Image();
      img.onload = () => {
        const c = document.createElement('canvas');
        const maxW = 720;
        const ratio = Math.min(1, maxW / img.width);
        c.width = img.width * ratio;
        c.height = img.height * ratio;
        c.getContext('2d').drawImage(img, 0, 0, c.width, c.height);
        stopCamera();
        setPhotoPreview(c.toDataURL('image/jpeg', 0.82));
      };
      img.src = reader.result;
    };
    reader.readAsDataURL(file);
  });

  $('btnClearPhoto').addEventListener('click', () => {
    setPhotoPreview('');
    $('photoFileInput').value = '';
  });

  // ===== 核心送出簽到 =====
  async function submitCheckin(forcedMethod = null, extra = {}) {
    const method = forcedMethod || activeTab;
    const payload = {
      method,
      signatureData: hasSignature ? sigCanvas.toDataURL('image/png') : '',
      photoData: photoDataUrl || ''
    };

    if (requireSignature && !hasSignature) {
      showToast('本次活動要求先完成電子簽名再送出', 'error');
      return;
    }

    if (method === 'form') {
      const name = $('fName').value.trim();
      if (!name) {
        showToast('請輸入您的姓名', 'error');
        $('fName').focus();
        return;
      }
      payload.name = name;
      payload.category = $('fCategory').value;
      payload.organization = $('fOrg').value.trim();
      payload.title = $('fTitle').value.trim();
      payload.phone = $('fPhone').value.trim();
      payload.email = $('fEmail').value.trim();
      payload.notes = $('fNotes').value.trim();
    } else if (method === 'search') {
      if (!selectedGuest) {
        showToast('請先從預先名單選取您的資料', 'error');
        return;
      }
      payload.guestId = selectedGuest.id;
    } else if (method === 'qrcode') {
      payload.code = extra.code;
    }

    const btn = $('btnSubmitCheckin');
    btn.disabled = true;
    btn.textContent = '資料上傳中...';

    try {
      const res = await fetch('/api/checkin', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload)
      });
      const data = await res.json();
      if (!res.ok) {
        throw new Error(data.error || '簽到失敗，請稍後再試');
      }
      showSuccessResult(data.guest, data.alreadyCheckedIn);
    } catch (err) {
      showToast(err.message, 'error');
    } finally {
      btn.disabled = false;
      btn.textContent = '確認簽到並即時通知會場工作人員';
    }
  }

  $('btnSubmitCheckin').addEventListener('click', () => submitCheckin());

  function showSuccessResult(guest, alreadyCheckedIn) {
    stopCamera();
    stopQrScanner();

    $('checkinCard').style.display = 'none';
    $('successCard').style.display = 'block';

    const panel = $('successPanel');
    panel.classList.toggle('is-vip', guest.category === 'VIP');

    const timeStr = guest.checked_in_at
      ? new Date(guest.checked_in_at).toLocaleTimeString('zh-TW', { hour12: false })
      : '';

    $('successTitle').textContent = alreadyCheckedIn
      ? `${guest.name} 您好，您已完成過報到`
      : guest.category === 'VIP'
        ? `歡迎蒞臨！${guest.name} 貴賓`
        : `簽到成功！歡迎 ${guest.name}`;

    $('successSub').textContent = alreadyCheckedIn
      ? `首次報到時間：${timeStr}（已同步最新補充資料給工作人員）`
      : `簽到資料已於 ${timeStr} 即時通知會場工作人員，祝您活動愉快！`;

    $('successMeta').innerHTML = `
      <span class="badge ${categoryBadgeClass(guest.category)}">${escapeHtml(guest.category)}</span>
      <span class="badge badge-checked mono">報到碼：${escapeHtml(guest.code)}</span>
      ${guest.organization ? `<span class="badge badge-general">${escapeHtml(guest.organization)}</span>` : ''}
    `;

    const passUrl = `${venueUrl}/pass?code=${encodeURIComponent(guest.code)}`;
    $('successPassQr').src = `/api/qr?text=${encodeURIComponent(passUrl)}`;
    $('btnOpenPass').href = `/pass?code=${encodeURIComponent(guest.code)}`;
  }

  function resetForNextGuest() {
    $('walkinForm').reset();
    selectedGuest = null;
    $('selectedGuestBanner').style.display = 'none';
    $('kioskSearchInput').value = '';
    $('kioskSearchResults').innerHTML = '<div class="empty-state">請輸入姓名、單位或報到碼查詢預先名單</div>';
    $('qrCodeInput').value = '';
    initSigCanvas();
    setPhotoPreview('');
    $('photoFileInput').value = '';
    $('successCard').style.display = 'none';
    $('checkinCard').style.display = 'block';
    window.scrollTo({ top: 0, behavior: 'smooth' });
  }

  $('btnNextGuest').addEventListener('click', resetForNextGuest);

  // ===== 會場 QR Code 彈窗 =====
  $('btnShowVenueQr').addEventListener('click', () => {
    $('venueQrImg').src = `/api/qr?text=${encodeURIComponent(venueUrl)}`;
    $('venueUrlText').textContent = venueUrl;
    $('venueQrModal').classList.add('open');
  });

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

  // 支援網址帶 ?code=VIP-001 直接切換到 QR 頁籤並填入
  const urlCode = new URLSearchParams(window.location.search).get('code');
  if (urlCode) {
    switchTab('qr');
    $('qrCodeInput').value = urlCode;
  }

  loadInfo();
})();
