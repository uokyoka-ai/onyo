/**
 * SealCode v1 — 専用2Dマトリックスコード コーデック
 *
 * 通常のカメラ / 標準QRリーダー（iOSカメラ・Google Lens・ZXing・jsQR等）では
 * 認識されず、このWebサイト専用の設定（独自4隅マーカー + ビットシャッフル +
 * キーストリームXOR + Reed-Solomon誤り訂正）でのみ復号できます。
 *
 * データは一切保存・送信されず、メモリ上のみで処理されます。
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
  } else {
    root.SealCode = factory();
  }
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  // ---------------------------------------------------------------------------
  // onyo 専用キー & オリジン束縛（他サイト・別クローンでは復号不可）
  // ---------------------------------------------------------------------------
  const DEFAULT_APP_KEY = 'onyo-4f36c1a1cc3a9b714a260ec69ae8cf4665a2ed6d3f9c02d4b0cf67d3eb4ea0cf';
  const CANONICAL_SITE_SCOPE = 'https://uokyoka-ai.github.io/onyo';

  function getRuntimeOriginScope() {
    if (typeof window === 'undefined' || !window.location) {
      return CANONICAL_SITE_SCOPE;
    }
    const { origin, hostname, pathname } = window.location;
    if (hostname === 'localhost' || hostname === '127.0.0.1') {
      return CANONICAL_SITE_SCOPE;
    }
    if (
      origin === 'https://uokyoka-ai.github.io' &&
      (pathname === '/onyo' || pathname.startsWith('/onyo/'))
    ) {
      return CANONICAL_SITE_SCOPE;
    }
    const firstSeg = (pathname || '/').split('/').filter(Boolean)[0] || '';
    return firstSeg ? `${origin}/${firstSeg}` : origin;
  }

  function isAuthorizedOrigin() {
    return getRuntimeOriginScope() === CANONICAL_SITE_SCOPE;
  }

  function resolveEffectiveKey(options = {}) {
    const appKey = options.appKey || DEFAULT_APP_KEY;
    const scope = options.originScope || getRuntimeOriginScope();
    return `${appKey}::${scope}`;
  }

  // フォーマット定数
  const FLAG_ENCRYPTED = 0x01;
  const HEADER_SIZE = 5; // magic(2) + flags(1) + length(2)
  const CRC_SIZE = 2;

  // 独自4隅ファインダーパターン（7x7）: 比率 1:2:1:2:1
  // 標準QRの 1:1:3:1:1 とは中心ドットと白い溝の比率が逆転しており、
  // 通常・反転いずれのQRデコーダからも検出されません。
  const MARKER_SIZE = 7;
  const MARKER_PATTERN = [
    [1, 1, 1, 1, 1, 1, 1],
    [1, 0, 0, 0, 0, 0, 1],
    [1, 0, 0, 0, 0, 0, 1],
    [1, 0, 0, 1, 0, 0, 1],
    [1, 0, 0, 0, 0, 0, 1],
    [1, 0, 0, 0, 0, 0, 1],
    [1, 1, 1, 1, 1, 1, 1],
  ];

  // サポートするシンボルサイズ定義（modules x modules）
  // dataBytes: RSパリティを含む総バイト数
  // blocks: インターリーブするRSブロック数
  // ecPerBlock: 1ブロックあたりの誤り訂正パリティバイト数（最大 floor(ec/2) バイト訂正可能）
  const VERSIONS = [
    { size: 25, blocks: 1, ecPerBlock: 12 }, // 46 total, 34 msg -> 27 payload bytes
    { size: 29, blocks: 1, ecPerBlock: 18 }, // 73 total, 55 msg -> 48 payload bytes
    { size: 33, blocks: 1, ecPerBlock: 24 }, // 104 total, 80 msg -> 73 payload bytes
    { size: 37, blocks: 1, ecPerBlock: 32 }, // 139 total, 107 msg -> 100 payload bytes
    { size: 41, blocks: 1, ecPerBlock: 40 }, // 178 total, 138 msg -> 131 payload bytes
    { size: 45, blocks: 1, ecPerBlock: 48 }, // 221 total, 173 msg -> 166 payload bytes
    { size: 49, blocks: 2, ecPerBlock: 28 }, // 268 total, 212 msg -> 205 payload bytes
    { size: 53, blocks: 2, ecPerBlock: 32 }, // 319 total, 255 msg -> 248 payload bytes
    { size: 57, blocks: 2, ecPerBlock: 38 }, // 374 total, 298 msg -> 291 payload bytes
    { size: 61, blocks: 3, ecPerBlock: 30 }, // 433 total, 343 msg -> 336 payload bytes
  ];

  // ---------------------------------------------------------------------------
  // 座標レイアウト計算
  // ---------------------------------------------------------------------------
  function isReservedModule(r, c, size) {
    // 4隅の 8x8 領域（7x7マーカー + 1モジュール分離帯）
    if (r < 8 && c < 8) return true;
    if (r < 8 && c >= size - 8) return true;
    if (r >= size - 8 && c < 8) return true;
    if (r >= size - 8 && c >= size - 8) return true;
    return false;
  }

  function getDataCoords(size) {
    const coords = [];
    for (let r = 0; r < size; r++) {
      for (let c = 0; c < size; c++) {
        if (!isReservedModule(r, c, size)) {
          coords.push([r, c]);
        }
      }
    }
    return coords;
  }

  function getVersionInfo(size) {
    const v = VERSIONS.find((x) => x.size === size);
    if (!v) return null;
    const totalBits = size * size - 256;
    const totalBytes = Math.floor(totalBits / 8);
    const totalEc = v.blocks * v.ecPerBlock;
    const dataCapacity = totalBytes - totalEc;
    const maxPayload = dataCapacity - HEADER_SIZE - CRC_SIZE;
    return {
      size: v.size,
      blocks: v.blocks,
      ecPerBlock: v.ecPerBlock,
      totalBits,
      totalBytes,
      totalEc,
      dataCapacity,
      maxPayload,
    };
  }

  // ---------------------------------------------------------------------------
  // ハッシュ・PRNG・シャッフル（スクランブル用）
  // ---------------------------------------------------------------------------
  function hashSeed(str) {
    let h1 = 0x811c9dc5;
    let h2 = 0x9e3779b9;
    for (let i = 0; i < str.length; i++) {
      const ch = str.charCodeAt(i);
      h1 ^= ch;
      h1 = Math.imul(h1, 0x01000193);
      h2 ^= ch + i;
      h2 = Math.imul(h2, 0x85ebca6b);
    }
    return (h1 ^ (h2 >>> 13) ^ (h2 << 7)) >>> 0;
  }

  function createRng(seed) {
    let a = seed >>> 0;
    return function next() {
      a |= 0;
      a = (a + 0x6d2b79f5) | 0;
      let t = Math.imul(a ^ (a >>> 15), 1 | a);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0);
    };
  }

  const permCache = new Map();
  function getBitPermutation(numBits, key, size) {
    const cacheKey = `${key}|${size}|${numBits}`;
    if (permCache.has(cacheKey)) return permCache.get(cacheKey);
    const rng = createRng(hashSeed(`perm::${key}::${size}`));
    const perm = new Int32Array(numBits);
    for (let i = 0; i < numBits; i++) perm[i] = i;
    for (let i = numBits - 1; i > 0; i--) {
      const j = rng() % (i + 1);
      const tmp = perm[i];
      perm[i] = perm[j];
      perm[j] = tmp;
    }
    if (permCache.size > 32) permCache.clear();
    permCache.set(cacheKey, perm);
    return perm;
  }

  function getKeystream(length, key, size) {
    const rng = createRng(hashSeed(`xor::${key}::${size}`));
    const stream = new Uint8Array(length);
    for (let i = 0; i < length; i++) {
      stream[i] = rng() & 0xff;
    }
    return stream;
  }

  function getSiteMagic(key) {
    const rng = createRng(hashSeed(`magic::${key}`));
    const v = rng();
    return [v & 0xff, (v >>> 8) & 0xff];
  }

  function getSpatialMaskParams(key) {
    const rng = createRng(hashSeed(`mask::${key}`));
    return {
      a: (rng() % 7) + 1,
      b: (rng() % 7) + 1,
      c: rng() & 1,
      d: (rng() % 3) + 1,
    };
  }

  function evalSpatialMask(r, c, m) {
    return ((r * m.a + c * m.b + r * c * m.d + m.c) & 1);
  }

  // ---------------------------------------------------------------------------
  // CRC-16/CCITT-FALSE
  // ---------------------------------------------------------------------------
  function crc16(bytes, start, end) {
    let crc = 0xffff;
    for (let i = start; i < end; i++) {
      crc ^= bytes[i] << 8;
      for (let b = 0; b < 8; b++) {
        crc = (crc & 0x8000) ? ((crc << 1) ^ 0x1021) & 0xffff : (crc << 1) & 0xffff;
      }
    }
    return crc & 0xffff;
  }

  // ---------------------------------------------------------------------------
  // GF(2^8) 演算 & Reed-Solomon 符号化・復号（原始多項式 0x11d）
  // ---------------------------------------------------------------------------
  const GF_EXP = new Uint8Array(512);
  const GF_LOG = new Uint8Array(256);
  (function initGF() {
    let x = 1;
    for (let i = 0; i < 255; i++) {
      GF_EXP[i] = x;
      GF_LOG[x] = i;
      x <<= 1;
      if (x & 0x100) x ^= 0x11d;
    }
    for (let i = 255; i < 512; i++) {
      GF_EXP[i] = GF_EXP[i - 255];
    }
  })();

  function gfMul(a, b) {
    if (a === 0 || b === 0) return 0;
    return GF_EXP[GF_LOG[a] + GF_LOG[b]];
  }

  function gfDiv(a, b) {
    if (b === 0) throw new Error('GF divide by zero');
    if (a === 0) return 0;
    return GF_EXP[(GF_LOG[a] + 255 - GF_LOG[b]) % 255];
  }

  function gfPow(a, n) {
    if (a === 0) return 0;
    return GF_EXP[(GF_LOG[a] * n) % 255];
  }

  function gfInv(a) {
    if (a === 0) throw new Error('GF inverse of zero');
    return GF_EXP[255 - GF_LOG[a]];
  }

  function polyMul(p, q) {
    const r = new Uint8Array(p.length + q.length - 1);
    for (let j = 0; j < q.length; j++) {
      for (let i = 0; i < p.length; i++) {
        r[i + j] ^= gfMul(p[i], q[j]);
      }
    }
    return r;
  }

  function polyEval(p, x) {
    let y = p[0];
    for (let i = 1; i < p.length; i++) {
      y = gfMul(y, x) ^ p[i];
    }
    return y;
  }

  function rsGeneratorPoly(ecLen) {
    let g = new Uint8Array([1]);
    for (let i = 0; i < ecLen; i++) {
      g = polyMul(g, new Uint8Array([1, GF_EXP[i]]));
    }
    return g;
  }

  function rsEncode(data, ecLen) {
    const gen = rsGeneratorPoly(ecLen);
    const msg = new Uint8Array(data.length + ecLen);
    msg.set(data, 0);
    for (let i = 0; i < data.length; i++) {
      const coef = msg[i];
      if (coef !== 0) {
        for (let j = 1; j < gen.length; j++) {
          msg[i + j] ^= gfMul(gen[j], coef);
        }
      }
    }
    return msg.slice(data.length);
  }

  function rsDecode(codeword, ecLen) {
    const n = codeword.length;
    if (n > 255) return null;

    // シンドローム計算
    const syndromes = new Uint8Array(ecLen);
    let hasError = false;
    for (let i = 0; i < ecLen; i++) {
      const s = polyEval(codeword, GF_EXP[i]);
      syndromes[i] = s;
      if (s !== 0) hasError = true;
    }

    if (!hasError) {
      return { data: codeword.slice(0, n - ecLen), errors: 0 };
    }

    // Berlekamp-Massey アルゴリズムで誤り位置多項式を求める
    let C = [1];
    let B = [1];
    let L = 0;
    let m = 1;
    let b = 1;

    for (let i = 0; i < ecLen; i++) {
      let d = syndromes[i];
      for (let j = 1; j <= L; j++) {
        d ^= gfMul(C[j], syndromes[i - j]);
      }
      if (d === 0) {
        m++;
      } else {
        const T = C.slice();
        const coef = gfDiv(d, b);
        while (C.length < B.length + m) C.push(0);
        for (let j = 0; j < B.length; j++) {
          C[j + m] ^= gfMul(coef, B[j]);
        }
        if (2 * L <= i) {
          L = i + 1 - L;
          B = T;
          b = d;
          m = 1;
        } else {
          m++;
        }
      }
    }

    if (L > Math.floor(ecLen / 2)) return null;

    // Chien 探索で誤り位置を特定
    // C(x) = 1 + c1*x + c2*x^2 + ... (ascending order)
    const errPositions = [];
    for (let i = 0; i < n; i++) {
      // x = alpha^(-i)
      const xInv = GF_EXP[(255 - i) % 255];
      let val = C[0];
      let xPow = 1;
      for (let j = 1; j < C.length; j++) {
        xPow = gfMul(xPow, xInv);
        val ^= gfMul(C[j], xPow);
      }
      if (val === 0) {
        errPositions.push(n - 1 - i);
      }
    }

    if (errPositions.length !== L) return null;

    // 誤り評価多項式 Omega(x) = S(x) * C(x) mod x^ecLen (ascending order)
    const omega = new Uint8Array(ecLen);
    for (let i = 0; i < ecLen; i++) {
      let sum = 0;
      for (let j = 0; j <= i && j < C.length; j++) {
        sum ^= gfMul(syndromes[i - j], C[j]);
      }
      omega[i] = sum;
    }

    // Forney アルゴリズムで誤り値を計算して修正
    const corrected = new Uint8Array(codeword);
    for (let k = 0; k < errPositions.length; k++) {
      const pos = errPositions[k];
      const deg = n - 1 - pos; // X_k = alpha^deg
      const Xk = GF_EXP[deg % 255];
      const XkInv = gfInv(Xk);

      // Omega(X_k^-1)
      let num = 0;
      let p = 1;
      for (let j = 0; j < ecLen; j++) {
        num ^= gfMul(omega[j], p);
        p = gfMul(p, XkInv);
      }

      // C'(X_k^-1) — GF(2^m) では偶数乗の微分は0、奇数乗項のみ残る
      let den = 0;
      p = 1;
      for (let j = 1; j < C.length; j += 2) {
        den ^= gfMul(C[j], p);
        p = gfMul(p, gfMul(XkInv, XkInv));
      }

      if (den === 0) return null;
      // fcr = 0 のため Forney の式は e_k = X_k * Omega(X_k^-1) / C'(X_k^-1)
      const errVal = gfMul(Xk, gfDiv(num, den));
      corrected[pos] ^= errVal;
    }

    // 訂正後のシンドローム再検証
    for (let i = 0; i < ecLen; i++) {
      if (polyEval(corrected, GF_EXP[i]) !== 0) return null;
    }

    return { data: corrected.slice(0, n - ecLen), errors: errPositions.length };
  }

  // ---------------------------------------------------------------------------
  // ブロック分割 / インターリーブ
  // ---------------------------------------------------------------------------
  function interleaveBlocks(dataBytes, versionInfo) {
    const { blocks, ecPerBlock, dataCapacity, totalBytes } = versionInfo;
    const baseLen = Math.floor(dataCapacity / blocks);
    const extra = dataCapacity % blocks;

    const dataChunks = [];
    const ecChunks = [];
    let offset = 0;
    for (let b = 0; b < blocks; b++) {
      const len = baseLen + (b < extra ? 1 : 0);
      const chunk = dataBytes.slice(offset, offset + len);
      offset += len;
      dataChunks.push(chunk);
      ecChunks.push(rsEncode(chunk, ecPerBlock));
    }

    const out = new Uint8Array(totalBytes);
    let idx = 0;
    const maxDataLen = baseLen + (extra > 0 ? 1 : 0);
    for (let i = 0; i < maxDataLen; i++) {
      for (let b = 0; b < blocks; b++) {
        if (i < dataChunks[b].length) out[idx++] = dataChunks[b][i];
      }
    }
    for (let i = 0; i < ecPerBlock; i++) {
      for (let b = 0; b < blocks; b++) {
        out[idx++] = ecChunks[b][i];
      }
    }
    return out;
  }

  function deinterleaveAndDecode(rawBytes, versionInfo) {
    const { blocks, ecPerBlock, dataCapacity } = versionInfo;
    const baseLen = Math.floor(dataCapacity / blocks);
    const extra = dataCapacity % blocks;

    const dataLens = [];
    const dataChunks = [];
    const ecChunks = [];
    for (let b = 0; b < blocks; b++) {
      const len = baseLen + (b < extra ? 1 : 0);
      dataLens.push(len);
      dataChunks.push(new Uint8Array(len));
      ecChunks.push(new Uint8Array(ecPerBlock));
    }

    let idx = 0;
    const maxDataLen = baseLen + (extra > 0 ? 1 : 0);
    for (let i = 0; i < maxDataLen; i++) {
      for (let b = 0; b < blocks; b++) {
        if (i < dataLens[b]) dataChunks[b][i] = rawBytes[idx++];
      }
    }
    for (let i = 0; i < ecPerBlock; i++) {
      for (let b = 0; b < blocks; b++) {
        ecChunks[b][i] = rawBytes[idx++];
      }
    }

    const outData = new Uint8Array(dataCapacity);
    let outOffset = 0;
    let totalErrors = 0;
    for (let b = 0; b < blocks; b++) {
      const cw = new Uint8Array(dataLens[b] + ecPerBlock);
      cw.set(dataChunks[b], 0);
      cw.set(ecChunks[b], dataLens[b]);
      const res = rsDecode(cw, ecPerBlock);
      if (!res) return null;
      outData.set(res.data, outOffset);
      outOffset += res.data.length;
      totalErrors += res.errors;
    }

    return { data: outData, errors: totalErrors };
  }

  // ---------------------------------------------------------------------------
  // 任意パスフレーズ暗号化（AES-256-GCM / Web Crypto API）
  // ---------------------------------------------------------------------------
  async function encryptBytesWithPassphrase(plainBytes, passphrase) {
    const subtle = globalThis.crypto.subtle;
    const enc = new TextEncoder();
    const salt = globalThis.crypto.getRandomValues(new Uint8Array(16));
    const iv = globalThis.crypto.getRandomValues(new Uint8Array(12));
    const keyMaterial = await subtle.importKey(
      'raw',
      enc.encode(passphrase),
      'PBKDF2',
      false,
      ['deriveKey']
    );
    const key = await subtle.deriveKey(
      { name: 'PBKDF2', salt, iterations: 100000, hash: 'SHA-256' },
      keyMaterial,
      { name: 'AES-GCM', length: 256 },
      false,
      ['encrypt']
    );
    const cipherBuf = await subtle.encrypt({ name: 'AES-GCM', iv }, key, plainBytes);
    const cipherBytes = new Uint8Array(cipherBuf);
    const out = new Uint8Array(salt.length + iv.length + cipherBytes.length);
    out.set(salt, 0);
    out.set(iv, salt.length);
    out.set(cipherBytes, salt.length + iv.length);
    return out;
  }

  async function decryptBytesWithPassphrase(packedBytes, passphrase) {
    if (packedBytes.length < 16 + 12 + 16) {
      throw new Error('暗号化データの形式が不正です');
    }
    const subtle = globalThis.crypto.subtle;
    const enc = new TextEncoder();
    const salt = packedBytes.slice(0, 16);
    const iv = packedBytes.slice(16, 28);
    const cipher = packedBytes.slice(28);
    const keyMaterial = await subtle.importKey(
      'raw',
      enc.encode(passphrase),
      'PBKDF2',
      false,
      ['deriveKey']
    );
    const key = await subtle.deriveKey(
      { name: 'PBKDF2', salt, iterations: 100000, hash: 'SHA-256' },
      keyMaterial,
      { name: 'AES-GCM', length: 256 },
      false,
      ['decrypt']
    );
    const plainBuf = await subtle.decrypt({ name: 'AES-GCM', iv }, key, cipher);
    return new Uint8Array(plainBuf);
  }

  // ---------------------------------------------------------------------------
  // エンコード
  // ---------------------------------------------------------------------------
  function encodeBytes(payloadBytes, options = {}) {
    const appKey = resolveEffectiveKey(options);
    const [magic0, magic1] = getSiteMagic(appKey);
    const maskParams = getSpatialMaskParams(appKey);
    const encrypted = Boolean(options.encrypted);

    const versionInfo = VERSIONS.map((v) => getVersionInfo(v.size)).find(
      (info) => info.maxPayload >= payloadBytes.length
    );
    if (!versionInfo) {
      const maxLen = getVersionInfo(VERSIONS[VERSIONS.length - 1].size).maxPayload;
      throw new Error(`データが大きすぎます（最大 ${maxLen} バイト / 現在 ${payloadBytes.length} バイト）`);
    }

    const { size, dataCapacity, totalBytes } = versionInfo;
    const frame = new Uint8Array(dataCapacity);
    frame[0] = magic0;
    frame[1] = magic1;
    frame[2] = encrypted ? FLAG_ENCRYPTED : 0x00;
    frame[3] = (payloadBytes.length >> 8) & 0xff;
    frame[4] = payloadBytes.length & 0xff;
    frame.set(payloadBytes, HEADER_SIZE);

    const crcEnd = HEADER_SIZE + payloadBytes.length;
    const checksum = crc16(frame, 0, crcEnd);
    frame[crcEnd] = (checksum >> 8) & 0xff;
    frame[crcEnd + 1] = checksum & 0xff;

    // 残り領域は決定論的擬似乱数で埋め、白黒バランスを均一化
    const padRng = createRng(hashSeed(`pad::${appKey}::${size}::${checksum}`));
    for (let i = crcEnd + CRC_SIZE; i < dataCapacity; i++) {
      frame[i] = padRng() & 0xff;
    }

    // Reed-Solomon符号化 & インターリーブ
    const codewords = interleaveBlocks(frame, versionInfo);

    // アプリ固有キーストリームで全バイトXORスクランブル
    const ks = getKeystream(totalBytes, appKey, size);
    const scrambled = new Uint8Array(totalBytes);
    for (let i = 0; i < totalBytes; i++) {
      scrambled[i] = codewords[i] ^ ks[i];
    }

    // マトリックス生成 & 4隅の独自ファインダー配置
    const matrix = Array.from({ length: size }, () => new Uint8Array(size));
    const corners = [
      [0, 0],
      [0, size - MARKER_SIZE],
      [size - MARKER_SIZE, 0],
      [size - MARKER_SIZE, size - MARKER_SIZE],
    ];
    for (const [r0, c0] of corners) {
      for (let dr = 0; dr < MARKER_SIZE; dr++) {
        for (let dc = 0; dc < MARKER_SIZE; dc++) {
          matrix[r0 + dr][c0 + dc] = MARKER_PATTERN[dr][dc];
        }
      }
    }

    // データビット列を準備（余りビットも決定論的に充填）
    const coords = getDataCoords(size);
    const numBits = coords.length;
    const rawBits = new Uint8Array(numBits);
    for (let i = 0; i < totalBytes; i++) {
      const byte = scrambled[i];
      for (let b = 0; b < 8; b++) {
        const bitIdx = i * 8 + b;
        if (bitIdx < numBits) rawBits[bitIdx] = (byte >> (7 - b)) & 1;
      }
    }
    const extraRng = createRng(hashSeed(`extra::${appKey}::${size}`));
    for (let i = totalBytes * 8; i < numBits; i++) {
      rawBits[i] = extraRng() & 1;
    }

    // ビット順シャッフル & サイト固有空間マスク（バースト傷・反射の分散 + 他サイト非互換化）
    const perm = getBitPermutation(numBits, appKey, size);
    for (let i = 0; i < numBits; i++) {
      const [r, c] = coords[perm[i]];
      matrix[r][c] = rawBits[i] ^ evalSpatialMask(r, c, maskParams);
    }

    return {
      size,
      matrix,
      encrypted,
      payloadLength: payloadBytes.length,
      maxPayload: versionInfo.maxPayload,
    };
  }

  function encode(text, options = {}) {
    if (typeof text !== 'string' || text.length === 0) {
      throw new Error('テキストを入力してください');
    }
    const bytes = new TextEncoder().encode(text);
    return encodeBytes(bytes, options);
  }

  async function encodeAsync(text, options = {}) {
    if (typeof text !== 'string' || text.length === 0) {
      throw new Error('テキストを入力してください');
    }
    const plainBytes = new TextEncoder().encode(text);
    if (options.passphrase && options.passphrase.length > 0) {
      const encryptedBytes = await encryptBytesWithPassphrase(plainBytes, options.passphrase);
      plainBytes.fill(0);
      return encodeBytes(encryptedBytes, { ...options, encrypted: true });
    }
    return encodeBytes(plainBytes, { ...options, encrypted: false });
  }

  // ---------------------------------------------------------------------------
  // 描画（Canvas用）
  // ---------------------------------------------------------------------------
  function renderToCanvas(encoded, canvas, opts = {}) {
    const { size, matrix } = encoded;
    const quietZone = opts.quietZone != null ? opts.quietZone : 4;
    const moduleSize = opts.moduleSize != null ? opts.moduleSize : 12;
    const darkColor = opts.darkColor || '#111418';
    const lightColor = opts.lightColor || '#FFFFFF';

    const totalModules = size + quietZone * 2;
    const px = totalModules * moduleSize;
    canvas.width = px;
    canvas.height = px;

    const ctx = canvas.getContext('2d');
    ctx.imageSmoothingEnabled = false;
    ctx.fillStyle = lightColor;
    ctx.fillRect(0, 0, px, px);

    ctx.fillStyle = darkColor;
    for (let r = 0; r < size; r++) {
      for (let c = 0; c < size; c++) {
        if (matrix[r][c] === 1) {
          ctx.fillRect(
            (c + quietZone) * moduleSize,
            (r + quietZone) * moduleSize,
            moduleSize,
            moduleSize
          );
        }
      }
    }
    return canvas;
  }

  // ---------------------------------------------------------------------------
  // マトリックス直接デコード（4回転対応）
  // ---------------------------------------------------------------------------
  function decodeMatrixSingle(matrix, size, options = {}) {
    const appKey = resolveEffectiveKey(options);
    const [magic0, magic1] = getSiteMagic(appKey);
    const maskParams = getSpatialMaskParams(appKey);
    const versionInfo = getVersionInfo(size);
    if (!versionInfo) return null;

    const coords = getDataCoords(size);
    const numBits = coords.length;
    const perm = getBitPermutation(numBits, appKey, size);
    const { totalBytes } = versionInfo;

    const scrambled = new Uint8Array(totalBytes);
    for (let i = 0; i < totalBytes * 8; i++) {
      const [r, c] = coords[perm[i]];
      const bit = (matrix[r][c] & 1) ^ evalSpatialMask(r, c, maskParams);
      scrambled[i >> 3] |= bit << (7 - (i & 7));
    }

    const ks = getKeystream(totalBytes, appKey, size);
    const codewords = new Uint8Array(totalBytes);
    for (let i = 0; i < totalBytes; i++) {
      codewords[i] = scrambled[i] ^ ks[i];
    }

    const rsResult = deinterleaveAndDecode(codewords, versionInfo);
    if (!rsResult) return null;

    const frame = rsResult.data;
    if (frame[0] !== magic0 || frame[1] !== magic1) return null;

    const flags = frame[2];
    if ((flags & ~FLAG_ENCRYPTED) !== 0) return null;

    const payloadLen = (frame[3] << 8) | frame[4];
    if (payloadLen <= 0 || HEADER_SIZE + payloadLen + CRC_SIZE > frame.length) return null;

    const crcStart = HEADER_SIZE + payloadLen;
    const expectedCrc = (frame[crcStart] << 8) | frame[crcStart + 1];
    const actualCrc = crc16(frame, 0, crcStart);
    if (expectedCrc !== actualCrc) return null;

    const payloadBytes = frame.slice(HEADER_SIZE, crcStart);
    const encrypted = (flags & FLAG_ENCRYPTED) !== 0;

    if (encrypted) {
      return {
        ok: true,
        encrypted: true,
        payloadBytes,
        text: null,
        size,
        correctedErrors: rsResult.errors,
      };
    }

    let text;
    try {
      text = new TextDecoder('utf-8', { fatal: true }).decode(payloadBytes);
    } catch (_) {
      return null;
    }

    return {
      ok: true,
      encrypted: false,
      payloadBytes: null,
      text,
      size,
      correctedErrors: rsResult.errors,
    };
  }

  function rotateMatrix90(matrix, size) {
    const out = Array.from({ length: size }, () => new Uint8Array(size));
    for (let r = 0; r < size; r++) {
      for (let c = 0; c < size; c++) {
        out[c][size - 1 - r] = matrix[r][c];
      }
    }
    return out;
  }

  function decodeMatrix(matrix, options = {}) {
    const size = matrix.length;
    let cur = matrix;
    for (let rot = 0; rot < 4; rot++) {
      const res = decodeMatrixSingle(cur, size, options);
      if (res) return { ...res, rotation: rot * 90 };
      if (rot < 3) cur = rotateMatrix90(cur, size);
    }
    return null;
  }

  // ---------------------------------------------------------------------------
  // 射影変換（4点ホモグラフィ行列）
  // ---------------------------------------------------------------------------
  function solveLinearSystem(A, b) {
    const n = b.length;
    const M = A.map((row, i) => row.concat([b[i]]));

    for (let col = 0; col < n; col++) {
      let maxRow = col;
      let maxVal = Math.abs(M[col][col]);
      for (let row = col + 1; row < n; row++) {
        const v = Math.abs(M[row][col]);
        if (v > maxVal) {
          maxVal = v;
          maxRow = row;
        }
      }
      if (maxVal < 1e-10) return null;
      if (maxRow !== col) {
        const tmp = M[col];
        M[col] = M[maxRow];
        M[maxRow] = tmp;
      }
      const pivot = M[col][col];
      for (let j = col; j <= n; j++) M[col][j] /= pivot;
      for (let row = 0; row < n; row++) {
        if (row === col) continue;
        const factor = M[row][col];
        for (let j = col; j <= n; j++) {
          M[row][j] -= factor * M[col][j];
        }
      }
    }
    return M.map((row) => row[n]);
  }

  // srcPts (grid coords) -> dstPts (image pixel coords)
  function computeHomography(srcPts, dstPts) {
    const A = [];
    const b = [];
    for (let i = 0; i < 4; i++) {
      const [x, y] = srcPts[i];
      const [u, v] = dstPts[i];
      A.push([x, y, 1, 0, 0, 0, -u * x, -u * y]);
      b.push(u);
      A.push([0, 0, 0, x, y, 1, -v * x, -v * y]);
      b.push(v);
    }
    const h = solveLinearSystem(A, b);
    if (!h) return null;
    return [h[0], h[1], h[2], h[3], h[4], h[5], h[6], h[7], 1];
  }

  function applyHomography(H, x, y) {
    const denom = H[6] * x + H[7] * y + H[8];
    return [
      (H[0] * x + H[1] * y + H[2]) / denom,
      (H[3] * x + H[4] * y + H[5]) / denom,
    ];
  }

  // ---------------------------------------------------------------------------
  // 画像から 1:2:1:2:1 の4隅マーカー検出 & デコード
  // ---------------------------------------------------------------------------
  function buildGrayscale(imageData, maxDim = 720) {
    const { data, width, height } = imageData;
    const scale = Math.min(1, maxDim / Math.max(width, height));
    const w = Math.max(1, Math.round(width * scale));
    const h = Math.max(1, Math.round(height * scale));
    const gray = new Uint8Array(w * h);

    if (scale === 1) {
      for (let i = 0, p = 0; i < w * h; i++, p += 4) {
        gray[i] = (data[p] * 77 + data[p + 1] * 150 + data[p + 2] * 29) >> 8;
      }
    } else {
      for (let y = 0; y < h; y++) {
        const sy = Math.min(height - 1, Math.floor(y / scale));
        const rowOff = y * w;
        const srcRowOff = sy * width;
        for (let x = 0; x < w; x++) {
          const sx = Math.min(width - 1, Math.floor(x / scale));
          const p = (srcRowOff + sx) * 4;
          gray[rowOff + x] = (data[p] * 77 + data[p + 1] * 150 + data[p + 2] * 29) >> 8;
        }
      }
    }
    return { gray, w, h, scale };
  }

  function buildIntegralImage(gray, w, h) {
    const stride = w + 1;
    const integral = new Uint32Array(stride * (h + 1));
    for (let y = 1; y <= h; y++) {
      let rowSum = 0;
      const gOff = (y - 1) * w;
      const iOff = y * stride;
      const prevOff = (y - 1) * stride;
      for (let x = 1; x <= w; x++) {
        rowSum += gray[gOff + x - 1];
        integral[iOff + x] = integral[prevOff + x] + rowSum;
      }
    }
    return integral;
  }

  function adaptiveBinarize(gray, integral, w, h, ratio = 0.86) {
    const stride = w + 1;
    const half = Math.max(8, Math.min(36, Math.round(Math.min(w, h) / 14)));
    const bin = new Uint8Array(w * h); // 1 = dark, 0 = light

    for (let y = 0; y < h; y++) {
      const y0 = Math.max(0, y - half);
      const y1 = Math.min(h, y + half + 1);
      const off0 = y0 * stride;
      const off1 = y1 * stride;
      const rowOff = y * w;
      for (let x = 0; x < w; x++) {
        const x0 = Math.max(0, x - half);
        const x1 = Math.min(w, x + half + 1);
        const area = (y1 - y0) * (x1 - x0);
        const sum = integral[off1 + x1] - integral[off0 + x1] - integral[off1 + x0] + integral[off0 + x0];
        const mean = sum / area;
        bin[rowOff + x] = gray[rowOff + x] < mean * ratio ? 1 : 0;
      }
    }
    return bin;
  }

  // 1:2:1:2:1 の比率チェック（標準QRの 1:1:3:1:1 を厳密に除外）
  function checkRatio12121(r0, r1, r2, r3, r4) {
    const total = r0 + r1 + r2 + r3 + r4;
    if (total < 7) return 0;
    const unit = total / 7;
    const dMin = unit * 0.42;
    const dMax = unit * 1.85;
    const wMin = unit * 1.1;
    const wMax = unit * 3.15;

    if (r0 < dMin || r0 > dMax) return 0;
    if (r2 < dMin || r2 > dMax) return 0;
    if (r4 < dMin || r4 > dMax) return 0;
    if (r1 < wMin || r1 > wMax) return 0;
    if (r3 < wMin || r3 > wMax) return 0;

    // 溝(r1,r3)が中心ドット(r2)より明確に広いことを確認
    if (r1 < r2 * 1.05 || r3 < r2 * 1.05) return 0;
    return unit;
  }

  function verifyVertical(bin, w, h, cx, cy, expectedUnit) {
    const x = Math.round(cx);
    const y0 = Math.round(cy);
    if (x < 0 || x >= w || y0 < 0 || y0 >= h || bin[y0 * w + x] !== 1) return null;

    let y = y0;
    while (y >= 0 && bin[y * w + x] === 1) y--;
    const r2Top = y + 1;
    let r2 = y0 - y;

    while (y >= 0 && bin[y * w + x] === 0) y--;
    const r1 = (r2Top - 1) - y;

    while (y >= 0 && bin[y * w + x] === 1) y--;
    const r0 = (r2Top - 1 - r1) - y;

    y = y0 + 1;
    while (y < h && bin[y * w + x] === 1) {
      r2++;
      y++;
    }
    const r2Bot = y - 1;

    let r3 = 0;
    while (y < h && bin[y * w + x] === 0) {
      r3++;
      y++;
    }
    let r4 = 0;
    while (y < h && bin[y * w + x] === 1) {
      r4++;
      y++;
    }

    const vUnit = checkRatio12121(r0, r1, r2, r3, r4);
    if (!vUnit) return null;
    if (vUnit < expectedUnit * 0.55 || vUnit > expectedUnit * 1.8) return null;

    const newCy = (r2Top + r2Bot) * 0.5;
    return { cy: newCy, vUnit };
  }

  function verifyDiagonals(bin, w, h, cx, cy, unitX, unitY) {
    // 白い溝（4方向）と外枠（4隅付近）を確認
    const whiteOffsets = [
      [-1.5, -1.5], [1.5, -1.5], [1.5, 1.5], [-1.5, 1.5],
      [0, -1.7], [1.7, 0], [0, 1.7], [-1.7, 0],
    ];
    let whiteOk = 0;
    for (const [ox, oy] of whiteOffsets) {
      const px = Math.round(cx + ox * unitX);
      const py = Math.round(cy + oy * unitY);
      if (px < 0 || px >= w || py < 0 || py >= h) return false;
      if (bin[py * w + px] === 0) whiteOk++;
    }
    if (whiteOk < 6) return false;

    const darkOffsets = [
      [-3.0, 0], [3.0, 0], [0, -3.0], [0, 3.0],
    ];
    let darkOk = 0;
    for (const [ox, oy] of darkOffsets) {
      const px = Math.round(cx + ox * unitX);
      const py = Math.round(cy + oy * unitY);
      if (px < 0 || px >= w || py < 0 || py >= h) return false;
      if (bin[py * w + px] === 1) darkOk++;
    }
    return darkOk >= 3;
  }

  function findMarkerCandidates(bin, w, h) {
    const clusters = [];
    const step = h > 420 ? 2 : 1;

    for (let y = 0; y < h; y += step) {
      const rowOff = y * w;
      // ランレングス状態をスライディング保持
      let state = 0; // 0:待機, 1:r0(黒), 2:r1(白), 3:r2(黒), 4:r3(白), 5:r4(黒)
      const runs = [0, 0, 0, 0, 0];
      let x = 0;

      while (x < w) {
        const val = bin[rowOff + x];
        if (val === 1) {
          if (state === 0 || state === 2 || state === 4) {
            state++;
            runs[state - 1] = 1;
          } else {
            runs[state - 1]++;
          }
        } else {
          if (state === 5) {
            const hUnit = checkRatio12121(runs[0], runs[1], runs[2], runs[3], runs[4]);
            if (hUnit > 0) {
              const cx = x - runs[4] - runs[3] - runs[2] * 0.5;
              const v = verifyVertical(bin, w, h, cx, y, hUnit);
              if (v && verifyDiagonals(bin, w, h, cx, v.cy, hUnit, v.vUnit)) {
                const avgUnit = (hUnit + v.vUnit) * 0.5;
                // 既存クラスタへ統合
                let merged = false;
                for (let i = 0; i < clusters.length; i++) {
                  const cl = clusters[i];
                  const dx = cl.x - cx;
                  const dy = cl.y - v.cy;
                  const thr = Math.max(5, Math.min(cl.unit, avgUnit) * 1.4);
                  if (dx * dx + dy * dy <= thr * thr) {
                    const c = cl.count;
                    cl.x = (cl.x * c + cx) / (c + 1);
                    cl.y = (cl.y * c + v.cy) / (c + 1);
                    cl.unit = (cl.unit * c + avgUnit) / (c + 1);
                    cl.count++;
                    merged = true;
                    break;
                  }
                }
                if (!merged) {
                  clusters.push({ x: cx, y: v.cy, unit: avgUnit, count: 1 });
                }
              }
            }
            // シフトして次の候補へつなげる
            runs[0] = runs[2];
            runs[1] = runs[3];
            runs[2] = runs[4];
            runs[3] = 1;
            runs[4] = 0;
            state = 4;
          } else if (state === 1 || state === 3) {
            state++;
            runs[state - 1] = 1;
          } else if (state === 2 || state === 4) {
            runs[state - 1]++;
          }
        }
        x++;
      }

      // 行末で r4 が閉じている場合
      if (state === 5) {
        const hUnit = checkRatio12121(runs[0], runs[1], runs[2], runs[3], runs[4]);
        if (hUnit > 0) {
          const cx = w - runs[4] - runs[3] - runs[2] * 0.5;
          const v = verifyVertical(bin, w, h, cx, y, hUnit);
          if (v && verifyDiagonals(bin, w, h, cx, v.cy, hUnit, v.vUnit)) {
            const avgUnit = (hUnit + v.vUnit) * 0.5;
            let merged = false;
            for (let i = 0; i < clusters.length; i++) {
              const cl = clusters[i];
              const dx = cl.x - cx;
              const dy = cl.y - v.cy;
              const thr = Math.max(5, Math.min(cl.unit, avgUnit) * 1.4);
              if (dx * dx + dy * dy <= thr * thr) {
                const c = cl.count;
                cl.x = (cl.x * c + cx) / (c + 1);
                cl.y = (cl.y * c + v.cy) / (c + 1);
                cl.unit = (cl.unit * c + avgUnit) / (c + 1);
                cl.count++;
                merged = true;
                break;
              }
            }
            if (!merged) {
              clusters.push({ x: cx, y: v.cy, unit: avgUnit, count: 1 });
            }
          }
        }
      }
    }

    clusters.sort((a, b) => b.count - a.count);
    return clusters.slice(0, 12);
  }

  // 中心ドットのグレースケール重心でサブピクセル補正
  function refineMarkerCenter(gray, w, h, marker) {
    const rad = Math.max(2, Math.round(marker.unit * 1.1));
    const cx = Math.round(marker.x);
    const cy = Math.round(marker.y);
    const x0 = Math.max(0, cx - rad);
    const x1 = Math.min(w - 1, cx + rad);
    const y0 = Math.max(0, cy - rad);
    const y1 = Math.min(h - 1, cy + rad);

    let minV = 255;
    let maxV = 0;
    for (let y = y0; y <= y1; y++) {
      const off = y * w;
      for (let x = x0; x <= x1; x++) {
        const v = gray[off + x];
        if (v < minV) minV = v;
        if (v > maxV) maxV = v;
      }
    }
    if (maxV - minV < 25) return marker;
    const thr = minV + (maxV - minV) * 0.45;
    let sx = 0, sy = 0, sw = 0;
    for (let y = y0; y <= y1; y++) {
      const off = y * w;
      for (let x = x0; x <= x1; x++) {
        const v = gray[off + x];
        if (v < thr) {
          const wt = maxV - v;
          sx += x * wt;
          sy += y * wt;
          sw += wt;
        }
      }
    }
    if (sw > 0) {
      return { x: sx / sw, y: sy / sw, unit: marker.unit, count: marker.count };
    }
    return marker;
  }

  function orderQuadClockwise(pts) {
    const cx = (pts[0].x + pts[1].x + pts[2].x + pts[3].x) * 0.25;
    const cy = (pts[0].y + pts[1].y + pts[2].y + pts[3].y) * 0.25;
    const sorted = pts.slice().sort((a, b) => Math.atan2(a.y - cy, a.x - cx) - Math.atan2(b.y - cy, b.x - cx));
    // TL（左上）から開始
    let startIdx = 0;
    let bestScore = Infinity;
    for (let i = 0; i < 4; i++) {
      const score = sorted[i].x + sorted[i].y;
      if (score < bestScore) {
        bestScore = score;
        startIdx = i;
      }
    }
    return [
      sorted[startIdx],
      sorted[(startIdx + 1) % 4],
      sorted[(startIdx + 2) % 4],
      sorted[(startIdx + 3) % 4],
    ];
  }

  function isValidConvexQuad(q) {
    let sign = 0;
    const lens = [];
    for (let i = 0; i < 4; i++) {
      const a = q[i];
      const b = q[(i + 1) % 4];
      const c = q[(i + 2) % 4];
      const abx = b.x - a.x;
      const aby = b.y - a.y;
      const bcx = c.x - b.x;
      const bcy = c.y - b.y;
      const cross = abx * bcy - aby * bcx;
      if (Math.abs(cross) < 1e-3) return false;
      const curSign = cross > 0 ? 1 : -1;
      if (sign === 0) sign = curSign;
      else if (sign !== curSign) return false;
      const len = Math.hypot(abx, aby);
      if (len < 24) return false;
      lens.push(len);
    }
    const minL = Math.min(...lens);
    const maxL = Math.max(...lens);
    if (minL / maxL < 0.35) return false;
    return true;
  }

  function sampleGrayBilinear(gray, w, h, x, y) {
    if (x < 0 || y < 0 || x >= w - 1 || y >= h - 1) {
      const ix = Math.max(0, Math.min(w - 1, Math.round(x)));
      const iy = Math.max(0, Math.min(h - 1, Math.round(y)));
      return gray[iy * w + ix];
    }
    const x0 = Math.floor(x);
    const y0 = Math.floor(y);
    const fx = x - x0;
    const fy = y - y0;
    const off = y0 * w + x0;
    const v00 = gray[off];
    const v10 = gray[off + 1];
    const v01 = gray[off + w];
    const v11 = gray[off + w + 1];
    return (v00 * (1 - fx) + v10 * fx) * (1 - fy) + (v01 * (1 - fx) + v11 * fx) * fy;
  }

  function sampleMatrixWithHomography(gray, w, h, quad, size) {
    const srcPts = [
      [3.5, 3.5],
      [size - 3.5, 3.5],
      [size - 3.5, size - 3.5],
      [3.5, size - 3.5],
    ];
    const dstPts = quad.map((p) => [p.x, p.y]);
    const H = computeHomography(srcPts, dstPts);
    if (!H) return null;

    // 4隅マーカーの実際の明暗値から局所的な二値化しきい値面を推定（影・照明ムラ耐性）
    const cornerOffsets = [
      [0, 0],
      [size - MARKER_SIZE, 0],
      [size - MARKER_SIZE, size - MARKER_SIZE],
      [0, size - MARKER_SIZE],
    ];
    const cornerThresh = cornerOffsets.map(([c0, r0]) => {
      const darks = [];
      const lights = [];
      for (let dr = 0; dr < MARKER_SIZE; dr++) {
        for (let dc = 0; dc < MARKER_SIZE; dc++) {
          const [px, py] = applyHomography(H, c0 + dc + 0.5, r0 + dr + 0.5);
          const v = sampleGrayBilinear(gray, w, h, px, py);
          if (MARKER_PATTERN[dr][dc] === 1) darks.push(v);
          else lights.push(v);
        }
      }
      darks.sort((a, b) => a - b);
      lights.sort((a, b) => a - b);
      const darkRef = darks[Math.floor(darks.length * 0.5)];
      const lightRef = lights[Math.floor(lights.length * 0.5)];
      return (darkRef + lightRef) * 0.5;
    });

    const matrix = Array.from({ length: size }, () => new Uint8Array(size));
    const maxCoord = size - 1;
    for (let r = 0; r < size; r++) {
      const v = r / maxCoord;
      for (let c = 0; c < size; c++) {
        const u = c / maxCoord;
        // 双線形補間で各モジュール位置のしきい値を決定
        const thrTop = cornerThresh[0] * (1 - u) + cornerThresh[1] * u;
        const thrBot = cornerThresh[3] * (1 - u) + cornerThresh[2] * u;
        const thr = thrTop * (1 - v) + thrBot * v;

        // 中心＋微小4点平均でノイズ・モアレ耐性向上
        const cx = c + 0.5;
        const cy = r + 0.5;
        let sum = 0;
        const taps = [[0, 0], [-0.15, 0], [0.15, 0], [0, -0.15], [0, 0.15]];
        for (const [ox, oy] of taps) {
          const [px, py] = applyHomography(H, cx + ox, cy + oy);
          sum += sampleGrayBilinear(gray, w, h, px, py);
        }
        matrix[r][c] = sum / taps.length < thr ? 1 : 0;
      }
    }

    // 4隅マーカー形状が本当に一致するか簡易チェック
    let markerMatches = 0;
    const totalMarkerCells = 4 * MARKER_SIZE * MARKER_SIZE;
    for (const [c0, r0] of cornerOffsets) {
      for (let dr = 0; dr < MARKER_SIZE; dr++) {
        for (let dc = 0; dc < MARKER_SIZE; dc++) {
          if (matrix[r0 + dr][c0 + dc] === MARKER_PATTERN[dr][dc]) markerMatches++;
        }
      }
    }
    if (markerMatches / totalMarkerCells < 0.85) return null;

    return matrix;
  }

  function decodeImageData(imageData, options = {}) {
    const { gray, w, h, scale } = buildGrayscale(imageData, options.maxDim || 760);
    const integral = buildIntegralImage(gray, w, h);

    const thresholds = options.deepSearch ? [0.86, 0.92, 0.80, 0.96] : [0.86, 0.92];
    const sizesAll = VERSIONS.map((v) => v.size);

    for (const ratio of thresholds) {
      const bin = adaptiveBinarize(gray, integral, w, h, ratio);
      const rawMarkers = findMarkerCandidates(bin, w, h);
      if (rawMarkers.length < 4) continue;

      const markers = rawMarkers.map((m) => refineMarkerCenter(gray, w, h, m));
      const mLen = Math.min(markers.length, 8);

      for (let i = 0; i < mLen - 3; i++) {
        for (let j = i + 1; j < mLen - 2; j++) {
          for (let k = j + 1; k < mLen - 1; k++) {
            for (let l = k + 1; l < mLen; l++) {
              const group = [markers[i], markers[j], markers[k], markers[l]];
              const units = group.map((g) => g.unit);
              const minU = Math.min(...units);
              const maxU = Math.max(...units);
              if (minU / maxU < 0.4) continue;

              const quad = orderQuadClockwise(group);
              if (!isValidConvexQuad(quad)) continue;

              // マーカー間距離とユニットサイズからシンボルサイズを推定
              const avgEdge = (
                Math.hypot(quad[1].x - quad[0].x, quad[1].y - quad[0].y) +
                Math.hypot(quad[2].x - quad[1].x, quad[2].y - quad[1].y) +
                Math.hypot(quad[3].x - quad[2].x, quad[3].y - quad[2].y) +
                Math.hypot(quad[0].x - quad[3].x, quad[0].y - quad[3].y)
              ) * 0.25;
              const avgUnit = (units[0] + units[1] + units[2] + units[3]) * 0.25;
              const estSize = 7 + avgEdge / avgUnit;

              const candidateSizes = sizesAll
                .slice()
                .sort((a, b) => Math.abs(a - estSize) - Math.abs(b - estSize))
                .slice(0, 3);

              for (const sz of candidateSizes) {
                if (Math.abs(sz - estSize) > 8.5) continue;
                const mat = sampleMatrixWithHomography(gray, w, h, quad, sz);
                if (!mat) continue;
                const decoded = decodeMatrix(mat, options);
                if (decoded) {
                  return {
                    ...decoded,
                    quad: quad.map((p) => ({ x: p.x / scale, y: p.y / scale })),
                  };
                }
              }
            }
          }
        }
      }
    }

    return null;
  }

  return {
    DEFAULT_APP_KEY,
    CANONICAL_SITE_SCOPE,
    getRuntimeOriginScope,
    isAuthorizedOrigin,
    MARKER_SIZE,
    MARKER_PATTERN,
    VERSIONS,
    getVersionInfo,
    encode,
    encodeAsync,
    encodeBytes,
    renderToCanvas,
    decodeMatrix,
    decodeImageData,
    decryptBytesWithPassphrase,
  };
});
