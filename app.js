/**
 * SealCode Scanner UI Controller
 * すべての画像・デコード結果はメモリ上のみで一時保持され、
 * 画面を閉じる・再読み取り・ページ離脱時に即時破棄します。
 * localStorage / sessionStorage / IndexedDB / Cookie / 外部送信は一切行いません。
 */
(function () {
  'use strict';

  const screens = {
    home: document.getElementById('screen-home'),
    scanner: document.getElementById('screen-scanner'),
    search: document.getElementById('screen-search'),
    result: document.getElementById('screen-result'),
  };

  const els = {
    btnStartCamera: document.getElementById('btn-start-camera'),
    btnOpenSearch: document.getElementById('btn-open-search'),
    btnSearchHome: document.getElementById('btn-search-home'),
    btnSearchBack: document.getElementById('btn-search-back'),
    searchForm: document.getElementById('search-form'),
    searchInput: document.getElementById('input-search-query'),
    searchFrame: document.getElementById('search-frame'),
    searchPlaceholder: document.getElementById('search-placeholder'),
    btnCloseScanner: document.getElementById('btn-close-scanner'),
    btnToggleTorch: document.getElementById('btn-toggle-torch'),
    btnSwitchCamera: document.getElementById('btn-switch-camera'),
    video: document.getElementById('camera-video'),
    canvas: document.getElementById('decode-canvas'),
    viewfinder: document.getElementById('viewfinder'),
    errorCard: document.getElementById('camera-error-card'),
    errorTitle: document.getElementById('camera-error-title'),
    errorMessage: document.getElementById('camera-error-message'),
    btnRetryCamera: document.getElementById('btn-retry-camera'),
    btnErrorHome: document.getElementById('btn-error-home'),

    resultLockHeader: document.getElementById('result-lock-header'),
    plainArea: document.getElementById('result-plain-area'),
    decodedText: document.getElementById('decoded-text'),
    unlockForm: document.getElementById('unlock-form'),
    unlockInput: document.getElementById('input-unlock-pass'),
    unlockError: document.getElementById('unlock-error'),
    btnUnlockSubmit: document.getElementById('btn-unlock-submit'),
    btnResultHome: document.getElementById('btn-result-home'),
  };

  // 一時状態（永続化しない）
  let mediaStream = null;
  let rafId = null;
  let scanning = false;
  let lastScanAt = 0;
  let currentFacing = 'environment';
  let torchOn = false;
  let hasMultipleCameras = false;
  let pendingEncryptedBytes = null;

  const ctx = els.canvas.getContext('2d', { willReadFrequently: true });

  // ---------------------------------------------------------------------------
  // 画面切り替え & メモリ完全破棄
  // ---------------------------------------------------------------------------
  function showScreen(name) {
    Object.keys(screens).forEach((k) => {
      screens[k].hidden = k !== name;
    });
  }

  function wipeCanvas() {
    if (els.canvas.width > 0 && els.canvas.height > 0) {
      ctx.clearRect(0, 0, els.canvas.width, els.canvas.height);
    }
    els.canvas.width = 0;
    els.canvas.height = 0;
  }

  function wipeResultMemory() {
    if (pendingEncryptedBytes) {
      pendingEncryptedBytes.fill(0);
      pendingEncryptedBytes = null;
    }
    els.decodedText.textContent = '';
    els.unlockInput.value = '';
    els.unlockError.textContent = '';
    els.unlockError.hidden = true;
    els.resultLockHeader.hidden = true;
    wipeCanvas();
  }

  // ---------------------------------------------------------------------------
  // 検索画面（結果はサイト内の枠内でのみ表示する）
  // ---------------------------------------------------------------------------
  let lastSearchQuery = '';
  let searchFrameDepth = 0;
  let searchResultsPending = false;
  let searchBackPending = false;

  function openSearch() {
    showScreen('search');
    els.searchInput.focus();
  }

  function closeSearch() {
    lastSearchQuery = '';
    searchFrameDepth = 0;
    searchResultsPending = false;
    searchBackPending = false;
    els.btnSearchBack.disabled = true;
    els.searchFrame.src = 'about:blank';
    els.searchFrame.hidden = true;
    els.searchPlaceholder.hidden = false;
    els.searchInput.value = '';
    showScreen('home');
  }

  function runSearch(query) {
    lastSearchQuery = query;
    searchFrameDepth = 0;
    searchResultsPending = true;
    searchBackPending = false;
    els.btnSearchBack.disabled = false;
    els.searchPlaceholder.hidden = true;
    els.searchFrame.hidden = false;
    els.searchFrame.src = 'https://websearch.excite.co.jp/?q=' + encodeURIComponent(query);
  }

  function searchBack() {
    if (!lastSearchQuery) return;
    if (searchFrameDepth > 1) {
      searchBackPending = true;
      try {
        els.searchFrame.contentWindow.history.back();
        return;
      } catch (e) {
        searchBackPending = false;
      }
    }
    runSearch(lastSearchQuery);
  }

  // ---------------------------------------------------------------------------
  // カメラ制御
  // ---------------------------------------------------------------------------
  function stopCamera() {
    scanning = false;
    if (rafId !== null) {
      cancelAnimationFrame(rafId);
      rafId = null;
    }
    torchOn = false;
    els.btnToggleTorch.classList.remove('is-active');
    els.btnToggleTorch.hidden = true;

    if (mediaStream) {
      mediaStream.getTracks().forEach((track) => {
        try {
          track.stop();
        } catch (_) {
          // ignore
        }
      });
      mediaStream = null;
    }
    els.video.srcObject = null;
    els.viewfinder.classList.remove('is-locked');
    wipeCanvas();
  }

  function showCameraError(title, message) {
    els.errorTitle.textContent = title;
    els.errorMessage.textContent = message;
    els.errorCard.hidden = false;
    els.viewfinder.hidden = true;
  }

  function hideCameraError() {
    els.errorCard.hidden = true;
    els.viewfinder.hidden = false;
  }

  async function detectCameraCount() {
    if (!navigator.mediaDevices || !navigator.mediaDevices.enumerateDevices) {
      return;
    }
    try {
      const devices = await navigator.mediaDevices.enumerateDevices();
      const videoInputs = devices.filter((d) => d.kind === 'videoinput');
      hasMultipleCameras = videoInputs.length >= 2;
      els.btnSwitchCamera.hidden = !hasMultipleCameras;
    } catch (_) {
      els.btnSwitchCamera.hidden = true;
    }
  }

  function checkTorchSupport(stream) {
    const [track] = stream.getVideoTracks();
    if (!track || typeof track.getCapabilities !== 'function') {
      els.btnToggleTorch.hidden = true;
      return;
    }
    try {
      const caps = track.getCapabilities();
      els.btnToggleTorch.hidden = !caps.torch;
    } catch (_) {
      els.btnToggleTorch.hidden = true;
    }
  }

  async function startCamera() {
    wipeResultMemory();
    stopCamera();
    hideCameraError();
    showScreen('scanner');

    if (!window.isSecureContext && location.hostname !== 'localhost' && location.hostname !== '127.0.0.1') {
      showCameraError(
        'HTTPS接続が必要です',
        'カメラ機能は HTTPS（GitHub Pages など）または localhost でのみ動作します。'
      );
      return;
    }

    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
      showCameraError(
        'カメラに対応していないブラウザです',
        '別のモダンブラウザで開いてください。'
      );
      return;
    }

    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        audio: false,
        video: {
          facingMode: { ideal: currentFacing },
          width: { ideal: 1280 },
          height: { ideal: 720 },
        },
      });

      mediaStream = stream;
      els.video.srcObject = stream;
      await els.video.play();

      checkTorchSupport(stream);
      await detectCameraCount();

      scanning = true;
      lastScanAt = 0;
      rafId = requestAnimationFrame(scanLoop);
    } catch (err) {
      if (err && (err.name === 'NotAllowedError' || err.name === 'PermissionDeniedError')) {
        showCameraError(
          'カメラの許可がありません',
          'ブラウザの設定でこのサイトのカメラアクセスを許可してから、再試行してください。'
        );
      } else if (err && (err.name === 'NotFoundError' || err.name === 'DevicesNotFoundError')) {
        showCameraError(
          'カメラが見つかりません',
          '利用可能なカメラが見つかりません。'
        );
      } else {
        showCameraError(
          'カメラを起動できませんでした',
          '他のアプリがカメラを使用中でないか確認して、もう一度お試しください。'
        );
      }
    }
  }

  function handleDecodedResult(res) {
    // 読み取り成功と同時にカメラ停止＆バッファ破棄
    if (navigator.vibrate) {
      try {
        navigator.vibrate(45);
      } catch (_) {
        // ignore
      }
    }
    els.viewfinder.classList.add('is-locked');
    stopCamera();

    if (res.encrypted) {
      pendingEncryptedBytes = new Uint8Array(res.payloadBytes);
      els.resultLockHeader.hidden = false;
      els.plainArea.hidden = true;
      els.unlockForm.hidden = false;
      els.unlockInput.value = '';
      els.unlockError.hidden = true;
      showScreen('result');
      els.unlockInput.focus();
      return;
    }

    pendingEncryptedBytes = null;
    els.resultLockHeader.hidden = true;
    els.decodedText.textContent = res.text;
    els.plainArea.hidden = false;
    els.unlockForm.hidden = true;
    showScreen('result');
  }

  function scanLoop(ts) {
    if (!scanning) return;
    rafId = requestAnimationFrame(scanLoop);

    // 約12fpsペースでデコード（省電力＆発熱防止）
    if (ts - lastScanAt < 80) return;
    if (els.video.readyState < 2 || els.video.videoWidth === 0) return;
    lastScanAt = ts;

    const vw = els.video.videoWidth;
    const vh = els.video.videoHeight;
    const maxDim = 760;
    const scale = Math.min(1, maxDim / Math.max(vw, vh));
    const tw = Math.max(1, Math.round(vw * scale));
    const th = Math.max(1, Math.round(vh * scale));

    if (els.canvas.width !== tw || els.canvas.height !== th) {
      els.canvas.width = tw;
      els.canvas.height = th;
    }

    ctx.drawImage(els.video, 0, 0, tw, th);
    let imgData;
    try {
      imgData = ctx.getImageData(0, 0, tw, th);
    } catch (_) {
      return;
    }

    const res = window.SealCode.decodeImageData(imgData, { maxDim });
    // フレームピクセル参照をすぐ解放
    imgData = null;

    if (res && res.ok) {
      handleDecodedResult(res);
    }
  }

  // ---------------------------------------------------------------------------
  // イベントリスナー
  // ---------------------------------------------------------------------------
  els.btnStartCamera.addEventListener('click', startCamera);

  els.btnOpenSearch.addEventListener('click', openSearch);

  els.btnSearchHome.addEventListener('click', closeSearch);

  els.btnSearchBack.addEventListener('click', searchBack);

  els.searchFrame.addEventListener('load', () => {
    if (!lastSearchQuery || els.searchFrame.hidden) return;
    if (searchBackPending) {
      searchBackPending = false;
      searchFrameDepth = Math.max(1, searchFrameDepth - 1);
    } else if (searchResultsPending) {
      searchResultsPending = false;
      searchFrameDepth = 1;
    } else {
      searchFrameDepth += 1;
    }
  });

  els.searchForm.addEventListener('submit', (e) => {
    e.preventDefault();
    const query = els.searchInput.value.trim();
    if (!query) {
      els.searchInput.focus();
      return;
    }
    runSearch(query);
  });

  els.btnCloseScanner.addEventListener('click', () => {
    stopCamera();
    wipeResultMemory();
    showScreen('home');
  });

  els.btnRetryCamera.addEventListener('click', startCamera);

  els.btnErrorHome.addEventListener('click', () => {
    stopCamera();
    wipeResultMemory();
    showScreen('home');
  });

  els.btnSwitchCamera.addEventListener('click', () => {
    currentFacing = currentFacing === 'environment' ? 'user' : 'environment';
    startCamera();
  });

  els.btnToggleTorch.addEventListener('click', async () => {
    if (!mediaStream) return;
    const [track] = mediaStream.getVideoTracks();
    if (!track) return;
    torchOn = !torchOn;
    try {
      await track.applyConstraints({ advanced: [{ torch: torchOn }] });
      els.btnToggleTorch.classList.toggle('is-active', torchOn);
    } catch (_) {
      torchOn = false;
      els.btnToggleTorch.classList.remove('is-active');
    }
  });

  // パスフレーズ復号
  els.unlockForm.addEventListener('submit', async (e) => {
    e.preventDefault();
    if (!pendingEncryptedBytes) return;
    const pass = els.unlockInput.value;
    if (!pass) {
      els.unlockError.textContent = '合言葉を入力してください。';
      els.unlockError.hidden = false;
      return;
    }

    els.btnUnlockSubmit.disabled = true;
    els.btnUnlockSubmit.textContent = '復号中…';
    els.unlockError.hidden = true;

    try {
      const plainBytes = await window.SealCode.decryptBytesWithPassphrase(pendingEncryptedBytes, pass);
      const text = new TextDecoder('utf-8', { fatal: true }).decode(plainBytes);
      plainBytes.fill(0);
      pendingEncryptedBytes.fill(0);
      pendingEncryptedBytes = null;
      els.unlockInput.value = '';

      els.resultLockHeader.hidden = true;
      els.decodedText.textContent = text;
      els.plainArea.hidden = false;
      els.unlockForm.hidden = true;
    } catch (_) {
      els.unlockError.textContent = '合言葉が正しくありません。もう一度ご確認ください。';
      els.unlockError.hidden = false;
    } finally {
      els.btnUnlockSubmit.disabled = false;
      els.btnUnlockSubmit.textContent = '復号して表示する';
    }
  });

  els.btnResultHome.addEventListener('click', () => {
    wipeResultMemory();
    showScreen('home');
  });

  // ページ離脱時にメモリ・カメラを即時破棄
  window.addEventListener('pagehide', () => {
    stopCamera();
    wipeResultMemory();
    els.searchFrame.src = 'about:blank';
  });
})();
