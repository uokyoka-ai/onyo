/**
 * SealCode Generator UI Controller
 * 入力テキスト・パスフレーズ・生成画像はメモリ上のみで処理し、保存・送信しません。
 */
(function () {
  'use strict';

  const inputText = document.getElementById('input-text');
  const inputPass = document.getElementById('input-passphrase');
  const byteCounter = document.getElementById('byte-counter');
  const genError = document.getElementById('gen-error');
  const btnGenerate = document.getElementById('btn-generate');
  const previewCanvas = document.getElementById('preview-canvas');
  const previewEmpty = document.getElementById('preview-empty');
  const specLine = document.getElementById('spec-line');
  const btnDownload = document.getElementById('btn-download');
  const btnPrint = document.getElementById('btn-print');

  const encoder = new TextEncoder();
  const MAX_PAYLOAD_BYTES = window.SealCode.getVersionInfo(
    window.SealCode.VERSIONS[window.SealCode.VERSIONS.length - 1].size
  ).maxPayload;
  const ENC_OVERHEAD = 16 + 12 + 16; // salt + iv + GCM tag

  let hasCode = false;
  let debounceTimer = null;
  let genSeq = 0;

  function updateCounter() {
    const rawLen = encoder.encode(inputText.value).length;
    const isEncrypted = inputPass.value.length > 0;
    const total = rawLen + (rawLen > 0 && isEncrypted ? ENC_OVERHEAD : 0);
    byteCounter.textContent = `${total} / ${MAX_PAYLOAD_BYTES} bytes`;
    byteCounter.classList.toggle('is-over', total > MAX_PAYLOAD_BYTES);
    return total;
  }

  function showError(msg) {
    genError.textContent = msg;
    genError.hidden = false;
  }

  function clearError() {
    genError.textContent = '';
    genError.hidden = true;
  }

  function clearPreview() {
    hasCode = false;
    previewCanvas.hidden = true;
    previewEmpty.hidden = false;
    btnDownload.disabled = true;
    btnPrint.disabled = true;
    const ctx = previewCanvas.getContext('2d');
    if (previewCanvas.width > 0) {
      ctx.clearRect(0, 0, previewCanvas.width, previewCanvas.height);
    }
    specLine.textContent = '通常QR・他サイト非対応（onyo専用 1:2:1:2:1 構造）';
  }

  if (window.SealCode && !window.SealCode.isAuthorizedOrigin()) {
    showError(
      `正規ドメイン（${window.SealCode.CANONICAL_SITE_SCOPE}/）以外で開かれているため、生成されるコードは正規サイトでは読み取れません。`
    );
  }

  async function generateCode() {
    const text = inputText.value;
    const pass = inputPass.value;
    const mySeq = ++genSeq;
    updateCounter();
    clearError();

    if (!text) {
      clearPreview();
      return;
    }

    try {
      let encoded;
      if (pass.length > 0) {
        btnGenerate.disabled = true;
        btnGenerate.textContent = '暗号化・生成中…';
        encoded = await window.SealCode.encodeAsync(text, { passphrase: pass });
      } else {
        encoded = window.SealCode.encode(text);
      }

      if (mySeq !== genSeq) return;

      window.SealCode.renderToCanvas(encoded, previewCanvas, {
        moduleSize: 12,
        quietZone: 4,
        darkColor: '#111418',
        lightColor: '#FFFFFF',
      });

      previewCanvas.hidden = false;
      previewEmpty.hidden = true;
      btnDownload.disabled = false;
      btnPrint.disabled = false;
      hasCode = true;

      const lockText = encoded.encrypted ? '・AES-256-GCM保護' : '';
      specLine.textContent = `${encoded.size}×${encoded.size} modules / ${encoded.payloadLength}B${lockText}`;
    } catch (err) {
      if (mySeq !== genSeq) return;
      clearPreview();
      showError(err && err.message ? err.message : 'コードを生成できませんでした');
    } finally {
      if (mySeq === genSeq) {
        btnGenerate.disabled = false;
        btnGenerate.textContent = '専用コードを生成する';
      }
    }
  }

  function schedulePreview() {
    updateCounter();
    if (debounceTimer) clearTimeout(debounceTimer);
    // パスフレーズ未入力時はリアルタイムプレビュー、暗号化時は明示操作を優先
    if (inputPass.value.length === 0) {
      debounceTimer = setTimeout(generateCode, 180);
    }
  }

  inputText.addEventListener('input', schedulePreview);
  inputPass.addEventListener('input', () => {
    updateCounter();
    clearError();
  });

  btnGenerate.addEventListener('click', generateCode);

  btnDownload.addEventListener('click', () => {
    if (!hasCode) return;
    const url = previewCanvas.toDataURL('image/png');
    const a = document.createElement('a');
    a.href = url;
    a.download = 'sealcode.png';
    document.body.appendChild(a);
    a.click();
    a.remove();
  });

  btnPrint.addEventListener('click', () => {
    if (!hasCode) return;
    window.print();
  });

  // ページ離脱時にメモリと表示を消去
  window.addEventListener('pagehide', () => {
    inputText.value = '';
    inputPass.value = '';
    clearPreview();
  });

  updateCounter();
})();
