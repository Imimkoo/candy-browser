// ==UserScript==
// @name         Universal Video Engine V14.9 (Universal Adapters + Open Persistent Vault + Verified Downloads)
// @namespace    universal-buffer-engine
// @version      14.9
// @description  V14.5-based engine with a universal multi-player adapter layer, smart 2s/3s buffer, quota-driven persistent vault, verified cross-site downloads, and codec-group exports
// @match        *://*/*
// @run-at       document-start
// @grant        unsafeWindow
// @grant        GM_xmlhttpRequest
// @grant        GM_setValue
// @grant        GM_getValue
// @grant        GM_deleteValue
// @grant        GM_listValues
// @grant        GM_download
// @connect      *
// ==/UserScript==

(() => {
  'use strict';

  const win = typeof unsafeWindow !== 'undefined' ? unsafeWindow : window;
  if (win.__UNIVERSAL_VIDEO_ENGINE_V14__) return;
  win.__UNIVERSAL_VIDEO_ENGINE_V14__ = true;

  const STORAGE_KEY = '__UVE_V14_CONFIG__';
  const GM_INDEX_KEY = 'UVE_V14_CROSS_SITE_INDEX';
  const GM_CLIP_PREFIX = 'UVE_V14_CLIP_';
  const DB_NAME = 'UVE_V14_PERSISTENT_VAULT';
  const DB_VERSION = 4;
  const DEFAULT_CFG = {
  "engineEnabled": true,
  "bufferMode": "auto",
  "seekTargetSeconds": 2,
  "steadyTargetSeconds": 3,
  "smartBufferV146": false,
  "stabilizeDelaySeconds": 50,
  "resumeOffsetSeconds": 0.4,
  "maxQueueChunks": 160,
  "av1Mode": "prefer",
  "audioCodecMode": "aac-compat",
  "autoCaptureWatched": true,
  "persistentCacheEnabled": true,
  "crossSiteGmSync": true,
  "cacheLimitMB": 0, // 0 = no script-imposed cap; browser quota is authoritative
  "hudPosition": "bottom-right",
  "hudOpacity": 0.94,
  "hudMinimized": true,
  "uiLang": "ar",
  "enablePlayerTuners": true,
  "enableClosedShadowHook": true,
  "enableWorkerBridge": true,
  "forceMainThreadMse": true
};

  const safe = (fn, fallback = null) => {
    try { return fn(); } catch (_) { return fallback; }
  };

  function loadConfig() {
    const raw = safe(() => win.localStorage.getItem(STORAGE_KEY), null);
    if (!raw) return { ...DEFAULT_CFG };
    const parsed = safe(() => JSON.parse(raw), null);
    return parsed && typeof parsed === 'object'
      ? { ...DEFAULT_CFG, ...parsed }
      : { ...DEFAULT_CFG };
  }

  let cfg = loadConfig();
  cfg.bufferMode = 'auto';
  cfg.hudMinimized = true;
  delete cfg.manualBufferMode;
  delete cfg.manualTargetSeconds;
  cfg.cacheLimitMB = 0; // no user-configured or inherited fixed cap for persistent storage
  if (!cfg.smartBufferV146) { cfg.seekTargetSeconds = 2; cfg.steadyTargetSeconds = 3; cfg.smartBufferV146 = true; }
  cfg.seekTargetSeconds = Math.max(0.5, Number(cfg.seekTargetSeconds) || 2);
  cfg.steadyTargetSeconds = Math.max(cfg.seekTargetSeconds, Number(cfg.steadyTargetSeconds) || 3);
  function saveConfig() {
    safe(() => win.localStorage.setItem(STORAGE_KEY, JSON.stringify(cfg)));
  }
  if (safe(() => win.localStorage.getItem(STORAGE_KEY), null)) saveConfig();

  function gmGetJson(key, fallback) {
    return safe(() => {
      if (typeof GM_getValue === 'function') {
        const raw = GM_getValue(key, '');
        return raw ? JSON.parse(raw) : fallback;
      }
      return fallback;
    }, fallback);
  }

  function gmSetJson(key, value) {
    safe(() => {
      if (typeof GM_setValue === 'function') {
        GM_setValue(key, JSON.stringify(value));
      }
    });
  }

  // =========================================================================
  // 1. CROSS-REALM BINARY HELPERS + ISOBMFF (fMP4 & MP4) + WEBM/EBML ENGINES
  // =========================================================================
  function u32(buf, off) {
    return (((buf[off] << 24) | (buf[off + 1] << 16) | (buf[off + 2] << 8) | buf[off + 3]) >>> 0);
  }
  function i32(buf, off) {
    return (buf[off] << 24) | (buf[off + 1] << 16) | (buf[off + 2] << 8) | buf[off + 3];
  }
  function w32(buf, off, val) {
    buf[off] = (val >>> 24) & 0xff;
    buf[off + 1] = (val >>> 16) & 0xff;
    buf[off + 2] = (val >>> 8) & 0xff;
    buf[off + 3] = val & 0xff;
  }
  function u64(buf, off) {
    return (BigInt(u32(buf, off)) << 32n) | BigInt(u32(buf, off + 4));
  }
  function w64(buf, off, val) {
    w32(buf, off, Number((val >> 32n) & 0xffffffffn));
    w32(buf, off + 4, Number(val & 0xffffffffn));
  }
  function boxType(buf, off) {
    return String.fromCharCode(buf[off], buf[off + 1], buf[off + 2], buf[off + 3]);
  }
  function isArrayBufferLike(obj) {
    if (!obj || typeof obj !== 'object') return false;
    const tag = Object.prototype.toString.call(obj);
    return tag === '[object ArrayBuffer]' || tag === '[object SharedArrayBuffer]';
  }
  function toBytes(data) {
    if (!data) return new Uint8Array(0);
    if (data instanceof Uint8Array) return data.slice();
    if (isArrayBufferLike(data)) return new Uint8Array(data).slice();
    if (ArrayBuffer.isView(data) || (data.buffer && typeof data.byteLength === 'number' && typeof data.byteOffset === 'number')) {
      try {
        return new Uint8Array(data.buffer, data.byteOffset, data.byteLength).slice();
      } catch (_) {
        const out = new Uint8Array(data.byteLength);
        for (let i = 0; i < data.byteLength; i++) out[i] = data[i];
        return out;
      }
    }
    return new Uint8Array(0);
  }
  function concatBytes(list) {
    let total = 0;
    for (const c of list) total += c.byteLength;
    const out = new Uint8Array(total);
    let pos = 0;
    for (const c of list) { out.set(c, pos); pos += c.byteLength; }
    return out;
  }
  function bytesToBase64(bytes) {
    let bin = '';
    const step = 0x8000;
    for (let i = 0; i < bytes.length; i += step) {
      bin += String.fromCharCode.apply(null, bytes.subarray(i, i + step));
    }
    return btoa(bin);
  }
  function base64ToBytes(b64) {
    const bin = atob(b64);
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
  }
  function parseBoxes(buf, start = 0, end = buf.length) {
    const boxes = [];
    let cur = start;
    while (cur + 8 <= end) {
      let size = u32(buf, cur);
      const type = boxType(buf, cur + 4);
      let hdr = 8;
      if (size === 1) {
        if (cur + 16 > end) break;
        size = u32(buf, cur + 8) * 0x100000000 + u32(buf, cur + 12);
        hdr = 16;
      } else if (size === 0) {
        size = end - cur;
      }
      if (size < hdr || cur + size > end) break;
      boxes.push({ type, size, hdr, offset: cur, dataOffset: cur + hdr, end: cur + size });
      cur += size;
    }
    return boxes;
  }
  function isWebmInit(buf) {
    return Boolean(buf && buf.length >= 4 && buf[0] === 0x1a && buf[1] === 0x45 && buf[2] === 0xdf && buf[3] === 0xa3);
  }
  function isFmp4Init(buf) {
    if (!buf || buf.length < 12) return false;
    return parseBoxes(buf).some(b => b.type === 'moov');
  }
  function hasEncryptedBox(buf) {
    const text = safe(() => new TextDecoder('latin1').decode(buf.subarray(0, Math.min(buf.length, 4096))), '');
    return /encv|enca|pssh/.test(text);
  }
  function makeBox(type, children) {
    let len = 0;
    for (const c of children) len += c.byteLength;
    const out = new Uint8Array(8 + len);
    w32(out, 0, 8 + len);
    for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i) & 0xff;
    let pos = 8;
    for (const c of children) { out.set(c, pos); pos += c.byteLength; }
    return out;
  }
  function getTrakId(trakBytes) {
    for (const c of parseBoxes(trakBytes, 8, trakBytes.length)) {
      if (c.type === 'tkhd') {
        const ver = trakBytes[c.dataOffset];
        const off = c.dataOffset + (ver === 1 ? 20 : 12);
        if (off + 4 <= c.end) return u32(trakBytes, off);
      }
    }
    return null;
  }
  function getTrakHandler(trakBytes) {
    for (const c of parseBoxes(trakBytes, 8, trakBytes.length)) {
      if (c.type === 'mdia') {
        for (const mc of parseBoxes(trakBytes, c.dataOffset, c.end)) {
          if (mc.type === 'hdlr' && mc.dataOffset + 12 <= mc.end) {
            return boxType(trakBytes, mc.dataOffset + 8);
          }
        }
      }
    }
    return '';
  }
  function getTrakTimescale(trakBytes) {
    for (const c of parseBoxes(trakBytes, 8, trakBytes.length)) {
      if (c.type === 'mdia') {
        for (const mc of parseBoxes(trakBytes, c.dataOffset, c.end)) {
          if (mc.type === 'mdhd' && mc.dataOffset + 20 <= mc.end) {
            const ver = trakBytes[mc.dataOffset];
            const tsOff = mc.dataOffset + (ver === 1 ? 20 : 12);
            if (tsOff + 4 <= mc.end) return Math.max(1, u32(trakBytes, tsOff));
          }
        }
      }
    }
    return 1000;
  }
  function getTrakDefaultSampleDuration(mvexBytes, trackId) {
    if (mvexBytes) {
      for (const c of parseBoxes(mvexBytes, 8, mvexBytes.length)) {
        if (c.type === 'trex' && c.dataOffset + 20 <= c.end) {
          if (u32(mvexBytes, c.dataOffset + 4) === trackId) {
            return Math.max(1, u32(mvexBytes, c.dataOffset + 12));
          }
        }
      }
    }
    return 1000;
  }
  function patchTrakId(bytes, id) {
    const out = bytes.slice();
    for (const c of parseBoxes(out, 8, out.length)) {
      if (c.type === 'tkhd') {
        const ver = out[c.dataOffset];
        const off = c.dataOffset + (ver === 1 ? 20 : 12);
        if (off + 4 <= c.end) w32(out, off, id);
      }
    }
    return out;
  }
  function patchTrexId(bytes, id) {
    const out = bytes.slice();
    if (out.length >= 16) w32(out, 12, id);
    return out;
  }
  function patchMvhdNextId(bytes, nextId) {
    const out = bytes.slice();
    const ver = out[8];
    const off = 8 + (ver === 1 ? 108 : 96);
    if (off + 4 <= out.length) w32(out, off, nextId);
    return out;
  }
  function remapSegmentTrackId(seg, newId) {
    const out = seg.slice();
    for (const box of parseBoxes(out)) {
      if (box.type === 'moof') {
        for (const mc of parseBoxes(out, box.dataOffset, box.end)) {
          if (mc.type === 'traf') {
            for (const tc of parseBoxes(out, mc.dataOffset, mc.end)) {
              if (tc.type === 'tfhd' && tc.dataOffset + 8 <= tc.end) {
                w32(out, tc.dataOffset + 4, newId);
              }
            }
          }
        }
      }
    }
    return out;
  }
  function getFmp4Signature(initBytes) {
    if (!initBytes) return 'unknown';
    if (isWebmInit(initBytes)) return 'webm';
    if (!isFmp4Init(initBytes)) return 'unknown';
    const moov = parseBoxes(initBytes).find(b => b.type === 'moov');
    if (!moov) return 'unknown';
    const parts = [];
    for (const c of parseBoxes(initBytes, moov.dataOffset, moov.end)) {
      if (c.type !== 'trak') continue;
      const trak = initBytes.slice(c.offset, c.end);
      const hdlr = getTrakHandler(trak) || 'trak';
      const ts = getTrakTimescale(trak);
      let fourcc = '';
      for (const mc of parseBoxes(trak, 8, trak.length)) {
        if (mc.type === 'mdia') {
          for (const mdc of parseBoxes(trak, mc.dataOffset, mc.end)) {
            if (mdc.type === 'minf') {
              for (const mnc of parseBoxes(trak, mdc.dataOffset, mdc.end)) {
                if (mnc.type === 'stbl') {
                  for (const sc of parseBoxes(trak, mnc.dataOffset, mnc.end)) {
                    if (sc.type === 'stsd' && sc.dataOffset + 16 <= sc.end) {
                      fourcc = boxType(trak, sc.dataOffset + 12);
                    }
                  }
                }
              }
            }
          }
        }
      }
      parts.push(hdlr + ':' + (fourcc || 'raw') + '@' + ts);
    }
    return parts.sort().join('+') || 'unknown';
  }
  function buildMuxedInit(vInit, aInit) {
    const vBoxes = parseBoxes(vInit);
    const aBoxes = parseBoxes(aInit);
    const vFtyp = vBoxes.find(b => b.type === 'ftyp');
    const vMoov = vBoxes.find(b => b.type === 'moov');
    const aMoov = aBoxes.find(b => b.type === 'moov');
    if (!vMoov || !aMoov) return null;

    const vChildren = parseBoxes(vInit, vMoov.dataOffset, vMoov.end);
    const aChildren = parseBoxes(aInit, aMoov.dataOffset, aMoov.end);
    const vTraks = vChildren.filter(b => b.type === 'trak').map(b => patchTrakId(vInit.slice(b.offset, b.end), 1));
    const aTraks = aChildren.filter(b => b.type === 'trak').map(b => patchTrakId(aInit.slice(b.offset, b.end), 2));
    if (!vTraks.length || !aTraks.length) return null;

    const vMvhd = vChildren.find(b => b.type === 'mvhd');
    const others = vChildren.filter(b => b.type !== 'mvhd' && b.type !== 'trak' && b.type !== 'mvex').map(b => vInit.slice(b.offset, b.end));
    const vMvex = vChildren.find(b => b.type === 'mvex');
    const aMvex = aChildren.find(b => b.type === 'mvex');
    const mvexParts = [];
    if (vMvex) {
      for (const c of parseBoxes(vInit, vMvex.dataOffset, vMvex.end)) {
        mvexParts.push(c.type === 'trex' ? patchTrexId(vInit.slice(c.offset, c.end), 1) : vInit.slice(c.offset, c.end));
      }
    }
    if (aMvex) {
      for (const c of parseBoxes(aInit, aMvex.dataOffset, aMvex.end)) {
        if (c.type === 'trex') mvexParts.push(patchTrexId(aInit.slice(c.offset, c.end), 2));
      }
    }
    const moovParts = [];
    if (vMvhd) moovParts.push(patchMvhdNextId(vInit.slice(vMvhd.offset, vMvhd.end), 3));
    moovParts.push(...vTraks, ...aTraks, ...others);
    if (mvexParts.length) moovParts.push(makeBox('mvex', mvexParts));
    const ftyp = vFtyp
      ? vInit.slice(vFtyp.offset, vFtyp.end)
      : new Uint8Array([0,0,0,24,102,116,121,112,105,115,111,53,0,0,2,0,105,115,111,53,109,112,52,49]);
    return concatBytes([ftyp, makeBox('moov', moovParts)]);
  }
  function muxFmp4(vInit, vSegs, aInit, aSegs) {
    const unifiedInit = buildMuxedInit(vInit, aInit);
    if (!unifiedInit) return null;
    const vRemap = vSegs.map(s => remapSegmentTrackId(s, 1));
    const aRemap = aSegs.map(s => remapSegmentTrackId(s, 2));
    const out = [unifiedInit];
    const n = Math.max(vRemap.length, aRemap.length);
    for (let i = 0; i < n; i++) {
      if (i < vRemap.length) out.push(vRemap[i]);
      if (i < aRemap.length) out.push(aRemap[i]);
    }
    return concatBytes(out);
  }
  // Splits multi-moof payload (e.g. from YouTube full byte-range download) into [init, ...segs]
  function splitFmp4Segments(fullBytes) {
    const boxes = parseBoxes(fullBytes);
    const moov = boxes.find(b => b.type === 'moov');
    if (!moov) return { init: null, segs: [] };
    const init = fullBytes.slice(0, moov.end);
    const segs = [];
    for (let i = 0; i < boxes.length; i++) {
      if (boxes[i].type === 'moof') {
        const nxt = boxes[i + 1];
        if (nxt && nxt.type === 'mdat') { segs.push(fullBytes.slice(boxes[i].offset, nxt.end)); i++; }
        else segs.push(fullBytes.slice(boxes[i].offset, boxes[i].end));
      }
    }
    return { init, segs };
  }
  function shiftChunkOffsetsRecursive(boxBytes, byteDelta) {
    if (byteDelta === 0) return boxBytes;
    const type = boxType(boxBytes, 4);
    if (type === 'stco' && boxBytes.length >= 16) {
      const out = boxBytes.slice();
      const count = u32(out, 12);
      for (let i = 0; i < count && 16 + i * 4 + 4 <= out.length; i++) {
        w32(out, 16 + i * 4, Math.max(0, u32(out, 16 + i * 4) + byteDelta));
      }
      return out;
    }
    if (type === 'co64' && boxBytes.length >= 16) {
      const out = boxBytes.slice();
      const count = u32(out, 12);
      const deltaBig = BigInt(byteDelta);
      for (let i = 0; i < count && 16 + i * 8 + 8 <= out.length; i++) {
        const next = u64(out, 16 + i * 8) + deltaBig;
        w64(out, 16 + i * 8, next < 0n ? 0n : next);
      }
      return out;
    }
    if (type !== 'trak' && type !== 'mdia' && type !== 'minf' && type !== 'stbl') return boxBytes;
    const children = parseBoxes(boxBytes, 8, boxBytes.length);
    if (!children.length) return boxBytes;
    return makeBox(type, children.map(c => shiftChunkOffsetsRecursive(boxBytes.slice(c.offset, c.end), byteDelta)));
  }
  function extractAudioOnlyFmp4(initBytes, segBytesList) {
    const boxes = parseBoxes(initBytes);
    const ftyp = boxes.find(b => b.type === 'ftyp');
    const moov = boxes.find(b => b.type === 'moov');
    if (!moov) return null;
    const hasMoof = (segBytesList && segBytesList.some(s => parseBoxes(s).some(b => b.type === 'moof'))) || boxes.some(b => b.type === 'moof');
    const isProgressive = !hasMoof && boxes.some(b => b.type === 'mdat');

    const children = parseBoxes(initBytes, moov.dataOffset, moov.end);
    const audioTrakIds = new Set();
    const keptTraks = [];
    for (const c of children) {
      if (c.type === 'trak') {
        const trakSlice = initBytes.slice(c.offset, c.end);
        const hdlr = getTrakHandler(trakSlice);
        if (hdlr === 'soun' || hdlr === '') {
          const tid = getTrakId(trakSlice);
          if (tid !== null) audioTrakIds.add(tid);
          keptTraks.push(isProgressive ? trakSlice : patchTrakId(trakSlice, 1));
        }
      }
    }
    if (!keptTraks.length) return null;
    const mvhd = children.find(b => b.type === 'mvhd');
    const others = children.filter(b => b.type !== 'mvhd' && b.type !== 'trak' && b.type !== 'mvex').map(b => initBytes.slice(b.offset, b.end));
    const outFtyp = ftyp
      ? initBytes.slice(ftyp.offset, ftyp.end)
      : new Uint8Array([0,0,0,24,102,116,121,112,77,52,65,32,0,0,0,0,77,52,65,32,105,115,111,53]);

    if (isProgressive) {
      const mdat = boxes.find(b => b.type === 'mdat');
      if (!mdat) return null;
      const rawMoov = makeBox('moov', [...(mvhd ? [initBytes.slice(mvhd.offset, mvhd.end)] : []), ...keptTraks, ...others]);
      const moovBeforeMdat = moov.offset < mdat.offset;
      const ftypDelta = ftyp ? 0 : outFtyp.byteLength;
      const byteDelta = moovBeforeMdat ? (ftypDelta + rawMoov.byteLength - moov.size) : ftypDelta;
      const patchedTraks = keptTraks.map(tk => shiftChunkOffsetsRecursive(tk, byteDelta));
      const finalMoov = makeBox('moov', [...(mvhd ? [initBytes.slice(mvhd.offset, mvhd.end)] : []), ...patchedTraks, ...others]);
      const mdatBytes = initBytes.slice(mdat.offset, mdat.end);
      return moovBeforeMdat ? concatBytes([outFtyp, finalMoov, mdatBytes]) : concatBytes([outFtyp, mdatBytes, finalMoov]);
    }

    const mvex = children.find(b => b.type === 'mvex');
    const mvexParts = [];
    if (mvex) {
      for (const c of parseBoxes(initBytes, mvex.dataOffset, mvex.end)) {
        if (c.type === 'trex' && c.dataOffset + 8 <= c.end) {
          const tid = u32(initBytes, c.dataOffset + 4);
          if (audioTrakIds.has(tid) || audioTrakIds.size === 0) mvexParts.push(patchTrexId(initBytes.slice(c.offset, c.end), 1));
        } else {
          mvexParts.push(initBytes.slice(c.offset, c.end));
        }
      }
    }
    const moovParts = [];
    if (mvhd) moovParts.push(patchMvhdNextId(initBytes.slice(mvhd.offset, mvhd.end), 2));
    moovParts.push(...keptTraks, ...others);
    if (mvexParts.length) moovParts.push(makeBox('mvex', mvexParts));
    const outInit = concatBytes([outFtyp, makeBox('moov', moovParts)]);
    const outSegs = [];
    for (const seg of (segBytesList || [])) {
      let hasAud = false;
      for (const sb of parseBoxes(seg)) {
        if (sb.type === 'moof') {
          for (const mc of parseBoxes(seg, sb.dataOffset, sb.end)) {
            if (mc.type === 'traf') {
              for (const tc of parseBoxes(seg, mc.dataOffset, mc.end)) {
                if (tc.type === 'tfhd' && tc.dataOffset + 8 <= tc.end) {
                  const tid = u32(seg, tc.dataOffset + 4);
                  if (audioTrakIds.has(tid) || audioTrakIds.size === 0) hasAud = true;
                }
              }
            }
          }
        }
      }
      if (hasAud) outSegs.push(remapSegmentTrackId(seg, 1));
    }
    return concatBytes([outInit, ...outSegs]);
  }
  function inspectSegmentTrackTiming(seg, defaultDurations) {
    const results = [];
    for (const box of parseBoxes(seg)) {
      if (box.type !== 'moof') continue;
      for (const mc of parseBoxes(seg, box.dataOffset, box.end)) {
        if (mc.type !== 'traf') continue;
        let trackId = 1, tfhdDefaultDur = 0, decodeTime = 0n, trunDur = 0n;
        for (const tc of parseBoxes(seg, mc.dataOffset, mc.end)) {
          if (tc.type === 'tfhd' && tc.dataOffset + 8 <= tc.end) {
            const flags = ((seg[tc.dataOffset + 1] << 16) | (seg[tc.dataOffset + 2] << 8) | seg[tc.dataOffset + 3]) >>> 0;
            trackId = u32(seg, tc.dataOffset + 4);
            let off = tc.dataOffset + 8;
            if (flags & 0x000001) off += 8;
            if (flags & 0x000002) off += 4;
            if (flags & 0x000008 && off + 4 <= tc.end) tfhdDefaultDur = u32(seg, off);
          } else if (tc.type === 'tfdt' && tc.dataOffset + 8 <= tc.end) {
            const ver = seg[tc.dataOffset];
            decodeTime = (ver === 1 && tc.dataOffset + 12 <= tc.end) ? u64(seg, tc.dataOffset + 4) : BigInt(u32(seg, tc.dataOffset + 4));
          } else if (tc.type === 'trun' && tc.dataOffset + 8 <= tc.end) {
            const flags = ((seg[tc.dataOffset + 1] << 16) | (seg[tc.dataOffset + 2] << 8) | seg[tc.dataOffset + 3]) >>> 0;
            const sampleCount = u32(seg, tc.dataOffset + 4);
            let off = tc.dataOffset + 8;
            if (flags & 0x000001) off += 4;
            if (flags & 0x000004) off += 4;
            const hasDur = (flags & 0x000100) !== 0;
            const hasSize = (flags & 0x000200) !== 0;
            const hasFlags = (flags & 0x000400) !== 0;
            const hasCto = (flags & 0x000800) !== 0;
            const fallbackDur = tfhdDefaultDur || defaultDurations.get(trackId) || 1000;
            if (hasDur) {
              for (let i = 0; i < sampleCount && off + 4 <= tc.end; i++) {
                trunDur += BigInt(u32(seg, off));
                off += 4;
                if (hasSize) off += 4;
                if (hasFlags) off += 4;
                if (hasCto) off += 4;
              }
            } else {
              trunDur = BigInt(sampleCount) * BigInt(fallbackDur);
            }
          }
        }
        results.push({ trackId, decodeTime, duration: trunDur });
      }
    }
    return results;
  }
  function rebaseSegmentTiming(seg, clipStartByTrack, clipBaseByTrack, seqNumber) {
    const topBoxes = parseBoxes(seg);
    const rebuiltTop = [];
    for (const box of topBoxes) {
      if (box.type === 'moof') {
        const moofChildren = parseBoxes(seg, box.dataOffset, box.end);
        let extraMoofBytes = 0;
        const promos = [];
        for (const mc of moofChildren) {
          if (mc.type !== 'traf') { promos.push(false); continue; }
          let tid = 1, promo = false;
          for (const tc of parseBoxes(seg, mc.dataOffset, mc.end)) {
            if (tc.type === 'tfhd' && tc.dataOffset + 8 <= tc.end) tid = u32(seg, tc.dataOffset + 4);
            else if (tc.type === 'tfdt' && tc.dataOffset + 8 <= tc.end && seg[tc.dataOffset] === 0) {
              const cur = BigInt(u32(seg, tc.dataOffset + 4));
              const base = clipBaseByTrack.get(tid) ?? 0n;
              const off = clipStartByTrack.get(tid) ?? 0n;
              if ((cur > base ? cur - base : 0n) + off > 0xffffffffn) promo = true;
            }
          }
          promos.push(promo);
          if (promo) extraMoofBytes += 4;
        }
        const newMoofChildren = [];
        for (let i = 0; i < moofChildren.length; i++) {
          const mc = moofChildren[i];
          if (mc.type === 'mfhd' && mc.dataOffset + 8 <= mc.end) {
            const mfhd = seg.slice(mc.offset, mc.end);
            w32(mfhd, 12, seqNumber);
            newMoofChildren.push(mfhd);
          } else if (mc.type === 'traf') {
            let tid = 1;
            for (const tc of parseBoxes(seg, mc.dataOffset, mc.end)) {
              if (tc.type === 'tfhd' && tc.dataOffset + 8 <= tc.end) tid = u32(seg, tc.dataOffset + 4);
            }
            const base = clipBaseByTrack.get(tid) ?? 0n;
            const startOff = clipStartByTrack.get(tid) ?? 0n;
            const newTrafChildren = [];
            for (const tc of parseBoxes(seg, mc.dataOffset, mc.end)) {
              if (tc.type === 'tfdt' && tc.dataOffset + 8 <= tc.end) {
                const ver = seg[tc.dataOffset];
                const cur = (ver === 1 && tc.dataOffset + 12 <= tc.end) ? u64(seg, tc.dataOffset + 4) : BigInt(u32(seg, tc.dataOffset + 4));
                const nextVal = (cur > base ? cur - base : 0n) + startOff;
                if (ver === 1 || promos[i]) {
                  const promoted = new Uint8Array(20);
                  w32(promoted, 0, 20);
                  promoted.set([116, 102, 100, 116], 4);
                  promoted[8] = 1;
                  w64(promoted, 12, nextVal);
                  newTrafChildren.push(promoted);
                } else {
                  const tfdtBox = seg.slice(tc.offset, tc.end);
                  w32(tfdtBox, 12, Number(nextVal & 0xffffffffn));
                  newTrafChildren.push(tfdtBox);
                }
              } else if (tc.type === 'trun' && extraMoofBytes !== 0 && tc.dataOffset + 12 <= tc.end) {
                const trunBox = seg.slice(tc.offset, tc.end);
                const flags = ((trunBox[9] << 16) | (trunBox[10] << 8) | trunBox[11]) >>> 0;
                if (flags & 0x000001) w32(trunBox, 16, i32(trunBox, 16) + extraMoofBytes);
                newTrafChildren.push(trunBox);
              } else {
                newTrafChildren.push(seg.slice(tc.offset, tc.end));
              }
            }
            newMoofChildren.push(makeBox('traf', newTrafChildren));
          } else {
            newMoofChildren.push(seg.slice(mc.offset, mc.end));
          }
        }
        rebuiltTop.push(makeBox('moof', newMoofChildren));
      } else {
        rebuiltTop.push(seg.slice(box.offset, box.end));
      }
    }
    return concatBytes(rebuiltTop);
  }
  function stitchCompatibleBatch(clips) {
    const normalized = [];
    for (const clip of clips) {
      if (clip.muxedInit && clip.muxedSegs.length && isFmp4Init(clip.muxedInit)) {
        normalized.push({ init: clip.muxedInit, segs: clip.muxedSegs });
      } else if (clip.vInit && clip.vSegs.length && clip.aInit && clip.aSegs.length && isFmp4Init(clip.vInit) && isFmp4Init(clip.aInit)) {
        const merged = muxFmp4(clip.vInit, clip.vSegs, clip.aInit, clip.aSegs);
        if (merged) {
          const parsed = splitFmp4Segments(merged);
          if (parsed.init && parsed.segs.length) normalized.push(parsed);
        }
      } else if (clip.vInit && clip.vSegs.length && isFmp4Init(clip.vInit)) {
        normalized.push({ init: clip.vInit, segs: clip.vSegs });
      }
    }
    if (!normalized.length) return null;

    const baseInit = normalized[0].init;
    const baseMoov = parseBoxes(baseInit).find(b => b.type === 'moov');
    if (!baseMoov) return null;
    const moovChildren = parseBoxes(baseInit, baseMoov.dataOffset, baseMoov.end);
    const mvexBox = moovChildren.find(b => b.type === 'mvex');
    const mvexSlice = mvexBox ? baseInit.slice(mvexBox.offset, mvexBox.end) : null;
    const timescales = new Map(), defaultDurations = new Map();
    for (const c of moovChildren) {
      if (c.type === 'trak') {
        const sl = baseInit.slice(c.offset, c.end);
        const tid = getTrakId(sl);
        if (tid !== null) {
          timescales.set(tid, getTrakTimescale(sl));
          defaultDurations.set(tid, getTrakDefaultSampleDuration(mvexSlice, tid));
        }
      }
    }

    const cumulative = new Map();
    const parts = [baseInit];
    let seq = 1;
    for (const item of normalized) {
      const clipBase = new Map();
      const inspected = item.segs.map(seg => {
        const tms = inspectSegmentTrackTiming(seg, defaultDurations);
        for (const tm of tms) {
          const prev = clipBase.get(tm.trackId);
          if (prev === undefined || tm.decodeTime < prev) clipBase.set(tm.trackId, tm.decodeTime);
        }
        return tms;
      });
      let maxCumSec = 0;
      for (const [tid, ticks] of cumulative.entries()) {
        const sec = Number(ticks) / (timescales.get(tid) || 1000);
        if (sec > maxCumSec) maxCumSec = sec;
      }
      const clipOffset = new Map();
      for (const tid of clipBase.keys()) {
        clipOffset.set(tid, cumulative.get(tid) ?? BigInt(Math.round(maxCumSec * (timescales.get(tid) || 1000))));
      }
      const clipEnd = new Map();
      for (let i = 0; i < item.segs.length; i++) {
        const tms = inspected[i];
        parts.push(rebaseSegmentTiming(item.segs[i], clipOffset, clipBase, seq++));
        for (const tm of tms) {
          const base = clipBase.get(tm.trackId) ?? 0n;
          const off = clipOffset.get(tm.trackId) ?? 0n;
          const endTs = off + (tm.decodeTime > base ? tm.decodeTime - base : 0n) + tm.duration;
          if (endTs > (clipEnd.get(tm.trackId) || 0n)) clipEnd.set(tm.trackId, endTs);
        }
      }
      for (const [tid, endTs] of clipEnd.entries()) {
        if (endTs > (cumulative.get(tid) || 0n)) cumulative.set(tid, endTs);
      }
    }
    return { parts, clipCount: normalized.length, ext: '.mp4', mime: 'video/mp4' };
  }

  // Minimal WebM/EBML Cluster Timecode Rebaser
  function readEbmlVint(buf, pos) {
    if (pos >= buf.length || buf[pos] === 0) return null;
    let len = 1, mask = 0x80;
    while (len <= 8 && (buf[pos] & mask) === 0) { mask >>= 1; len++; }
    if (len > 8 || pos + len > buf.length) return null;
    let value = buf[pos] & ~mask, allOnes = value === (mask - 1);
    for (let i = 1; i < len; i++) {
      if (buf[pos + i] !== 0xff) allOnes = false;
      value = value * 256 + buf[pos + i];
    }
    return { value, len, unknown: allOnes };
  }
  function readEbmlId(buf, pos) {
    if (pos >= buf.length || buf[pos] === 0) return null;
    let len = 1, mask = 0x80;
    while (len <= 4 && (buf[pos] & mask) === 0) { mask >>= 1; len++; }
    if (len > 4 || pos + len > buf.length) return null;
    let hex = '';
    for (let i = 0; i < len; i++) hex += buf[pos + i].toString(16).padStart(2, '0');
    return { idHex: hex, len };
  }
  function parseEbml(buf, start = 0, end = buf.length) {
    const out = [];
    let pos = start;
    while (pos < end) {
      const id = readEbmlId(buf, pos); if (!id) break;
      const sz = readEbmlVint(buf, pos + id.len); if (!sz) break;
      const dOff = pos + id.len + sz.len;
      const eEnd = sz.unknown ? end : Math.min(end, dOff + sz.value);
      out.push({ idHex: id.idHex, size: eEnd - dOff, unknown: sz.unknown, offset: pos, dataOffset: dOff, end: eEnd });
      if (eEnd <= pos) break;
      pos = eEnd;
    }
    return out;
  }
  function rewriteWebmClusterTs(clBytes, newTc) {
    const cl = parseEbml(clBytes).find(e => e.idHex === '1f43b675');
    if (!cl) return clBytes.slice();
    const inner = parseEbml(clBytes, cl.dataOffset, cl.end);
    const tsEl = inner.find(e => e.idHex === 'e7');
    const v = Math.max(0, Math.round(newTc));
    const vBytes = v <= 0xff ? [v] : v <= 0xffff ? [(v>>>8)&0xff, v&0xff] : v <= 0xffffff ? [(v>>>16)&0xff,(v>>>8)&0xff,v&0xff] : [(v>>>24)&0xff,(v>>>16)&0xff,(v>>>8)&0xff,v&0xff];
    const newTs = new Uint8Array([0xe7, 0x80 | vBytes.length, ...vBytes]);
    const body = tsEl
      ? concatBytes([clBytes.subarray(cl.dataOffset, tsEl.offset), newTs, clBytes.subarray(tsEl.end, cl.end)])
      : concatBytes([newTs, clBytes.subarray(cl.dataOffset, cl.end)]);
    const szHdr = cl.unknown
      ? new Uint8Array([0x01,0xff,0xff,0xff,0xff,0xff,0xff,0xff])
      : new Uint8Array([0x10 | ((body.length >>> 24) & 0x0f), (body.length >>> 16) & 0xff, (body.length >>> 8) & 0xff, body.length & 0xff]);
    return concatBytes([new Uint8Array([0x1f,0x43,0xb6,0x75]), szHdr, body]);
  }
  function stitchWebmBatch(clips) {
    const valid = clips.map(c => ({
      init: c.muxedInit || c.vInit || c.aInit,
      segs: (c.muxedSegs && c.muxedSegs.length) ? c.muxedSegs : (c.vSegs && c.vSegs.length) ? c.vSegs : (c.aSegs || []),
    })).filter(x => x.init && isWebmInit(x.init) && x.segs.length);
    if (!valid.length) return null;
    const parts = [valid[0].init];
    let cumMs = 0;
    for (const item of valid) {
      const cls = [];
      for (const chunk of item.segs) {
        let start = 0;
        if (isWebmInit(chunk)) {
          const fc = parseEbml(chunk).find(e => e.idHex === '1f43b675');
          if (fc) start = fc.offset;
        }
        for (const el of parseEbml(chunk, start, chunk.length)) {
          if (el.idHex === '1f43b675') cls.push(chunk.slice(el.offset, el.end));
        }
      }
      if (!cls.length) continue;
      let minTc = Infinity;
      const infos = cls.map(c => {
        const top = parseEbml(c).find(e => e.idHex === '1f43b675');
        let tc = 0, maxRel = 0;
        for (const e of (top ? parseEbml(c, top.dataOffset, top.end) : [])) {
          if (e.idHex === 'e7') {
            for (let k = e.dataOffset; k < e.end; k++) tc = tc * 256 + c[k];
          } else if (e.idHex === 'a3' && e.size >= 4) {
            const tv = readEbmlVint(c, e.dataOffset);
            if (tv && e.dataOffset + tv.len + 2 <= e.end) {
              const raw = (c[e.dataOffset + tv.len] << 8) | c[e.dataOffset + tv.len + 1];
              const s = raw >= 0x8000 ? raw - 0x10000 : raw;
              if (s > maxRel) maxRel = s;
            }
          }
        }
        if (tc < minTc) minTc = tc;
        return { tc, step: maxRel > 0 ? maxRel + 40 : 1000 };
      });
      if (!Number.isFinite(minTc)) minTc = 0;
      let maxEnd = cumMs;
      for (let i = 0; i < cls.length; i++) {
        const rebased = cumMs + Math.max(0, infos[i].tc - minTc);
        parts.push(rewriteWebmClusterTs(cls[i], rebased));
        if (rebased + infos[i].step > maxEnd) maxEnd = rebased + infos[i].step;
      }
      cumMs = maxEnd;
    }
    return { parts, clipCount: valid.length, ext: '.webm', mime: 'video/webm' };
  }

  function stitchSessionChunks(clips) {
    const groupMap = new Map();
    for (const c of clips) {
      const sig = c.muxedInit ? getFmp4Signature(c.muxedInit) : (getFmp4Signature(c.vInit) + '|' + getFmp4Signature(c.aInit));
      if (!groupMap.has(sig)) groupMap.set(sig, { sig, items: [] });
      groupMap.get(sig).items.push(c);
    }
    const groups = [...groupMap.values()];
    const results = [];
    for (const g of groups) {
      const isWebmGrp = g.sig.includes('webm');
      const res = isWebmGrp ? stitchWebmBatch(g.items) : stitchCompatibleBatch(g.items);
      if (res && res.parts.length) results.push(res);
    }
    return results;
  }

  // =========================================================================
  // 2. BOUNDED-RAM + MULTI-GB DISK INDEXEDDB VAULT + IDLE GM BRIDGE
  // =========================================================================
  let dbPromise = null;
  let cacheHits = 0;
  let cacheSavedBytes = 0;
  let persistedBytesTotal = 0;
  let persistedClipsCount = 0;

  // Strict tiny RAM LRU cache (max 24 segments / ~28MB) so YouTube never freezes or OOM crashes!
  const memSegmentCache = new Map();
  let memSegmentBytes = 0;
  const MAX_MEM_SEG_BYTES = 28 * 1024 * 1024;
  const MAX_RAM_VAULT_BYTES = 48 * 1024 * 1024;

  function putMemCacheLru(cacheKey, entry) {
    if (!entry || !entry.data || entry.data.byteLength > 12 * 1024 * 1024) return;
    if (memSegmentCache.has(cacheKey)) {
      memSegmentBytes -= memSegmentCache.get(cacheKey).data.byteLength;
      memSegmentCache.delete(cacheKey);
    }
    memSegmentCache.set(cacheKey, entry);
    memSegmentBytes += entry.data.byteLength;
    while ((memSegmentBytes > MAX_MEM_SEG_BYTES || memSegmentCache.size > 24) && memSegmentCache.size > 0) {
      const oldestKey = memSegmentCache.keys().next().value;
      const old = memSegmentCache.get(oldestKey);
      memSegmentBytes -= (old && old.data ? old.data.byteLength : 0);
      memSegmentCache.delete(oldestKey);
    }
  }

  function getVideoFingerprint() {
    const u = new URL(win.location.href);
    if (/youtube\.com|youtu\.be/.test(u.hostname)) {
      return 'yt:' + (u.searchParams.get('v') || u.pathname);
    }
    return u.origin + u.pathname + (u.searchParams.get('id') || u.searchParams.get('v') || '');
  }

  function buildCanonicalKey(rawUrl, rangeHdr) {
    try {
      const u = new URL(rawUrl, win.location.href);
      const keep = ['itag', 'mime', 'range', 'sq', 'lmt', 'clen', 'seg', 'part', 'quality', 'id', 'docid'];
      const kept = new URLSearchParams();
      for (const k of keep) {
        const v = u.searchParams.get(k);
        if (v !== null) kept.set(k, v);
      }
      if (rangeHdr) kept.set('hdr_range', rangeHdr.replace(/\s+/g, ''));
      let hostKey = u.hostname.toLowerCase();
      if (hostKey.endsWith('.googlevideo.com')) hostKey = 'googlevideo.com';
      const qs = kept.toString();
      return u.protocol + '//' + hostKey + u.pathname + (qs ? '?' + qs : '');
    } catch (_) {
      return rangeHdr ? rawUrl + '#' + rangeHdr : rawUrl;
    }
  }

  function openVaultDB() {
    if (dbPromise) return dbPromise;
    dbPromise = new Promise((resolve) => {
      if (!win.indexedDB) return resolve(null);
      const req = win.indexedDB.open(DB_NAME, DB_VERSION);
      req.onupgradeneeded = (e) => {
        const db = e.target.result;
        if (!db.objectStoreNames.contains('segments')) {
          const s = db.createObjectStore('segments', { keyPath: 'cacheKey' });
          s.createIndex('savedAt', 'savedAt', { unique: false });
          s.createIndex('videoKey', 'videoKey', { unique: false });
        }
        if (!db.objectStoreNames.contains('clips')) {
          const c = db.createObjectStore('clips', { keyPath: 'id' });
          c.createIndex('createdAt', 'createdAt', { unique: false });
          c.createIndex('videoKey', 'videoKey', { unique: false });
        }
        // Every appended MSE payload is persisted incrementally. RAM trimming never deletes saved footage.
        if (!db.objectStoreNames.contains('clipParts')) {
          const p = db.createObjectStore('clipParts', { keyPath: 'id' });
          p.createIndex('clipId', 'clipId', { unique: false });
          p.createIndex('createdAt', 'createdAt', { unique: false });
        }
        // Large network resources are stored as indexed pieces rather than one huge ArrayBuffer.
        if (!db.objectStoreNames.contains('segmentParts')) {
          const p = db.createObjectStore('segmentParts', { keyPath: 'id' });
          p.createIndex('cacheKey', 'cacheKey', { unique: false });
          p.createIndex('partIndex', 'partIndex', { unique: false });
        }
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => resolve(null);
    });
    return dbPromise;
  }

  // Persistent clip storage is quota-driven, not capped by an arbitrary script byte limit.
  // The in-memory working set stays bounded separately to protect mobile playback stability.
  let clipWriteChain = Promise.resolve();
  let clipPartSequence = 0;
  let currentClipPersistedBytes = 0;
  let currentClipPersistedParts = 0;
  let clipPersistenceError = '';
  let storageQuotaInfo = { usage: 0, quota: 0, persisted: false, available: false };
  let globalVaultError = '';
  let globalVaultLastSync = 0;

  function persistClipPart(kind, mime, data) {
    if (!cfg.persistentCacheEnabled || !data || !data.byteLength) return;
    const clipId = currentClipId;
    const sequence = clipPartSequence++;
    const copy = data.slice();
    const createdAt = Date.now();
    const row = {
      id: clipId + '::part::' + String(sequence).padStart(12, '0'),
      clipId, sequence, kind, mime: mime || '', byteLength: copy.byteLength,
      data: copy, createdAt,
    };
    const meta = {
      id: clipId, videoKey: activeVideoKey, title: document.title || win.location.hostname,
      pageUrl: lastPageHref, siteKind: win.location.hostname, createdAt: clipCreatedAt,
      totalBytes: 0, partCount: 0, partsPersisted: true, drmDetected: Boolean(vault.drmDetected),
      vMime: vault.videoMime || '', muxedMime: vault.muxedMime || '',
      codecSummary: (safe(() => getFmp4Signature(vault.muxedInit || vault.videoInit || data), '') || '') + '|' + String(vault.muxedMime || vault.videoMime || mime || ''),
    };
    clipWriteChain = clipWriteChain.then(async () => {
      const db = await openVaultDB();
      if (!db || !db.objectStoreNames.contains('clipParts')) throw new Error('IndexedDB clipParts store unavailable');
      await new Promise((resolve, reject) => {
        const tx = db.transaction(['clipParts', 'clips'], 'readwrite');
        tx.objectStore('clipParts').put(row);
        const store = tx.objectStore('clips');
        const get = store.get(clipId);
        get.onsuccess = () => {
          const prior = get.result || meta;
          store.put({ ...meta, ...prior,
            title: prior.title || meta.title, pageUrl: prior.pageUrl || meta.pageUrl,
            siteKind: prior.siteKind || meta.siteKind, videoKey: prior.videoKey || meta.videoKey,
            createdAt: Math.min(prior.createdAt || meta.createdAt, meta.createdAt),
            totalBytes: (prior.totalBytes || 0) + copy.byteLength,
            partCount: (prior.partCount || 0) + 1,
            vMime: meta.vMime || prior.vMime || '', muxedMime: meta.muxedMime || prior.muxedMime || '',
            codecSummary: prior.codecSummary || meta.codecSummary || meta.vMime || meta.muxedMime || '',
            drmDetected: Boolean(prior.drmDetected || meta.drmDetected), partsPersisted: true,
          });
        };
        get.onerror = () => reject(get.error || new Error('Clip metadata read failed'));
        tx.oncomplete = resolve;
        tx.onerror = () => reject(tx.error || new Error('Persistent video part write failed'));
        tx.onabort = () => reject(tx.error || new Error('Persistent video part write aborted'));
      });
      // Count bytes only after the IndexedDB transaction has actually committed.
      currentClipPersistedBytes += copy.byteLength;
      currentClipPersistedParts++;
      clipPersistenceError = '';
      panelDirty = true;
    }).catch(err => {
      clipPersistenceError = err && err.message ? err.message : 'تعذر حفظ جزء في الذاكرة الدائمة';
      panelDirty = true;
    });
  }

  async function getClipPartRows(clipId) {
    const db = await openVaultDB();
    if (!db || !db.objectStoreNames.contains('clipParts')) return [];
    return new Promise(resolve => {
      try {
        const tx = db.transaction('clipParts', 'readonly');
        const req = tx.objectStore('clipParts').index('clipId').getAll(clipId);
        req.onsuccess = () => resolve(req.result || []);
        req.onerror = () => resolve([]);
      } catch (_) { resolve([]); }
    });
  }

  async function getAllClipPartRows() {
    const db = await openVaultDB();
    if (!db || !db.objectStoreNames.contains('clipParts')) return [];
    return new Promise(resolve => {
      try {
        const tx = db.transaction('clipParts', 'readonly');
        const req = tx.objectStore('clipParts').getAll();
        req.onsuccess = () => resolve(req.result || []);
        req.onerror = () => resolve([]);
      } catch (_) { resolve([]); }
    });
  }

  function hydrateClipFromParts(clip, rows) {
    const parts = (rows || []).filter(x => x.clipId === clip.id).sort((a, b) => a.sequence - b.sequence);
    if (!parts.length) return clip; // legacy records from V14.5/V14.6 contain arrays in clips store.
    const first = kind => parts.find(x => x.kind === kind);
    const collect = kind => parts.filter(x => x.kind === kind && x.data).map(x => x.data);
    const vi = first('video-init'), ai = first('audio-init'), mi = first('muxed-init');
    return {
      ...clip,
      vInit: vi ? vi.data : clip.vInit,
      vSegs: collect('video').length ? collect('video') : (clip.vSegs || []),
      aInit: ai ? ai.data : clip.aInit,
      aSegs: collect('audio').length ? collect('audio') : (clip.aSegs || []),
      muxedInit: mi ? mi.data : clip.muxedInit,
      muxedSegs: collect('muxed').length ? collect('muxed') : (clip.muxedSegs || []),
      totalBytes: parts.reduce((sum, x) => sum + (x.byteLength || 0), 0) || clip.totalBytes || 0,
      partCount: parts.length,
    };
  }

  async function getBrowserStorageInfo(requestPersist = false) {
    const storage = safe(() => win.navigator.storage, null);
    if (!storage) { storageQuotaInfo = { ...storageQuotaInfo, available: false }; return storageQuotaInfo; }
    try {
      if (requestPersist && typeof storage.persist === 'function') {
        const persisted = await storage.persist();
        storageQuotaInfo.persisted = Boolean(persisted);
      } else if (typeof storage.persisted === 'function') {
        storageQuotaInfo.persisted = Boolean(await storage.persisted());
      }
      if (typeof storage.estimate === 'function') {
        const est = await storage.estimate();
        storageQuotaInfo = { ...storageQuotaInfo, usage: Number(est.usage || 0), quota: Number(est.quota || 0), available: true };
      }
    } catch (_) { storageQuotaInfo.available = false; }
    return storageQuotaInfo;
  }

  async function requestPersistentStorage() {
    const info = await getBrowserStorageInfo(true);
    setStatus(info.persisted ? 'تم طلب وتفعيل التخزين الدائم من المتصفح.' : 'المتصفح لم يمنح ضمان التخزين الدائم؛ سيظل الحفظ خاضعًا لحصته المتاحة.');
    panelDirty = true;
    return info;
  }

  const SEGMENT_PERSIST_CHUNK_BYTES = 1024 * 1024;
  const SEGMENT_INLINE_MAX_BYTES = 4 * 1024 * 1024;

  async function deleteSegmentPartRows(db, cacheKey) {
    if (!db.objectStoreNames.contains('segmentParts')) return;
    await new Promise(resolve => {
      try {
        const tx = db.transaction('segmentParts', 'readwrite');
        const index = tx.objectStore('segmentParts').index('cacheKey');
        const req = index.openCursor(cacheKey);
        req.onsuccess = () => { const cursor = req.result; if (cursor) { cursor.delete(); cursor.continue(); } };
        tx.oncomplete = resolve; tx.onerror = resolve; tx.onabort = resolve;
      } catch (_) { resolve(); }
    });
  }

  async function writeSegmentPart(db, cacheKey, partIndex, bytes) {
    const copy = bytes.slice();
    await new Promise((resolve, reject) => {
      const tx = db.transaction('segmentParts', 'readwrite');
      tx.objectStore('segmentParts').put({
        id: cacheKey + '::part::' + String(partIndex).padStart(10, '0'),
        cacheKey, partIndex, byteLength: copy.byteLength, data: copy, savedAt: Date.now(),
      });
      tx.oncomplete = resolve;
      tx.onerror = () => reject(tx.error || new Error('تعذر حفظ جزء من المورد في الذاكرة'));
      tx.onabort = () => reject(tx.error || new Error('تم إلغاء حفظ جزء من المورد'));
    });
  }

  async function finalizeSegmentRecord(db, cacheKey, videoKey, mime, byteLength, chunkCount) {
    await new Promise((resolve, reject) => {
      const tx = db.transaction('segments', 'readwrite');
      tx.objectStore('segments').put({
        cacheKey, videoKey, mime: mime || 'application/octet-stream', byteLength,
        chunkCount, savedAt: Date.now(),
      });
      tx.oncomplete = resolve;
      tx.onerror = () => reject(tx.error || new Error('تعذر إغلاق سجل المورد المحفوظ'));
      tx.onabort = () => reject(tx.error || new Error('تم إلغاء سجل المورد المحفوظ'));
    });
  }

  async function idbPutSegment(cacheKey, videoKey, mime, data) {
    if (!cfg.persistentCacheEnabled || !data || !data.byteLength) return;
    const bytes = data instanceof Uint8Array ? data : toBytes(data);
    if (bytes.byteLength <= 12 * 1024 * 1024) putMemCacheLru(cacheKey, { data: bytes, mime: mime || 'application/octet-stream', savedAt: Date.now() });
    const db = await openVaultDB();
    if (!db) return;
    try {
      if (bytes.byteLength <= SEGMENT_INLINE_MAX_BYTES) {
        await deleteSegmentPartRows(db, cacheKey);
        await new Promise((resolve, reject) => {
          const tx = db.transaction('segments', 'readwrite');
          tx.objectStore('segments').put({ cacheKey, videoKey, mime: mime || 'application/octet-stream', byteLength: bytes.byteLength, data: bytes.slice(), savedAt: Date.now() });
          tx.oncomplete = resolve;
          tx.onerror = () => reject(tx.error || new Error('تعذر حفظ المورد في الذاكرة'));
          tx.onabort = () => reject(tx.error || new Error('تم إلغاء حفظ المورد'));
        });
        return;
      }
      if (!db.objectStoreNames.contains('segmentParts')) throw new Error('مخزن الأجزاء غير متاح؛ حدّث قاعدة البيانات');
      await deleteSegmentPartRows(db, cacheKey);
      let partIndex = 0;
      for (let offset = 0; offset < bytes.byteLength; offset += SEGMENT_PERSIST_CHUNK_BYTES) {
        await writeSegmentPart(db, cacheKey, partIndex++, bytes.subarray(offset, Math.min(bytes.byteLength, offset + SEGMENT_PERSIST_CHUNK_BYTES)));
      }
      await finalizeSegmentRecord(db, cacheKey, videoKey, mime, bytes.byteLength, partIndex);
    } catch (e) {
      clipPersistenceError = e && e.message ? e.message : 'تعذر حفظ المورد الكبير';
      throw e;
    }
  }

  async function idbPutSegmentStream(cacheKey, videoKey, mime, response) {
    if (!cfg.persistentCacheEnabled || !response || !response.body || !response.body.getReader) return false;
    const db = await openVaultDB();
    if (!db || !db.objectStoreNames.contains('segmentParts')) return false;
    await deleteSegmentPartRows(db, cacheKey);
    let reader, partIndex = 0, totalBytes = 0;
    try {
      reader = response.body.getReader();
      while (true) {
        const step = await reader.read();
        if (step.done) break;
        const value = toBytes(step.value);
        for (let offset = 0; offset < value.byteLength; offset += SEGMENT_PERSIST_CHUNK_BYTES) {
          const part = value.subarray(offset, Math.min(value.byteLength, offset + SEGMENT_PERSIST_CHUNK_BYTES));
          await writeSegmentPart(db, cacheKey, partIndex++, part);
          totalBytes += part.byteLength;
        }
      }
      if (!totalBytes) return false;
      await finalizeSegmentRecord(db, cacheKey, videoKey, mime, totalBytes, partIndex);
      return true;
    } catch (e) {
      safe(() => reader && reader.cancel());
      await deleteSegmentPartRows(db, cacheKey);
      clipPersistenceError = e && e.message ? e.message : 'تعذر حفظ تدفق المورد';
      return false;
    }
  }

  async function idbGetSegment(cacheKey) {
    if (!cfg.persistentCacheEnabled) return null;
    if (memSegmentCache.has(cacheKey)) return memSegmentCache.get(cacheKey);
    const db = await openVaultDB();
    if (!db) return null;
    const meta = await new Promise(resolve => {
      try {
        const tx = db.transaction('segments', 'readonly');
        const req = tx.objectStore('segments').get(cacheKey);
        req.onsuccess = () => resolve(req.result || null);
        req.onerror = () => resolve(null);
      } catch (_) { resolve(null); }
    });
    if (!meta) return null;
    if (meta.data) {
      const result = { ...meta, data: meta.data instanceof Uint8Array ? meta.data : toBytes(meta.data) };
      putMemCacheLru(cacheKey, result);
      return result;
    }
    if (!meta.chunkCount || !db.objectStoreNames.contains('segmentParts')) return null;
    const parts = await new Promise(resolve => {
      try {
        const tx = db.transaction('segmentParts', 'readonly');
        const req = tx.objectStore('segmentParts').index('cacheKey').getAll(cacheKey);
        req.onsuccess = () => resolve(req.result || []);
        req.onerror = () => resolve([]);
      } catch (_) { resolve([]); }
    });
    parts.sort((a, b) => a.partIndex - b.partIndex);
    if (parts.length !== meta.chunkCount) return null;
    const total = parts.reduce((sum, part) => sum + (part.byteLength || 0), 0);
    const data = new Uint8Array(total);
    let offset = 0;
    for (const part of parts) {
      const bytes = part.data instanceof Uint8Array ? part.data : toBytes(part.data);
      data.set(bytes, offset); offset += bytes.byteLength;
    }
    const result = { ...meta, data };
    if (data.byteLength <= 12 * 1024 * 1024) putMemCacheLru(cacheKey, result);
    return result;
  }

  function parseByteRangeHeader(rangeHdr, totalLen) {
    if (!rangeHdr) return null;
    const m = /bytes=(\d+)-(\d*)/i.exec(rangeHdr);
    if (!m) return null;
    const start = Number(m[1]);
    const end = m[2] ? Math.min(totalLen - 1, Number(m[2])) : totalLen - 1;
    if (!Number.isFinite(start) || start >= totalLen || end < start) return null;
    return { start, end };
  }

  async function lookupCachedMediaWithRange(rawUrl, rangeHdr) {
    const exactKey = buildCanonicalKey(rawUrl, rangeHdr);
    const exact = await idbGetSegment(exactKey);
    if (exact && exact.data && exact.data.byteLength) {
      return { data: exact.data, mime: exact.mime || 'video/mp4', status: rangeHdr ? 206 : 200, contentRange: null };
    }
    if (rangeHdr) {
      const fullKey = buildCanonicalKey(rawUrl, null);
      const full = await idbGetSegment(fullKey);
      if (full && full.data && full.data.byteLength) {
        const parsed = parseByteRangeHeader(rangeHdr, full.data.byteLength);
        if (parsed) {
          const sliced = full.data.slice(parsed.start, parsed.end + 1);
          return {
            data: sliced,
            mime: full.mime || 'video/mp4',
            status: 206,
            contentRange: 'bytes ' + parsed.start + '-' + parsed.end + '/' + full.data.byteLength,
          };
        }
      }
    }
    return null;
  }

  let activeVideoKey = getVideoFingerprint();
  let clipCreatedAt = Date.now();
  let currentClipId = activeVideoKey + '::' + clipCreatedAt;
  let lastPageHref = win.location.href;
  let saveClipTimer = null;
  let gmSyncPending = false;

  // Shared cross-site vault. Binary data is sharded into modest values so no single
  // userscript-manager record is enormous. There is no UVE 16 MB / 48 MB eviction cap.
  // Actual capacity is determined by the userscript manager's storage backend.
  const GM_SHARED_SCHEMA = 2;
  const GM_BINARY_SHARD_BYTES = 256 * 1024;
  const GM_INDEX_V2_KEY = GM_INDEX_KEY + '_V2';

  function stableKeyHash(value) {
    let h = 2166136261;
    const str = String(value || '');
    for (let i = 0; i < str.length; i++) { h ^= str.charCodeAt(i); h = Math.imul(h, 16777619); }
    return (h >>> 0).toString(36);
  }

  async function gmValueGet(key, fallback = '') {
    try {
      if (typeof GM_getValue === 'function') return await GM_getValue(key, fallback);
      if (typeof GM !== 'undefined' && GM && typeof GM.getValue === 'function') return await GM.getValue(key, fallback);
    } catch (e) { globalVaultError = e && e.message ? e.message : 'GM_getValue failed'; }
    return fallback;
  }

  async function gmValueSet(key, value) {
    if (typeof GM_setValue === 'function') return await GM_setValue(key, value);
    if (typeof GM !== 'undefined' && GM && typeof GM.setValue === 'function') return await GM.setValue(key, value);
    throw new Error('مدير السكريبت لا يوفر GM storage');
  }

  async function gmValueDelete(key) {
    try {
      if (typeof GM_deleteValue === 'function') return await GM_deleteValue(key);
      if (typeof GM !== 'undefined' && GM && typeof GM.deleteValue === 'function') return await GM.deleteValue(key);
    } catch (_) {}
  }

  async function readSharedIndex() {
    let raw = await gmValueGet(GM_INDEX_V2_KEY, '');
    if (!raw) raw = await gmValueGet(GM_INDEX_KEY, '');
    if (Array.isArray(raw)) return raw;
    if (raw && typeof raw === 'object') return raw.items || [];
    return safe(() => JSON.parse(raw || '[]'), []);
  }

  async function writeBinaryShards(rootKey, bytes) {
    if (!bytes || !bytes.byteLength) return [];
    const keys = [];
    try {
      for (let offset = 0, n = 0; offset < bytes.byteLength; offset += GM_BINARY_SHARD_BYTES, n++) {
        const key = rootKey + '::' + String(n).padStart(6, '0');
        const slice = bytes.subarray(offset, Math.min(bytes.byteLength, offset + GM_BINARY_SHARD_BYTES));
        await gmValueSet(key, bytesToBase64(slice));
        keys.push(key);
      }
      return keys;
    } catch (e) {
      // Do not leave orphaned cross-site shards when the userscript manager hits its own quota.
      for (const key of keys) await gmValueDelete(key);
      throw e;
    }
  }

  async function readBinaryShards(keys) {
    const parts = [];
    let total = 0;
    for (const key of keys || []) {
      const b64 = await gmValueGet(key, '');
      if (!b64) continue;
      const part = base64ToBytes(b64);
      parts.push(part); total += part.byteLength;
    }
    const out = new Uint8Array(total);
    let offset = 0;
    for (const part of parts) { out.set(part, offset); offset += part.byteLength; }
    return out;
  }

  async function getClipMetaById(clipId) {
    const db = await openVaultDB();
    if (!db) return null;
    return new Promise(resolve => {
      try {
        const tx = db.transaction('clips', 'readonly');
        const req = tx.objectStore('clips').get(clipId);
        req.onsuccess = () => resolve(req.result || null);
        req.onerror = () => resolve(null);
      } catch (_) { resolve(null); }
    });
  }

  async function getClipPartById(partId) {
    const db = await openVaultDB();
    if (!db) return null;
    return new Promise(resolve => {
      try {
        const tx = db.transaction('clipParts', 'readonly');
        const req = tx.objectStore('clipParts').get(partId);
        req.onsuccess = () => resolve(req.result || null);
        req.onerror = () => resolve(null);
      } catch (_) { resolve(null); }
    });
  }

  async function getClipPartIds(clipId) {
    const db = await openVaultDB();
    if (!db || !db.objectStoreNames.contains('clipParts')) return [];
    return new Promise(resolve => {
      try {
        const tx = db.transaction('clipParts', 'readonly');
        const req = tx.objectStore('clipParts').index('clipId').getAllKeys(clipId);
        req.onsuccess = () => resolve(req.result || []);
        req.onerror = () => resolve([]);
      } catch (_) { resolve([]); }
    });
  }

  async function getClipFirstInit(clipId) {
    const db = await openVaultDB();
    if (!db || !db.objectStoreNames.contains('clipParts')) return null;
    return new Promise(resolve => {
      try {
        const tx = db.transaction('clipParts', 'readonly');
        const req = tx.objectStore('clipParts').index('clipId').openCursor(clipId);
        req.onsuccess = () => {
          const cursor = req.result;
          if (!cursor) { resolve(null); return; }
          const row = cursor.value;
          if (/-init$/.test(row.kind) && row.data) { resolve(row); return; }
          cursor.continue();
        };
        req.onerror = () => resolve(null);
      } catch (_) { resolve(null); }
    });
  }

  async function syncClipFromIDBToGlobal(clipId) {
    if (!cfg.crossSiteGmSync) return false;
    await clipWriteChain;
    const meta = await getClipMetaById(clipId);
    if (!meta) return false;
    const partIds = await getClipPartIds(clipId);
    if (!partIds.length) return syncClipToGlobalGmHub(meta);
    const rootKey = GM_CLIP_PREFIX + stableKeyHash(meta.id);
    const metaKey = rootKey + '::meta';
    const parts = [];
    const chunkKeys = [];
    let codecSummary = 'unknown';
    let metaCommitted = false;
    try {
      const priorRaw = await gmValueGet(metaKey, '');
      const prior = safe(() => JSON.parse(priorRaw || 'null'), null);
      for (const partId of partIds) {
        const row = await getClipPartById(partId);
        if (!row || !row.data || !row.data.byteLength) continue;
        if (codecSummary === 'unknown' && /-init$/.test(row.kind)) {
          const sig = getFmp4Signature(row.data);
          if (sig && sig !== 'unknown' && sig !== '') codecSummary = sig;
        }
        const shardKeys = await writeBinaryShards(rootKey + '::part::' + String(row.sequence).padStart(12, '0'), row.data);
        chunkKeys.push(...shardKeys);
        parts.push({ sequence: row.sequence, kind: row.kind, mime: row.mime || '', byteLength: row.byteLength, keys: shardKeys });
      }
      const shared = {
        schema: GM_SHARED_SCHEMA, id: meta.id, videoKey: meta.videoKey,
        title: meta.title, pageUrl: meta.pageUrl, siteKind: meta.siteKind,
        codecSummary: codecSummary === 'unknown' ? (meta.codecSummary || meta.vMime || meta.muxedMime || codecSummary) : codecSummary,
        vMime: meta.vMime || '', muxedMime: meta.muxedMime || '',
        createdAt: meta.createdAt || Date.now(), totalBytes: meta.totalBytes || 0,
        drmDetected: Boolean(meta.drmDetected), parts, updatedAt: Date.now(),
      };
      await gmValueSet(metaKey, JSON.stringify(shared));
      metaCommitted = true;
      const idx = await readSharedIndex();
      const filtered = (Array.isArray(idx) ? idx : []).filter(x => x.id !== meta.id);
      filtered.push({ id: meta.id, site: shared.siteKind, title: shared.title, bytes: shared.totalBytes,
        codecSummary, metaKey, updatedAt: shared.updatedAt, schema: GM_SHARED_SCHEMA, status: 'shared' });
      await gmValueSet(GM_INDEX_V2_KEY, JSON.stringify(filtered));
      if (prior) {
        const oldKeys = Array.isArray(prior.chunkKeys) ? prior.chunkKeys : (Array.isArray(prior.parts) ? prior.parts.flatMap(part => part.keys || []) : []);
        const keep = new Set(chunkKeys);
        for (const oldKey of oldKeys) if (!keep.has(oldKey)) await gmValueDelete(oldKey);
      }
      globalVaultError = '';
      globalVaultLastSync = Date.now();
      return true;
    } catch (e) {
      if (!metaCommitted) for (const key of chunkKeys) await gmValueDelete(key);
      globalVaultError = e && e.message ? e.message : 'تعذر مزامنة الجلسة إلى المخزن المشترك';
      return false;
    }
  }

  async function getAllPersistedClipMeta() {
    const db = await openVaultDB();
    if (!db) return [];
    return new Promise(resolve => {
      const out = [];
      try {
        const tx = db.transaction('clips', 'readonly');
        const req = tx.objectStore('clips').openCursor();
        req.onsuccess = () => {
          const cursor = req.result;
          if (!cursor) { out.sort((a, b) => a.createdAt - b.createdAt); resolve(out); return; }
          const c = cursor.value || {};
          out.push({
            id: c.id, videoKey: c.videoKey, title: c.title, pageUrl: c.pageUrl,
            siteKind: c.siteKind, createdAt: c.createdAt, totalBytes: c.totalBytes || 0,
            partCount: c.partCount || 0, partsPersisted: Boolean(c.partsPersisted),
            codecSummary: c.codecSummary || safe(() => getFmp4Signature(c.muxedInit || c.vInit || c.aInit), '') || c.vMime || c.muxedMime || '', vMime: c.vMime || '', muxedMime: c.muxedMime || '',
            drmDetected: Boolean(c.drmDetected),
          });
          cursor.continue();
        };
        req.onerror = () => resolve(out);
      } catch (_) { resolve(out); }
    });
  }

  async function syncClipToGlobalGmHub(record) {
    if (!cfg.crossSiteGmSync || (!GM_setValue && !(typeof GM !== 'undefined' && GM && GM.setValue)) || (!GM_getValue && !(typeof GM !== 'undefined' && GM && GM.getValue))) return false;
    if (!record) return false;
    const rootKey = GM_CLIP_PREFIX + stableKeyHash(record.id);
    const metaKey = rootKey + '::meta';
    const chunkKeys = [];
    let metaCommitted = false;
    const putField = async (field, bytes) => {
      if (!bytes || !bytes.byteLength) return null;
      const keys = await writeBinaryShards(rootKey + '::' + field, bytes);
      chunkKeys.push(...keys);
      return { keys, byteLength: bytes.byteLength };
    };
    const putList = async (field, list) => {
      const out = [];
      for (let i = 0; i < (list || []).length; i++) {
        const desc = await putField(field + '::' + String(i).padStart(6, '0'), list[i]);
        if (desc) out.push(desc);
      }
      return out;
    };
    try {
      const priorRaw = await gmValueGet(metaKey, '');
      const prior = safe(() => JSON.parse(priorRaw || 'null'), null);
      const fields = {
        vInit: await putField('vInit', record.vInit),
        vSegs: await putList('vSegs', record.vSegs),
        aInit: await putField('aInit', record.aInit),
        aSegs: await putList('aSegs', record.aSegs),
        muxedInit: await putField('muxedInit', record.muxedInit),
        muxedSegs: await putList('muxedSegs', record.muxedSegs),
      };
      const meta = {
        schema: GM_SHARED_SCHEMA, id: record.id, videoKey: record.videoKey,
        title: record.title, pageUrl: record.pageUrl, siteKind: record.siteKind || win.location.hostname,
        codecSummary: getFmp4Signature(record.muxedInit || record.vInit) || record.codecSummary || record.muxedMime || record.vMime || 'unknown',
        vMime: record.vMime || '', muxedMime: record.muxedMime || '',
        createdAt: record.createdAt || Date.now(), totalBytes: record.totalBytes || 0,
        drmDetected: Boolean(record.drmDetected), fields, chunkKeys, updatedAt: Date.now(),
      };
      await gmValueSet(metaKey, JSON.stringify(meta));
      metaCommitted = true;
      const idx = await readSharedIndex();
      const filtered = (Array.isArray(idx) ? idx : []).filter(x => x.id !== record.id);
      filtered.push({ id: record.id, site: meta.siteKind, title: meta.title, bytes: meta.totalBytes,
        codecSummary: meta.codecSummary, metaKey, chunkKeys, updatedAt: meta.updatedAt, schema: GM_SHARED_SCHEMA, status: 'shared' });
      await gmValueSet(GM_INDEX_V2_KEY, JSON.stringify(filtered));
      // Remove stale shards only after the new metadata and index are committed.
      if (prior && Array.isArray(prior.chunkKeys)) {
        const keep = new Set(chunkKeys);
        for (const oldKey of prior.chunkKeys) if (!keep.has(oldKey)) await gmValueDelete(oldKey);
      }
      globalVaultError = '';
      globalVaultLastSync = Date.now();
      return true;
    } catch (e) {
      if (!metaCommitted) for (const key of chunkKeys) await gmValueDelete(key);
      globalVaultError = e && e.message ? e.message : 'تعذر حفظ نسخة المشاركة؛ الحفظ المحلي لم يتأثر';
      return false;
    }
  }

  async function loadAllGlobalGmClips(codecFilter = "") {
    const idx = await readSharedIndex();
    const out = [];
    for (const entry of (Array.isArray(idx) ? idx : [])) {
      try {
        if (entry.metaKey) {
          const raw = await gmValueGet(entry.metaKey, '');
          const meta = JSON.parse(raw || 'null');
          if (!meta || meta.schema !== GM_SHARED_SCHEMA) continue;
          if (codecFilter && codecFamilyFromMetadata({ ...entry, ...meta }) !== codecFilter) continue;
          if (Array.isArray(meta.parts)) {
            const clip = { id: meta.id, videoKey: meta.videoKey, title: meta.title, pageUrl: meta.pageUrl,
              siteKind: meta.siteKind, codecSummary: meta.codecSummary || 'unknown',
              vMime: meta.vMime || '', muxedMime: meta.muxedMime || '', createdAt: meta.createdAt || Date.now(),
              totalBytes: meta.totalBytes || 0, drmDetected: Boolean(meta.drmDetected),
              vInit: null, vSegs: [], aInit: null, aSegs: [], muxedInit: null, muxedSegs: [] };
            for (const part of meta.parts.sort((a, b) => a.sequence - b.sequence)) {
              const bytes = await readBinaryShards(part.keys || []);
              if (!bytes.byteLength) continue;
              if (part.kind === 'video-init') clip.vInit = bytes;
              else if (part.kind === 'audio-init') clip.aInit = bytes;
              else if (part.kind === 'muxed-init') clip.muxedInit = bytes;
              else if (part.kind === 'video') clip.vSegs.push(bytes);
              else if (part.kind === 'audio') clip.aSegs.push(bytes);
              else if (part.kind === 'muxed') clip.muxedSegs.push(bytes);
            }
            out.push(clip);
            continue;
          }
          const getOne = async d => d && d.keys ? readBinaryShards(d.keys) : null;
          const getMany = async list => Promise.all((list || []).map(getOne));
          out.push({
            id: meta.id, videoKey: meta.videoKey, title: meta.title, pageUrl: meta.pageUrl,
            siteKind: meta.siteKind, codecSummary: meta.codecSummary || 'unknown',
            vMime: meta.vMime || '', muxedMime: meta.muxedMime || '',
            createdAt: meta.createdAt || Date.now(), totalBytes: meta.totalBytes || 0,
            drmDetected: Boolean(meta.drmDetected),
            vInit: await getOne(meta.fields && meta.fields.vInit), vSegs: await getMany(meta.fields && meta.fields.vSegs),
            aInit: await getOne(meta.fields && meta.fields.aInit), aSegs: await getMany(meta.fields && meta.fields.aSegs),
            muxedInit: await getOne(meta.fields && meta.fields.muxedInit), muxedSegs: await getMany(meta.fields && meta.fields.muxedSegs),
          });
          continue;
        }
        // Read legacy V14.6 single-value records without losing already-saved users' data.
        const legacyKey = entry.gmKey;
        const oldRaw = legacyKey ? await gmValueGet(legacyKey, '') : '';
        if (!oldRaw) continue;
        const parsed = typeof oldRaw === 'string' ? JSON.parse(oldRaw) : oldRaw;
        if (!parsed || (codecFilter && codecFamilyFromMetadata(parsed) !== codecFilter)) continue;
        out.push({
          id: parsed.id, videoKey: parsed.videoKey, title: parsed.title, pageUrl: parsed.pageUrl,
          siteKind: parsed.siteKind || entry.site, codecSummary: parsed.codecSummary || 'fMP4',
          vMime: parsed.vMime || '', muxedMime: parsed.muxedMime || '',
          createdAt: parsed.createdAt || Date.now(), totalBytes: parsed.totalBytes || 0,
          drmDetected: Boolean(parsed.drmDetected),
          vInit: parsed.vInit ? base64ToBytes(parsed.vInit) : null,
          vSegs: (parsed.vSegs || []).map(base64ToBytes),
          aInit: parsed.aInit ? base64ToBytes(parsed.aInit) : null,
          aSegs: (parsed.aSegs || []).map(base64ToBytes),
          muxedInit: parsed.muxedInit ? base64ToBytes(parsed.muxedInit) : null,
          muxedSegs: (parsed.muxedSegs || []).map(base64ToBytes),
        });
      } catch (e) { globalVaultError = e && e.message ? e.message : 'تعذر قراءة جزء من الذاكرة المشتركة'; }
    }
    return out.sort((a, b) => a.createdAt - b.createdAt);
  }

  async function syncAllLocalClipsToGlobal() {
    setStatus('جاري مزامنة الجلسات المحفوظة في هذا الموقع إلى الذاكرة المشتركة...');
    const clips = await getAllPersistedClipMeta();
    let ok = 0, failed = 0;
    for (const clip of clips) {
      const saved = await syncClipFromIDBToGlobal(clip.id);
      if (saved) ok++; else failed++;
    }
    setStatus('اكتملت المزامنة: ' + ok + ' فيديو/جلسة تمت مشاركتها' + (failed ? '، وتعذر ' + failed + ' بسبب قيود مدير التخزين أو الصلاحيات' : '') + '.');
    panelDirty = true;
    return { ok, failed };
  }

  async function pushGlobalClipsToStudioIfOpen() {
    if (!document.documentElement || document.documentElement.dataset.uveStudio !== 'true') return;
    const gmClips = await loadAllGlobalGmClips();
    if (!gmClips.length) return;
    win.postMessage({
      type: 'UVE_V14_SYNC_CLIPS',
      clips: gmClips.map(c => ({
        ...c,
        videoInit: c.vInit, videoSegs: c.vSegs, audioInit: c.aInit, audioSegs: c.aSegs,
        updatedAt: Date.now(),
        durationWatchedSec: Math.max(2, (c.vSegs.length + c.muxedSegs.length) * 2),
        drmDetected: false,
      })),
    }, '*');
  }

  win.addEventListener('message', (ev) => {
    if (ev && ev.data && ev.data.type === 'UVE_V14_REQUEST_SYNC') pushGlobalClipsToStudioIfOpen();
  });

  function scheduleClipFlush() {
    gmSyncPending = true;
    if (!cfg.persistentCacheEnabled || saveClipTimer) return;
    saveClipTimer = setTimeout(() => {
      saveClipTimer = null;
      flushCurrentClipToIDB(false);
    }, 3500);
  }

  async function flushCurrentClipToIDB(syncGmToo = false) {
    if (!cfg.persistentCacheEnabled) return null;
    await clipWriteChain;
    const totalSegs = vault.videoChunks.length + vault.audioChunks.length + vault.muxedChunks.length;
    if (!totalSegs && !currentClipPersistedBytes) return null;
    const db = await openVaultDB();
    if (!db) return null;
    const record = {
      id: currentClipId, videoKey: activeVideoKey,
      title: document.title || win.location.hostname, pageUrl: lastPageHref,
      siteKind: win.location.hostname, createdAt: clipCreatedAt,
      totalBytes: Math.max(currentClipPersistedBytes, vault.totalBytes),
      vInit: null, vMime: vault.videoMime || '', vSegs: [],
      aInit: null, aSegs: [], muxedInit: null, muxedMime: vault.muxedMime || '', muxedSegs: [],
      partCount: currentClipPersistedParts, partsPersisted: true, drmDetected: vault.drmDetected,
      codecSummary: (safe(() => getFmp4Signature(vault.muxedInit || vault.videoInit || vault.audioInit), '') || '') + '|' + String(vault.muxedMime || vault.videoMime || ''),
    };
    await new Promise((resolve, reject) => {
      const tx = db.transaction('clips', 'readwrite');
      const store = tx.objectStore('clips');
      const get = store.get(currentClipId);
      get.onsuccess = () => {
        const prior = get.result || {};
        store.put({ ...record, ...prior,
          title: prior.title || record.title, pageUrl: prior.pageUrl || record.pageUrl,
          totalBytes: Math.max(prior.totalBytes || 0, record.totalBytes),
          partCount: Math.max(prior.partCount || 0, record.partCount),
          partsPersisted: Boolean(prior.partsPersisted || record.partsPersisted),
          drmDetected: Boolean(prior.drmDetected || record.drmDetected),
        });
      };
      get.onerror = () => reject(get.error || new Error('Clip metadata read failed'));
      tx.oncomplete = resolve;
      tx.onerror = () => reject(tx.error || new Error('Clip metadata save failed'));
      tx.onabort = () => reject(tx.error || new Error('Clip metadata save aborted'));
    });
    if (syncGmToo && gmSyncPending) {
      gmSyncPending = false;
      await syncClipFromIDBToGlobal(currentClipId);
    }
    await refreshIDBStats();
    return record;
  }

  win.addEventListener('pagehide', () => { flushCurrentClipToIDB(true); }, true);

  async function handleSpaNavigationIfChanged() {
    if (win.location.href === lastPageHref) return;
    await flushCurrentClipToIDB(true);
    lastPageHref = win.location.href;
    activeVideoKey = getVideoFingerprint();
    clipCreatedAt = Date.now();
    currentClipId = activeVideoKey + '::' + clipCreatedAt;
    clipPartSequence = 0; currentClipPersistedBytes = 0; currentClipPersistedParts = 0; clipPersistenceError = '';
    vault.videoInit = null; vault.videoChunks = [];
    vault.audioInit = null; vault.audioChunks = [];
    vault.muxedInit = null; vault.muxedChunks = [];
    vault.totalBytes = 0; vault.drmDetected = false;
    signedYtTracks.clear();
    ytPlayerFormats = null;
    triggerSeekReset();
    memSegmentCache.clear();
    memSegmentBytes = 0;
  }

  win.addEventListener('yt-navigate-finish', () => { handleSpaNavigationIfChanged(); }, true);
  win.addEventListener('popstate', () => { handleSpaNavigationIfChanged(); }, true);

  async function getAllPersistedClips() {
    const db = await openVaultDB();
    if (!db) return [];
    await clipWriteChain;
    const clips = await new Promise(resolve => {
      const tx = db.transaction('clips', 'readonly');
      const req = tx.objectStore('clips').getAll();
      req.onsuccess = () => resolve(req.result || []);
      req.onerror = () => resolve([]);
    });
    const rows = await getAllClipPartRows();
    const byId = new Map();
    for (const row of rows) {
      if (!byId.has(row.clipId)) byId.set(row.clipId, []);
      byId.get(row.clipId).push(row);
    }
    return clips.map(c => hydrateClipFromParts(c, byId.get(c.id) || []))
      .sort((a, b) => a.createdAt - b.createdAt);
  }

  async function refreshIDBStats() {
    const db = await openVaultDB();
    if (!db) return;
    const summary = await new Promise(resolve => {
      let count = 0, bytes = 0;
      try {
        const tx = db.transaction('clips', 'readonly');
        const req = tx.objectStore('clips').openCursor();
        req.onsuccess = () => {
          const cursor = req.result;
          if (!cursor) { resolve({ count, bytes }); return; }
          count++;
          bytes += Number(cursor.value && cursor.value.totalBytes || 0);
          cursor.continue();
        };
        req.onerror = () => resolve({ count, bytes });
      } catch (_) { resolve({ count, bytes }); }
    });
    persistedClipsCount = summary.count;
    persistedBytesTotal = summary.bytes;
    // No application retention cap: browser-managed quota is the sole limit.
    // Older releases used 4 GB or custom caps; this version does not auto-delete saved footage.
    await getBrowserStorageInfo(false);
  }

  async function clearPersistentVault() {
    // Drain queued clip writes before clearing, so they cannot resurrect deleted records.
    try { await clipWriteChain; } catch (_) {}
    if (dlDownloading) cancelActiveDownload();
    vault.videoInit = null; vault.videoChunks = [];
    vault.audioInit = null; vault.audioChunks = [];
    vault.muxedInit = null; vault.muxedChunks = []; vault.totalBytes = 0;
    memSegmentCache.clear(); memSegmentBytes = 0;
    const db = await openVaultDB();
    if (db) {
      await new Promise(resolve => {
        try {
          const names = ['clips', 'segments'];
          if (db.objectStoreNames.contains('clipParts')) names.push('clipParts');
          if (db.objectStoreNames.contains('segmentParts')) names.push('segmentParts');
          const tx = db.transaction(names, 'readwrite');
          for (const name of names) tx.objectStore(name).clear();
          tx.oncomplete = resolve; tx.onerror = resolve; tx.onabort = resolve;
        } catch (_) { resolve(); }
      });
    }
    const idxV2 = await readSharedIndex();
    for (const item of (Array.isArray(idxV2) ? idxV2 : [])) {
      if (item.metaKey) {
        const rawMeta = await gmValueGet(item.metaKey, '');
        const meta = safe(() => JSON.parse(rawMeta || 'null'), null);
        await gmValueDelete(item.metaKey);
        const keys = (item.chunkKeys || []).concat(meta && Array.isArray(meta.chunkKeys) ? meta.chunkKeys : []);
        if (meta && Array.isArray(meta.parts)) for (const part of meta.parts) keys.push(...(part.keys || []));
        if (meta && meta.fields) {
          for (const field of Object.values(meta.fields)) {
            if (field && Array.isArray(field.keys)) keys.push(...field.keys);
            if (Array.isArray(field)) for (const descriptor of field) if (descriptor && Array.isArray(descriptor.keys)) keys.push(...descriptor.keys);
          }
        }
        for (const key of new Set(keys)) await gmValueDelete(key);
      }
      if (item.gmKey) await gmValueDelete(item.gmKey);
    }
    const legacyIdx = await gmValueGet(GM_INDEX_KEY, '[]');
    const legacyItems = Array.isArray(legacyIdx) ? legacyIdx : safe(() => JSON.parse(legacyIdx || '[]'), []);
    for (const item of (Array.isArray(legacyItems) ? legacyItems : [])) if (item.gmKey) await gmValueDelete(item.gmKey);
    await gmValueSet(GM_INDEX_V2_KEY, '[]');
    await gmValueSet(GM_INDEX_KEY, '[]');
    clipPartSequence = 0; currentClipPersistedBytes = 0; currentClipPersistedParts = 0;
    clipPersistenceError = ''; globalVaultError = ''; globalVaultLastSync = 0;
    clipCreatedAt = Date.now(); currentClipId = activeVideoKey + '::' + clipCreatedAt;
    persistedBytesTotal = 0; persistedClipsCount = 0;
    await refreshIDBStats();
    panelDirty = true;
    setStatus('تم مسح الذاكرة المحلية والمشتركة. سيبدأ حفظ الجلسات الجديدة من الآن.');
    refreshUI();
  }

  openVaultDB().then(async (db) => {
    if (!db) return;
    await refreshIDBStats();
    pushGlobalClipsToStudioIfOpen();
  });

  // =========================================================================
  // 3. AV1 & AUDIO CODEC MODE + WORKER-TO-MAIN-THREAD MSE BRIDGE
  // =========================================================================
  if (cfg.forceMainThreadMse && win.MediaSource && 'canConstructInDedicatedWorker' in win.MediaSource) {
    safe(() => {
      Object.defineProperty(win.MediaSource, 'canConstructInDedicatedWorker', {
        configurable: true,
        get: () => false,
      });
    });
  }

  const nativeCanPlayType = win.HTMLMediaElement.prototype.canPlayType;
  const nativeMsIsSupported = win.MediaSource && win.MediaSource.isTypeSupported;
  const nativeMmsIsSupported = win.ManagedMediaSource && win.ManagedMediaSource.isTypeSupported;
  const nativeDecodingInfo = win.navigator.mediaCapabilities && win.navigator.mediaCapabilities.decodingInfo
    ? win.navigator.mediaCapabilities.decodingInfo.bind(win.navigator.mediaCapabilities)
    : null;

  const nativeAv1Supported = safe(() => {
    const v = document.createElement('video');
    const res = nativeCanPlayType.call(v, 'video/mp4; codecs="av01.0.05M.08"');
    return res === 'probably' || res === 'maybe';
  }, false);

  function isAudioMime(mime) {
    return /^audio\//i.test(mime || '') || (/codecs=["']?[^"']*(mp4a|opus|vorbis|flac|ac-3|ec-3)/i.test(mime || '') && !/av01|avc1|vp0?9|vp8|hvc1/i.test(mime || ''));
  }
  function isVideoMime(mime) {
    return /^video\//i.test(mime || '') && !isAudioMime(mime);
  }
  function isAv1Mime(mime) { return /av01/i.test(mime || ''); }
  function isCompetingVideoMime(mime) { return /avc1|avc3|vp0?9|vp8|hvc1|hev1/i.test(mime || ''); }
  function isOpusWebmAudio(mime) { return /audio\/webm|opus|vorbis/i.test(mime || ''); }

  win.HTMLMediaElement.prototype.canPlayType = function(type) {
    if (cfg.av1Mode === 'force' && isVideoMime(type) && !isAv1Mime(type) && isCompetingVideoMime(type)) return '';
    return nativeCanPlayType.call(this, type);
  };
  if (win.MediaSource && nativeMsIsSupported) {
    win.MediaSource.isTypeSupported = function(type) {
      if (cfg.av1Mode === 'force' && isVideoMime(type) && !isAv1Mime(type) && isCompetingVideoMime(type)) return false;
      return nativeMsIsSupported.call(this, type);
    };
  }
  if (win.ManagedMediaSource && nativeMmsIsSupported) {
    win.ManagedMediaSource.isTypeSupported = function(type) {
      if (cfg.av1Mode === 'force' && isVideoMime(type) && !isAv1Mime(type) && isCompetingVideoMime(type)) return false;
      return nativeMmsIsSupported.call(this, type);
    };
  }
  if (nativeDecodingInfo) {
    win.navigator.mediaCapabilities.decodingInfo = async function(mc) {
      const res = await nativeDecodingInfo(mc);
      const vct = mc && mc.video && mc.video.contentType ? mc.video.contentType : '';
      const act = mc && mc.audio && mc.audio.contentType ? mc.audio.contentType : '';
      let next = { ...res };
      if (vct && cfg.av1Mode !== 'off') {
        if (isAv1Mime(vct) && (nativeAv1Supported || cfg.av1Mode === 'force')) {
          next = { ...next, supported: true, smooth: true, powerEfficient: true };
        } else if (isCompetingVideoMime(vct)) {
          if (cfg.av1Mode === 'force') next = { ...next, supported: false, smooth: false, powerEfficient: false };
          else if (cfg.av1Mode === 'prefer' && nativeAv1Supported) next = { ...next, smooth: false, powerEfficient: false };
        }
      }
      if (act && cfg.audioCodecMode === 'aac-compat') {
        if (/mp4a/i.test(act)) next = { ...next, supported: true, smooth: true, powerEfficient: true };
        else if (isOpusWebmAudio(act)) next = { ...next, smooth: false, powerEfficient: false };
      }
      return next;
    };
  }

  // =========================================================================
  // 4. NON-DEADLOCKING ADAPTIVE BUFFER + ZERO-LAG DOM SCANNER
  // =========================================================================
  const states = new WeakMap();
  const sourceURLs = new WeakMap();
  const sourceBuffers = new Set();
  const mediaSources = new Set();
  const videos = new Set();
  const hookedVideos = new WeakSet();
  const observedRoots = new WeakSet();
  const closedShadowRoots = new Set();

  const vault = {
    videoInit: null, videoMime: '', videoChunks: [],
    audioInit: null, audioMime: '', audioChunks: [],
    muxedInit: null, muxedMime: '', muxedChunks: [],
    totalBytes: 0, drmDetected: false,
  };

  let activeVideo = null;
  let blocked = 0, passed = 0, errors = 0, bypass = 0, queueCount = 0, appendedBytes = 0;
  let linked = false, draining = false;
  let smartPhase = 'seek';
  let stabilizedSinceMs = Date.now();
  let lastVideoTime = 0;
  let secondsUntilSteady = cfg.stabilizeDelaySeconds;
  let detectedAdapterNames = [];
  let panelDirty = true;

  // Sniffed HLS/DASH/MP4 streams + Live Signed YouTube adaptive tracks
  const detectedStreams = new Map();
  const signedYtTracks = new Map(); // key = itag -> { itag, kind: 'video'|'audio', mime, baseUrl, clen }
  let ytPlayerFormats = null;

  function getEffectiveTarget() {
    if (!cfg.engineEnabled) { smartPhase = 'disabled'; return 0; }
    const delayMs = Math.max(1, Number(cfg.stabilizeDelaySeconds) || 50) * 1000;
    const elapsed = Math.max(0, Date.now() - stabilizedSinceMs);
    if (elapsed >= delayMs) {
      smartPhase = 'steady';
      secondsUntilSteady = 0;
      return Math.max(0.5, Number(cfg.steadyTargetSeconds) || 3);
    }
    smartPhase = 'seek';
    secondsUntilSteady = Math.ceil((delayMs - elapsed) / 1000);
    return Math.max(0.5, Number(cfg.seekTargetSeconds) || 2);
  }

  function triggerSeekReset() {
    stabilizedSinceMs = Date.now();
    smartPhase = 'seek';
  }

  function isAnyBufferHeld() {
    for (const sb of sourceBuffers) {
      const st = states.get(sb);
      if (st && st.held) return true;
    }
    return false;
  }

  function registerDirectSrcIfPresent(v) {
    const src = safe(() => v.currentSrc || v.src, '');
    if (!src || src.startsWith('blob:')) return;
    if (/\.m3u8(\?|$)/i.test(src)) {
      if (!detectedStreams.has(src)) { detectedStreams.set(src, { kind: 'hls-media', url: src, label: 'HTML5 HLS Stream' }); panelDirty = true; }
    } else if (/\.mpd(\?|$)/i.test(src)) {
      if (!detectedStreams.has(src)) { detectedStreams.set(src, { kind: 'dash', url: src, label: 'HTML5 DASH Stream' }); panelDirty = true; }
    } else if (/^https?:\/\//i.test(src) && !/youtube\.com|youtu\.be/.test(win.location.hostname)) {
      if (!detectedStreams.has(src)) { detectedStreams.set(src, { kind: 'mp4', url: src, label: 'Direct Video Source' }); panelDirty = true; }
    }
  }

  function attachVideoListeners(v) {
    if (!v || hookedVideos.has(v)) return;
    hookedVideos.add(v);
    videos.add(v);
    registerDirectSrcIfPresent(v);
    if (cfg.engineEnabled && v.preload !== 'none') {
      safe(() => { if (!v.src || !v.src.startsWith('blob:')) v.preload = 'metadata'; });
    }
    v.addEventListener('seeking', () => { triggerSeekReset(); }, true);
    v.addEventListener('seeked', () => { triggerSeekReset(); processQueue(); }, true);
    v.addEventListener('timeupdate', () => { if (queueCount > 0) processQueue(); }, true);
    v.addEventListener('waiting', () => { flushIfStarving(); }, true);
    v.addEventListener('stalled', () => { flushIfStarving(); }, true);
    v.addEventListener('ratechange', () => { if (queueCount > 0) processQueue(); }, true);
    v.addEventListener('loadedmetadata', () => registerDirectSrcIfPresent(v), true);
  }

  const origMediaPlay = win.HTMLMediaElement.prototype.play;
  win.HTMLMediaElement.prototype.play = function() {
    if (this && this.tagName === 'VIDEO') attachVideoListeners(this);
    return origMediaPlay.apply(this, arguments);
  };
  const origMediaLoad = win.HTMLMediaElement.prototype.load;
  win.HTMLMediaElement.prototype.load = function() {
    if (this && this.tagName === 'VIDEO') attachVideoListeners(this);
    return origMediaLoad.apply(this, arguments);
  };

  // One adapter registry serves discovery, buffer tuning, codec/quality inspection,
  // external-player routing, and download analysis. Unknown players fall back to DOM,
  // resource timing, manifest, and script-config adapters below.
  const UVE_PLAYER_ADAPTERS = [
    {
      id: 'hls.js', label: 'HLS.js',
      detect: () => [...new Set([activeVideo && activeVideo.hls, win.hls, win.hlsPlayer, win.hlsInstance, win.player && win.player.hls, win.player && win.player.core && win.player.core.getCurrentPlayback && safe(() => win.player.core.getCurrentPlayback()._hls, null)].filter(Boolean))],
      sources: p => [safe(() => p.url, ''), safe(() => p.levels, null), safe(() => p.audioTracks, null)],
      buffer: (p, seconds) => { if (p.config && seconds > 0) { p.config.maxBufferLength = Math.max(1, seconds); p.config.maxMaxBufferLength = Math.max(2, seconds + 1); p.config.backBufferLength = Math.max(30, seconds * 10); } },
      qualities: p => safe(() => p.levels, []),
    },
    {
      id: 'dash.js', label: 'DASH.js',
      detect: () => { const a = safe(() => win.dashjs && win.dashjs.MediaPlayer && win.dashjs.MediaPlayer().getInstance(), null); return [...new Set([a, win.dashPlayer, win.dashjsPlayer, win.player && win.player.dash].filter(Boolean))]; },
      sources: p => [safe(() => p.getSource(), ''), safe(() => p.getBitrateInfoListFor('video'), null), safe(() => p.getTracksFor('video'), null)],
      buffer: (p, seconds) => { if (seconds > 0 && typeof p.updateSettings === 'function') p.updateSettings({ streaming: { buffer: { bufferTimeDefault: seconds, bufferTimeAtTopQuality: seconds, bufferTimeAtTopQualityLongForm: seconds + 1, bufferToKeep: Math.max(1, seconds) } } }); },
      qualities: p => safe(() => p.getBitrateInfoListFor('video'), []),
    },
    {
      id: 'shaka', label: 'Shaka Player',
      detect: () => safe(() => win.shaka && win.shaka.Player && win.shaka.Player.getAllPlayers ? win.shaka.Player.getAllPlayers() : [], []),
      sources: p => [safe(() => p.getAssetUri(), ''), safe(() => p.getVariantTracks(), null)],
      buffer: (p, seconds) => { if (seconds > 0 && typeof p.configure === 'function') p.configure({ streaming: { bufferingGoal: Math.max(2, seconds + 0.5), rebufferingGoal: Math.max(1, seconds / 2), bufferBehind: Math.max(30, seconds * 10) } }); },
      qualities: p => safe(() => p.getVariantTracks(), []),
    },
    {
      id: 'video.js', label: 'Video.js',
      detect: () => safe(() => win.videojs && win.videojs.getPlayers ? Object.values(win.videojs.getPlayers()).filter(Boolean) : [], []),
      sources: p => [safe(() => p.currentSources(), null), safe(() => p.currentSrc(), ''), safe(() => p.tech().vhs.playlists.master, null)],
      buffer: () => {}, qualities: p => safe(() => p.qualityLevels && p.qualityLevels().length ? Array.from({ length: p.qualityLevels().length }, (_, i) => p.qualityLevels()[i]) : [], []),
    },
    {
      id: 'jwplayer', label: 'JW Player',
      detect: () => { try { const p = typeof win.jwplayer === 'function' ? win.jwplayer() : null; return p ? [p] : []; } catch (_) { return []; } },
      sources: p => [safe(() => p.getPlaylistItem(), null), safe(() => p.getConfig(), null)],
      buffer: () => {}, qualities: p => safe(() => p.getQualityLevels(), []),
    },
    {
      id: 'clappr', label: 'Clappr',
      detect: () => [win.clappr, win.player && win.player.core, win.player].filter(Boolean),
      sources: p => [safe(() => p.options, null), safe(() => p.getCurrentPlayback()._hls.url, ''), safe(() => p.core && p.core.getCurrentPlayback()._hls.url, '')],
      buffer: () => {}, qualities: p => safe(() => p.getCurrentPlayback()._hls.levels, []),
    },
    {
      id: 'flowplayer', label: 'Flowplayer',
      detect: () => [win.flowplayer, win.player && win.player.engine].filter(Boolean),
      sources: p => [safe(() => p.video, null), safe(() => p.engine && p.engine.src, null), safe(() => p.engine && p.engine.hlsjs && p.engine.hlsjs.url, '')],
      buffer: () => {}, qualities: p => safe(() => p.engine && p.engine.hlsjs && p.engine.hlsjs.levels, []),
    },
    {
      id: 'artplayer', label: 'ArtPlayer',
      detect: () => [win.art, win.artplayer, win.player && win.player.art].filter(Boolean),
      sources: p => [safe(() => p.option, null), safe(() => p.url, ''), safe(() => p.option && p.option.url, '')],
      buffer: () => {}, qualities: p => safe(() => p.quality, []),
    },
    {
      id: 'dplayer', label: 'DPlayer',
      detect: () => [win.dp, win.dplayer, win.player && win.player.dplayer].filter(Boolean),
      sources: p => [safe(() => p.options, null), safe(() => p.video && p.video.src, ''), safe(() => p.options && p.options.video, null)],
      buffer: () => {}, qualities: p => safe(() => p.options && p.options.video && p.options.video.quality, []),
    },
    {
      id: 'plyr', label: 'Plyr',
      detect: () => [...new Set([win.plyr, win.plyrInstance, win.PlyrInstance, ...safe(() => win.plyrPlayers || [], [])].filter(x => x && typeof x === 'object'))],
      sources: p => [safe(() => p.source, null), safe(() => p.media && p.media.currentSrc, ''), safe(() => p.config && p.config.sources, null)],
      buffer: () => {},
      qualities: p => safe(() => p.config && p.config.quality && p.config.quality.options || p.qualityLevels || [], []),
    },
    {
      id: 'mediaelement.js', label: 'MediaElement.js',
      detect: () => safe(() => win.mejs && win.mejs.players ? Object.values(win.mejs.players).filter(Boolean) : [], []),
      sources: p => [safe(() => p.media && p.media.currentSrc, ''), safe(() => p.node && p.node.currentSrc, ''), safe(() => p.options && p.options.sources, null)],
      buffer: () => {}, qualities: p => safe(() => p.options && p.options.qualities || p.qualities || [], []),
    },
    {
      id: 'mpegts.js', label: 'mpegts.js',
      detect: () => [...new Set([win.mpegtsPlayer, win.mpegTSPlayer, win.mpegtsInstance, win.player && win.player.mpegts].filter(Boolean))],
      sources: p => [safe(() => p._mediaDataSource, null), safe(() => p.mediaDataSource, null), safe(() => p.url, '')],
      buffer: (p, seconds) => { if (p.config && p.config.lazyLoadMaxDuration && seconds > 0) p.config.lazyLoadMaxDuration = Math.max(2, seconds * 2); },
      qualities: p => safe(() => p.levels || p.qualityLevels || [], []),
    },
    {
      id: 'flv.js', label: 'flv.js',
      detect: () => [...new Set([win.flvPlayer, win.flvjsPlayer, win.flvInstance, win.player && win.player.flv].filter(Boolean))],
      sources: p => [safe(() => p._mediaDataSource, null), safe(() => p.mediaDataSource, null), safe(() => p.url, '')],
      buffer: () => {}, qualities: p => safe(() => p.levels || p.qualityLevels || [], []),
    },
    {
      id: 'youtube-player', label: 'YouTube Player API',
      detect: () => {
        const p = safe(() => document.getElementById('movie_player'), null);
        return p && (typeof p.getPlayerResponse === 'function' || typeof p.getAvailableQualityLevels === 'function') ? [p] : [];
      },
      sources: p => [safe(() => p.getVideoUrl(), ''), safe(() => p.getPlayerResponse(), null), safe(() => p.getPlaylist(), null)],
      buffer: () => {}, qualities: p => safe(() => p.getAvailableQualityLevels().map(label => ({ label, quality: label })), []),
    },
    {
      id: 'vimeo-player', label: 'Vimeo Player API',
      detect: () => [...new Set([win.vimeoPlayer, win.VimeoPlayer, win.vimeo && win.vimeo.player].filter(Boolean))],
      sources: p => [safe(() => p.element && p.element.currentSrc, ''), safe(() => p.options, null), safe(() => p.src, '')],
      buffer: () => {}, qualities: p => safe(() => p.qualityLevels || p.qualities || [], []),
    },
    {
      id: 'bitmovin', label: 'Bitmovin Player',
      detect: () => [...new Set([win.bitmovinPlayer, win.bitmovinPlayerInstance, win.bmpPlayer, win.player && win.player.bitmovin].filter(x => x && typeof x === 'object'))],
      sources: p => [safe(() => p.getSource(), null), safe(() => p.getConfig(), null), safe(() => p.getCurrentSource(), null), safe(() => p.getVideoElement().currentSrc, '')],
      buffer: () => {},
      qualities: p => safe(() => p.getAvailableVideoQualities(), []) || safe(() => p.getVideoQualities(), []) || safe(() => p.getQualityLevels(), []),
    },
    {
      id: 'theoplayer', label: 'THEOplayer',
      detect: () => [...new Set([win.theoPlayer, win.theoplayerPlayer, win.theo, win.theoplayer && win.theoplayer.player, win.player && win.player.theo].filter(x => x && typeof x === 'object'))],
      sources: p => [safe(() => p.currentSource, null), safe(() => p.source, null), safe(() => p.getSource(), null), safe(() => p.element.currentSrc, ''), safe(() => p.videoElement.currentSrc, '')],
      buffer: () => {},
      qualities: p => safe(() => p.videoTracks.toArray(), null) || safe(() => Array.from(p.videoTracks || []), []) || safe(() => p.getVideoTracks(), []),
    },
    {
      id: 'kaltura', label: 'Kaltura Player',
      detect: () => [...new Set([win.kalturaPlayer, win.kalturaPlayerInstance, win.KalturaPlayerInstance, win.player && win.player.kaltura].filter(x => x && typeof x === 'object'))],
      sources: p => [safe(() => p.getSource(), null), safe(() => p.getMediaInfo(), null), safe(() => p.getConfig(), null), safe(() => p.getVideoElement().currentSrc, ''), safe(() => p.config.sources, null)],
      buffer: () => {},
      qualities: p => safe(() => p.getVideoTracks(), null) || safe(() => p.getTracks(), null) || safe(() => p.getAvailableVideoQualities(), []),
    },
    {
      id: 'amazon-ivs', label: 'Amazon IVS Player',
      detect: () => [...new Set([win.ivsPlayer, win.IVSPlayerInstance, win.amazonIvsPlayer, win.player && win.player.ivs].filter(x => x && typeof x === 'object'))],
      sources: p => [safe(() => p.getQuality(), null), safe(() => p.getQualities(), null), safe(() => p.getCurrentSource(), null), safe(() => p.video.src, ''), safe(() => p._video.src, '')],
      buffer: () => {},
      qualities: p => safe(() => p.getQualities(), []) || safe(() => p.qualities, []),
    },
    {
      id: 'radiant-media', label: 'Radiant Media Player',
      detect: () => [...new Set([win.rmp, win.rmpPlayer, win.radiantPlayer, win.radiantMediaPlayer, win.player && win.player.rmp].filter(x => x && typeof x === 'object'))],
      sources: p => [safe(() => p.getSrc(), null), safe(() => p.getCurrentSrc(), null), safe(() => p.getPlaylist(), null), safe(() => p.getConfig(), null), safe(() => p.mediaElement.currentSrc, '')],
      buffer: () => {},
      qualities: p => safe(() => p.getQualities(), null) || safe(() => p.getQualityLevels(), []) || safe(() => p.qualityLevels, []),
    },
    {
      id: 'ovenplayer', label: 'OvenPlayer',
      detect: () => [...new Set([win.ovenPlayer, win.ovenPlayerInstance, win.OvenPlayerInstance, win.player && win.player.oven].filter(x => x && typeof x === 'object'))],
      sources: p => [safe(() => p.getCurrentSource(), null), safe(() => p.getSources(), null), safe(() => p.getConfig(), null), safe(() => p.getPlaylist(), null)],
      buffer: () => {},
      qualities: p => safe(() => p.getQualities(), null) || safe(() => p.getQualityLevels(), []) || safe(() => p.qualities, []),
    },
    {
      id: 'videojs-vhs', label: 'Video.js VHS',
      detect: () => safe(() => win.videojs && win.videojs.getPlayers ? Object.values(win.videojs.getPlayers()).filter(p => p && safe(() => p.tech().vhs, null)) : [], []),
      sources: p => [safe(() => p.currentSources(), null), safe(() => p.currentSrc(), ''), safe(() => p.tech().vhs.playlists.master, null), safe(() => p.tech().vhs.playlists.media(), null)],
      buffer: () => {},
      qualities: p => safe(() => p.qualityLevels ? Array.from({ length: p.qualityLevels().length }, (_, i) => p.qualityLevels()[i]) : [], []),
    },
    {
      id: 'custom-media-elements', label: 'Custom Media Elements',
      detect: () => safe(() => Array.from(document.querySelectorAll('mux-player,media-controller,hls-video-element,dash-video-element,amp-video,amp-ima-video,amp-story-player,video-player,stream-player')), []),
      sources: p => [
        safe(() => p.currentSrc, ''), safe(() => p.src, ''), safe(() => p.getAttribute && p.getAttribute('src'), ''),
        safe(() => p.getAttribute && p.getAttribute('data-src'), ''), safe(() => p.getAttribute && p.getAttribute('playback-id'), ''),
        safe(() => p.getAttribute && p.getAttribute('stream-type'), ''), safe(() => p.playbackId, ''),
        safe(() => p.config, null), safe(() => p.options, null),
        safe(() => Array.from(p.querySelectorAll('source')).map(x => x.src), []),
      ],
      buffer: (p, seconds) => {
        const video = safe(() => p.media || p.video || p.querySelector('video') || p.shadowRoot && p.shadowRoot.querySelector('video'), null);
        if (video) attachVideoListeners(video);
        // Most custom elements own their internal MSE lifecycle; their native video is still observed.
      },
      qualities: p => safe(() => p.qualityLevels || p.levels || p.qualities || p.getQualities && p.getQualities() || [], []),
    },
    {
      id: 'native-html5', label: 'HTML5 Media',
      detect: () => safe(() => Array.from(document.querySelectorAll('video,audio')).filter(Boolean), []),
      sources: p => [safe(() => p.currentSrc, ''), safe(() => p.src, ''), safe(() => Array.from(p.querySelectorAll('source')).map(x => x.src), [])],
      buffer: () => {}, qualities: p => safe(() => p.qualityLevels || p.levels || [], []),
    },
    {
      id: 'generic-player', label: 'Generic Player API',
      detect: () => {
        const out = [];
        for (const name of ['player','videoPlayer','mediaPlayer','playerInstance','playerObj','media','videojsPlayer','PlyrInstance','plyrPlayer','flowPlayer','clapprPlayer','artPlayer','dPlayer','mpegtsPlayer','flvPlayer','streamPlayer','customPlayer','jwPlayerInstance','bitmovinPlayer','bitmovinPlayerInstance','bmpPlayer','theoPlayer','theoplayerPlayer','kalturaPlayer','kalturaPlayerInstance','ivsPlayer','IVSPlayerInstance','rmp','rmpPlayer','ovenPlayer','ovenPlayerInstance']) {
          const p = safe(() => win[name], null);
          if (p && (typeof p === 'object' || typeof p === 'function')) out.push(p);
        }
        return [...new Set(out)];
      },
      sources: p => {
        const vals = [p];
        for (const method of ['getSrc','getSource','getSources','getPlaylist','getConfig','getCurrentSrc','currentSrc','getVideoUrl','getMedia']) {
          const value = safe(() => typeof p[method] === 'function' ? p[method]() : null, null);
          if (value) vals.push(value);
        }
        return vals;
      },
      buffer: () => {}, qualities: p => safe(() => p.qualityLevels || p.levels || p.qualities || [], []),
    },
  ];

  let lastUniversalBufferAppliedAt = 0;
  let lastUniversalBufferTarget = NaN;
  let lastUniversalBufferNames = [];
  let lastCodecPreferenceAppliedAt = 0;
  let lastCodecPreferenceSignature = '';

  function codecStringOfLevel(level) {
    return [level && level.codec, level && level.codecs, level && level.videoCodec,
      level && level.mimeType, level && level.mime, level && level.type, level && level.id].join('|').toLowerCase();
  }

  function levelIsAv1(level) { return /av01|\bav1\b/i.test(codecStringOfLevel(level)); }

  function switchUniversalPlayerCodec(adapter, player, level, index, allLevels) {
    try {
      if (adapter.id === 'hls.js') {
        player.currentLevel = index;
        if ('nextLevel' in player) player.nextLevel = index;
        return true;
      }
      if (adapter.id === 'dash.js') {
        const tracks = safe(() => player.getTracksFor('video'), []);
        const track = Array.isArray(tracks) ? tracks.find(t => codecStringOfLevel(t) && levelIsAv1(t)) : null;
        if (track && typeof player.setCurrentTrack === 'function') { player.setCurrentTrack(track); return true; }
        if (typeof player.setRepresentationForTypeByIndex === 'function') { player.setRepresentationForTypeByIndex('video', index, true); return true; }
        if (typeof player.setQualityFor === 'function') { player.setQualityFor('video', index); return true; }
      }
      if (adapter.id === 'shaka' && typeof player.selectVariantTrack === 'function') {
        player.selectVariantTrack(level, true); return true;
      }
      if (adapter.id === 'video.js' && player.qualityLevels) {
        const q = player.qualityLevels();
        if (q && q.length) {
          for (let i = 0; i < q.length; i++) q[i].enabled = levelIsAv1(q[i]);
          return true;
        }
      }
      if (adapter.id === 'jwplayer' && typeof player.setCurrentQuality === 'function') {
        player.setCurrentQuality(index); return true;
      }
      if (adapter.id === 'youtube-player') {
        const q = level && (level.quality || level.label);
        if (q && typeof player.setPlaybackQuality === 'function') { player.setPlaybackQuality(q); return true; }
      }
      if (adapter.id === 'plyr' && 'quality' in player) {
        const q = Number(level && (level.height || level.quality || level.label));
        if (Number.isFinite(q) && q > 0) { player.quality = q; return true; }
      }
      for (const method of ['setCodec','selectCodec','switchCodec','setVideoCodec']) {
        if (typeof player[method] === 'function') { player[method]('av01'); return true; }
      }
      for (const method of ['setQuality','switchQuality','selectQuality','setCurrentQuality']) {
        if (typeof player[method] === 'function') { player[method](index); return true; }
      }
    } catch (_) {}
    return false;
  }

  function applyUniversalCodecPreference(force = false) {
    if (!force && Date.now() - lastCodecPreferenceAppliedAt < 2500) return [];
    const signature = cfg.av1Mode + '|' + getDiscoveredCodecSummary();
    if (!force && signature === lastCodecPreferenceSignature) {
      lastCodecPreferenceAppliedAt = Date.now();
      return [];
    }
    lastCodecPreferenceSignature = signature;
    lastCodecPreferenceAppliedAt = Date.now();
    if (cfg.av1Mode === 'off') return [];
    const applied = [];
    for (const { adapter, player } of discoverUniversalPlayers()) {
      let levels = [];
      try { levels = adapter.qualities(player) || []; } catch (_) {}
      if (!Array.isArray(levels) || !levels.length) continue;
      const av1 = levels.map((level, index) => ({ level, index })).filter(x => levelIsAv1(x.level));
      if (!av1.length) continue;
      // AV1 preference is applied only when the player exposes a real AV1 representation/level.
      const chosen = av1.sort((a, b) => Number(b.level.bitrate || b.level.bandwidth || 0) - Number(a.level.bitrate || a.level.bandwidth || 0))[0];
      if (switchUniversalPlayerCodec(adapter, player, chosen.level, chosen.index, levels)) applied.push(adapter.label + ' AV1');
    }
    return [...new Set(applied)];
  }

  function discoverUniversalPlayers() {
    const found = [], seen = new Set();
    // Registry order is intentional: prefer a specific adapter over the generic fallback.
    for (const adapter of UVE_PLAYER_ADAPTERS) {
      let players = [];
      try { players = adapter.detect() || []; } catch (_) {}
      for (const player of players) {
        if (!player || (typeof player !== 'object' && typeof player !== 'function') || seen.has(player)) continue;
        seen.add(player);
        found.push({ adapter, player });
      }
    }
    return found;
  }

  function collectUniversalPlayerSources(map) {
    const addObject = (obj, label, depth = 0) => {
      if (depth > 3 || obj == null) return;
      if (typeof obj === 'string') { collectUrlsFromText(obj, map, label); addPageStream(map, obj, label); return; }
      if (Array.isArray(obj)) { for (const item of obj.slice(0, 100)) addObject(item, label, depth + 1); return; }
      if (typeof obj !== 'object') return;
      for (const key of ['src','url','file','source','manifest','hls','dash','currentSrc','baseUrl','playbackUrl','contentUrl','videoUrl','audioUrl','sources','playlist','tracks','levels','representations','quality','video','media','config','options']) {
        const value = safe(() => obj[key], null);
        if (typeof value === 'string') addPageStream(map, value, label + ' · ' + key, /audio/i.test(key));
        else if (Array.isArray(value) || (value && typeof value === 'object')) addObject(value, label + ' · ' + key, depth + 1);
      }
    };
    for (const { adapter, player } of discoverUniversalPlayers()) {
      let sources = [];
      try { sources = adapter.sources(player) || []; } catch (_) {}
      for (const source of sources) addObject(source, adapter.label);
      // Mux Player exposes a playbackId rather than always exposing a literal URL.
      // Derive the documented HLS endpoint and let the normal manifest verifier decide if it is usable.
      if (adapter.id === 'custom-media-elements' && String(player.tagName || '').toLowerCase() === 'mux-player') {
        const playbackId = safe(() => player.getAttribute('playback-id') || player.playbackId || '', '');
        const token = safe(() => player.getAttribute('playback-token') || player.playbackToken || '', '');
        if (playbackId) {
          const endpoint = 'https://stream.mux.com/' + encodeURIComponent(playbackId) + '.m3u8' + (token ? '?token=' + encodeURIComponent(token) : '');
          addPageStream(map, endpoint, 'Mux Player playbackId → HLS manifest');
        }
      }
    }
  }

  function applyUniversalPlayerBuffer(targetSec, force = false) {
    if (!force && Math.abs(Number(targetSec) - lastUniversalBufferTarget) < 0.05 && Date.now() - lastUniversalBufferAppliedAt < 2000) return lastUniversalBufferNames;
    lastUniversalBufferAppliedAt = Date.now();
    lastUniversalBufferTarget = Number(targetSec);
    const names = [];
    for (const { adapter, player } of discoverUniversalPlayers()) {
      try { adapter.buffer(player, targetSec); names.push(adapter.label); } catch (_) {}
    }
    lastUniversalBufferNames = [...new Set(names)];
    return lastUniversalBufferNames;
  }

  function syncNativePlayerTuners(targetSec) {
    if (!cfg.enablePlayerTuners) return;
    const names = [];
    if (/youtube\.com|youtu\.be/.test(win.location.hostname)) names.push('YouTube AV1/SABR');
    if (activeVideo && activeVideo.duration === Infinity) names.push('Live DVR Guard');

    if (win.Hls && win.Hls.DefaultConfig && targetSec > 0) {
      win.Hls.DefaultConfig.maxBufferLength = Math.max(1.2, targetSec);
      win.Hls.DefaultConfig.maxMaxBufferLength = Math.max(2.5, targetSec + 1.5);
      names.push('HLS.js Global');
    }
    const adapterNames = applyUniversalPlayerBuffer(targetSec);
    names.push(...adapterNames);
    const codecAdapters = applyUniversalCodecPreference(false);
    names.push(...codecAdapters);
    const hlsCandidates = [activeVideo && activeVideo.hls, win.hls, win.hlsPlayer, win.hlsInstance].filter(Boolean);
    for (const h of hlsCandidates) {
      if (h && h.config && typeof h.config === 'object' && targetSec > 0) {
        h.config.maxBufferLength = Math.max(1, targetSec);
        h.config.maxMaxBufferLength = Math.max(2, targetSec + 1);
        h.config.backBufferLength = Math.max(30, targetSec * 10);
      }
      if (h && h.url && !detectedStreams.has(h.url)) {
        detectedStreams.set(h.url, { kind: 'hls-media', url: h.url, label: 'HLS.js Active URL' });
        panelDirty = true;
      }
    }
    if (win.videojs) names.push('Video.js');
    if (win.Plyr) names.push('Plyr');
    if (win.jwplayer) names.push('JWPlayer');
    if (win.shaka && win.shaka.Player) names.push('Shaka Adapter');
    if (win.dashjs) names.push('Dash.js Adapter');
    if (sourceBuffers.size > 0) names.push('MSE Engine');
    else if (activeVideo && (activeVideo.currentSrc || activeVideo.src)) names.push('HTML5 Progressive');
    if (closedShadowRoots.size > 0) names.push('Closed Shadow DOM');
    detectedAdapterNames = [...new Set(names)];
  }

  function trimVaultIfNeeded() {
    while (vault.totalBytes > MAX_RAM_VAULT_BYTES) {
      if (vault.videoChunks.length > 2 && vault.videoChunks.length >= vault.audioChunks.length) {
        vault.totalBytes -= vault.videoChunks.shift().byteLength;
      } else if (vault.audioChunks.length > 2) {
        vault.totalBytes -= vault.audioChunks.shift().byteLength;
      } else if (vault.muxedChunks.length > 2) {
        vault.totalBytes -= vault.muxedChunks.shift().byteLength;
      } else break;
    }
  }

  function recordToVault(kind, mime, bytes) {
    if (!cfg.autoCaptureWatched || !bytes || !bytes.byteLength) return;
    if (hasEncryptedBox(bytes)) vault.drmDetected = true;
    let initPart = null, mediaPart = bytes;
    if (isWebmInit(bytes)) {
      initPart = bytes; mediaPart = null;
    } else if (isFmp4Init(bytes)) {
      const moov = parseBoxes(bytes).find(b => b.type === 'moov');
      if (moov && moov.end < bytes.byteLength) {
        initPart = bytes.slice(0, moov.end); mediaPart = bytes.slice(moov.end);
      } else {
        initPart = bytes; mediaPart = null;
      }
    }
    if (kind === 'video') {
      if (mime) vault.videoMime = mime;
      if (initPart) { vault.videoInit = initPart; persistClipPart('video-init', mime, initPart); }
      if (mediaPart && mediaPart.byteLength) { vault.videoChunks.push(mediaPart); vault.totalBytes += mediaPart.byteLength; persistClipPart('video', mime, mediaPart); }
    } else if (kind === 'audio') {
      if (mime) vault.audioMime = mime;
      if (initPart) { vault.audioInit = initPart; persistClipPart('audio-init', mime, initPart); }
      if (mediaPart && mediaPart.byteLength) { vault.audioChunks.push(mediaPart); vault.totalBytes += mediaPart.byteLength; persistClipPart('audio', mime, mediaPart); }
    } else {
      if (mime) vault.muxedMime = mime;
      if (initPart) { vault.muxedInit = initPart; persistClipPart('muxed-init', mime, initPart); }
      if (mediaPart && mediaPart.byteLength) { vault.muxedChunks.push(mediaPart); vault.totalBytes += mediaPart.byteLength; persistClipPart('muxed', mime, mediaPart); }
    }
    trimVaultIfNeeded();
    scheduleClipFlush();
  }

  // CRITICAL ANTI-FREEZE FIX: Only scan 'video, iframe' (NEVER '*' across 15,000 YouTube nodes!)
  // and debounce MutationObserver additions cleanly via requestAnimationFrame!
  const pendingScanNodes = new Set();
  let scanScheduled = false;

  function scanRootFast(root) {
    if (!root || root.id === 'uve-v14-host') return;
    if (root.tagName === 'VIDEO') { attachVideoListeners(root); return; }
    if (typeof root.querySelectorAll !== 'function') return;
    const vids = safe(() => root.querySelectorAll('video'), []);
    for (let i = 0; i < vids.length; i++) attachVideoListeners(vids[i]);
    const frames = safe(() => root.querySelectorAll('iframe'), []);
    for (let i = 0; i < frames.length; i++) {
      const doc = safe(() => frames[i].contentDocument);
      if (doc) observeRoot(doc);
    }
  }

  function flushPendingScans() {
    scanScheduled = false;
    for (const node of pendingScanNodes) scanRootFast(node);
    pendingScanNodes.clear();
  }

  function observeRoot(root) {
    if (!root || observedRoots.has(root)) return;
    observedRoots.add(root);
    scanRootFast(root);
    new MutationObserver(records => {
      let addedAny = false;
      for (let i = 0; i < records.length; i++) {
        const added = records[i].addedNodes;
        for (let j = 0; j < added.length; j++) {
          const node = added[j];
          if (node.nodeType === 1 && node.id !== 'uve-v14-host') {
            if (node.tagName === 'VIDEO') { attachVideoListeners(node); continue; }
            if (node.firstElementChild) {
              pendingScanNodes.add(node);
              addedAny = true;
            }
          }
        }
      }
      if (addedAny && !scanScheduled) {
        scanScheduled = true;
        win.requestAnimationFrame(flushPendingScans);
      }
    }).observe(root, { childList: true, subtree: true });
  }

  const origAttachShadow = win.Element.prototype.attachShadow;
  win.Element.prototype.attachShadow = function(init) {
    const root = origAttachShadow.call(this, init);
    if (this.id !== 'uve-v14-host') {
      if (init && init.mode === 'closed' && cfg.enableClosedShadowHook) closedShadowRoots.add(root);
      observeRoot(root);
    }
    return root;
  };

  function getSbAhead(sb, video) {
    const ranges = safe(() => sb.buffered, null) || (video ? safe(() => video.buffered, null) : null);
    if (!ranges || !video) return 0;
    const t = safe(() => video.currentTime, 0);
    let end = t;
    for (let i = 0; i < ranges.length; i++) {
      const s = safe(() => ranges.start(i), 0);
      const e = safe(() => ranges.end(i), 0);
      if (t >= s - 0.35 && t <= e + 0.35) end = Math.max(end, e);
    }
    return Math.max(0, end - t);
  }

  function getAhead(video) {
    if (!video) return 0;
    const t = safe(() => video.currentTime, 0);
    const ranges = safe(() => video.buffered, null);
    if (!ranges) return 0;
    let end = t;
    for (let i = 0; i < ranges.length; i++) {
      const s = safe(() => ranges.start(i), 0);
      const e = safe(() => ranges.end(i), 0);
      if (t >= s - 0.35 && t <= e + 0.35) end = Math.max(end, e);
    }
    return Math.max(0, end - t);
  }

  function selectVideo() {
    if (videos.size === 0) {
      const v = safe(() => document.querySelector('video'), null);
      if (v) attachVideoListeners(v);
    }
    const all = [...videos].filter(v => safe(() => v.isConnected, false));
    for (const v of all) {
      const src = safe(() => v.currentSrc || v.src, '');
      for (const ms of mediaSources) {
        if (src && sourceURLs.get(ms) === src) { activeVideo = v; linked = true; return; }
      }
    }
    const ready = all.filter(v => safe(() => v.readyState > 0, false));
    const playing = ready.filter(v => safe(() => !v.paused && !v.ended, false));
    playing.sort((a, b) => (b.clientWidth * b.clientHeight) - (a.clientWidth * a.clientHeight));
    ready.sort((a, b) => (b.clientWidth * b.clientHeight) - (a.clientWidth * a.clientHeight));
    activeVideo = playing[0] || ready[0] || all[0] || null;
    linked = false;
  }

  function classifySbKind(type) {
    if (!type) return 'muxed';
    const hasV = /^video\//i.test(type) || /av01|avc1|vp0?9|vp8|hvc1/i.test(type);
    const hasA = /^audio\//i.test(type) && !hasV;
    if (hasA) return 'audio';
    if (hasV && !/mp4a|opus|vorbis/i.test(type)) return 'video';
    if (hasV) return 'muxed';
    return 'audio';
  }

  const NativeAppend = win.SourceBuffer && win.SourceBuffer.prototype.appendBuffer;
  const NativeRemove = win.SourceBuffer && win.SourceBuffer.prototype.remove;
  const NativeAbort = win.SourceBuffer && win.SourceBuffer.prototype.abort;
  const nativeUpdatingDesc = win.SourceBuffer && Object.getOwnPropertyDescriptor(win.SourceBuffer.prototype, 'updating');

  if (nativeUpdatingDesc && nativeUpdatingDesc.get && nativeUpdatingDesc.configurable) {
    safe(() => {
      Object.defineProperty(win.SourceBuffer.prototype, 'updating', {
        configurable: true,
        get: function() {
          const st = states.get(this);
          return Boolean(nativeUpdatingDesc.get.call(this) || (st && st.synthUpdating));
        },
      });
    });
  }

  function nativeUpdatingNow(sb) {
    return nativeUpdatingDesc && nativeUpdatingDesc.get ? nativeUpdatingDesc.get.call(sb) : sb.updating;
  }

  function emitSyntheticBufferDone(sb, state, aborted) {
    if (!state || !state.synthUpdating) return;
    state.synthUpdating = false;
    queueMicrotask(() => {
      if (aborted) safe(() => sb.dispatchEvent(new Event('abort')));
      else safe(() => sb.dispatchEvent(new Event('update')));
      safe(() => sb.dispatchEvent(new Event('updateend')));
    });
  }

  function registerBuffer(sb, ms, type) {
    if (states.has(sb)) return;
    const state = {
      source: ms, type: type || '', kind: classifySbKind(type || ''),
      queue: [], queueBytes: 0, held: false, synthUpdating: false,
    };
    states.set(sb, state);
    sourceBuffers.add(sb);
    sb.addEventListener('updateend', () => { if (queueCount > 0) processQueue(); });
    sb.addEventListener('error', () => { state.synthUpdating = false; errors++; });
    sb.addEventListener('abort', () => {
      queueCount = Math.max(0, queueCount - state.queue.length);
      state.queue = []; state.queueBytes = 0; state.held = false; state.synthUpdating = false;
    });
  }

  function patchMediaSource(Ctor) {
    if (!Ctor || !Ctor.prototype || Ctor.prototype.__uveV14) return;
    const origAdd = Ctor.prototype.addSourceBuffer;
    if (typeof origAdd !== 'function') return;
    Object.defineProperty(Ctor.prototype, '__uveV14', { value: true });
    Ctor.prototype.addSourceBuffer = function(type) {
      const sb = origAdd.call(this, type);
      mediaSources.add(this);
      registerBuffer(sb, this, type);
      return sb;
    };
  }
  patchMediaSource(win.MediaSource);
  patchMediaSource(win.ManagedMediaSource);

  const NativeCreateURL = win.URL.createObjectURL;
  win.URL.createObjectURL = function(obj) {
    const url = NativeCreateURL.call(this, obj);
    const isMS = obj && typeof obj === 'object' && typeof obj.addSourceBuffer === 'function';
    if (isMS) { mediaSources.add(obj); sourceURLs.set(obj, url); }
    return url;
  };

  if (win.navigator.requestMediaKeySystemAccess) {
    const origEME = win.navigator.requestMediaKeySystemAccess.bind(win.navigator);
    win.navigator.requestMediaKeySystemAccess = function(ks, cfgList) {
      vault.drmDetected = true;
      return origEME(ks, cfgList);
    };
  }

  function flushIfStarving() {
    if (!activeVideo) return;
    for (const sb of sourceBuffers) {
      const st = states.get(sb);
      if (st && st.queue.length > 0) st.held = false;
    }
    processQueue();
  }

  function processQueue() {
    if (draining || !NativeAppend || queueCount === 0) return;
    const video = activeVideo;
    if (!video) return;

    const target = getEffectiveTarget();
    const starving = video.readyState < 3 && !video.paused && !video.ended;

    for (const sb of sourceBuffers) {
      const state = states.get(sb);
      if (!state || !state.queue.length || nativeUpdatingNow(sb)) continue;

      const sbAhead = getSbAhead(sb, video);
      const effTarget = state.kind === 'audio' ? Math.max(2.0, target + 1.2) : target;
      const resumeAt = effTarget > 0 ? Math.max(0.45, effTarget - Math.min(cfg.resumeOffsetSeconds || 0.4, effTarget * 0.45)) : 0;

      if (effTarget > 0 && !starving && !state.queue[0].isInit) {
        if (state.held && sbAhead > resumeAt) continue;
        if (sbAhead >= effTarget && state.queue.length < cfg.maxQueueChunks) {
          state.held = true;
          continue;
        }
      }
      state.held = false;
      const item = state.queue.shift();
      state.queueBytes -= item.size;
      queueCount = Math.max(0, queueCount - 1);
      try {
        draining = true;
        state.synthUpdating = false;
        NativeAppend.call(sb, item.bytes);
        passed++;
        appendedBytes += item.size;
        recordToVault(state.kind, state.type, item.bytes);
      } catch (_) {
        state.synthUpdating = false;
        errors++;
        emitSyntheticBufferDone(sb, state, false);
      } finally {
        draining = false;
      }
    }
  }

  if (NativeAppend) {
    win.SourceBuffer.prototype.appendBuffer = function(data) {
      const state = states.get(this);
      const cloned = toBytes(data);
      const isInit = isFmp4Init(cloned) || isWebmInit(cloned);
      if (!state) return NativeAppend.call(this, data);

      const video = activeVideo;
      const target = getEffectiveTarget();
      const starving = !video || (video.readyState < 3 && !video.paused) || getSbAhead(this, video) < 0.7;

      if (!cfg.engineEnabled || target <= 0 || isInit || starving) {
        state.synthUpdating = false;
        const res = NativeAppend.call(this, data);
        passed++;
        appendedBytes += cloned.byteLength;
        recordToVault(state.kind, state.type, cloned);
        return res;
      }

      const sbAhead = getSbAhead(this, video);
      const effTarget = state.kind === 'audio' ? Math.max(2.0, target + 1.2) : target;

      if ((state.queue.length > 0 || state.held || sbAhead >= effTarget) && state.queue.length < cfg.maxQueueChunks) {
        if (sbAhead >= effTarget) state.held = true;
        state.queue.push({ bytes: cloned, size: cloned.byteLength, isInit });
        state.queueBytes += cloned.byteLength;
        queueCount++;
        blocked++;
        if (!state.synthUpdating) {
          state.synthUpdating = true;
          const selfSb = this;
          queueMicrotask(() => safe(() => selfSb.dispatchEvent(new Event('updatestart'))));
        }
        return;
      }

      bypass++;
      state.synthUpdating = false;
      const res = NativeAppend.call(this, data);
      passed++;
      appendedBytes += cloned.byteLength;
      recordToVault(state.kind, state.type, cloned);
      return res;
    };
  }
  if (NativeRemove) {
    win.SourceBuffer.prototype.remove = function(start, end) {
      const state = states.get(this);
      if (state && state.queue.length) {
        queueCount = Math.max(0, queueCount - state.queue.length);
        state.queue = []; state.queueBytes = 0; state.held = false;
        emitSyntheticBufferDone(this, state, false);
      }
      return NativeRemove.call(this, start, end);
    };
  }
  if (NativeAbort) {
    win.SourceBuffer.prototype.abort = function() {
      const state = states.get(this);
      if (state && (state.queue.length || state.synthUpdating)) {
        queueCount = Math.max(0, queueCount - state.queue.length);
        state.queue = []; state.queueBytes = 0; state.held = false;
        emitSyntheticBufferDone(this, state, true);
      }
      return NativeAbort.call(this);
    };
  }

  // =========================================================================
  // 5. NETWORK SNIFFER + YOUTUBE ADAPTIVE EXTRACTOR + FETCH & XHR CACHE REPLAY
  // =========================================================================
  function resolveUrl(base, rel) {
    try { return new URL(rel, base).href; } catch (_) { return rel; }
  }
  function parseAttrs(raw) {
    const out = {};
    const re = /([A-Z0-9-]+)=("([^"]*)"|([^,]*))/g;
    let m;
    while ((m = re.exec(raw)) !== null) out[m[1]] = m[3] !== undefined ? m[3] : m[4];
    return out;
  }
  function isCacheableMediaUrl(url, ct) {
    return /\.(m4s|ts|mp4|webm|m4a|aac|opus)(\?|$)/i.test(url) ||
      /videoplayback/i.test(url) ||
      /^(video|audio)\//i.test(ct || '');
  }

  // Capture YouTube signed adaptive track base URLs cleanly from real player requests!
  function captureYouTubeSignedTrack(rawUrl) {
    if (!/googlevideo\.com\/videoplayback/i.test(rawUrl)) return;
    safe(() => {
      const u = new URL(rawUrl);
      const itag = u.searchParams.get('itag');
      const clen = Number(u.searchParams.get('clen') || 0);
      const mime = decodeURIComponent(u.searchParams.get('mime') || '');
      if (!itag || !clen || clen <= 0) return;
      const clean = new URL(u.href);
      clean.searchParams.delete('range');
      clean.searchParams.delete('rn');
      clean.searchParams.delete('rbuf');
      clean.searchParams.delete('ump');
      clean.searchParams.delete('srfvp');
      const kind = /^audio/i.test(mime) || ['139','140','141','249','250','251'].includes(itag) ? 'audio' : 'video';
      signedYtTracks.set(itag, {
        itag,
        kind,
        mime: mime || (kind === 'audio' ? 'audio/mp4' : 'video/mp4'),
        baseUrl: clean.href,
        clen,
        isAv1: ['394','395','396','397','398','399','400','401','571','694','695','696','697','698','699','700','701'].includes(itag),
      });
    });
  }

  function inspectYouTubeFormatsFromPage() {
    const candidates = [];
    const pr = safe(() => {
      const mp = document.getElementById('movie_player');
      return (mp && typeof mp.getPlayerResponse === 'function' ? mp.getPlayerResponse() : null) || win.ytInitialPlayerResponse;
    }, null);
    const list = [
      ...(safe(() => pr.streamingData.adaptiveFormats, []) || []),
      ...(safe(() => pr.streamingData.formats, []) || []),
      ...(ytPlayerFormats || []),
    ];
    for (const f of list) {
      if (f && f.url && f.mimeType) {
        candidates.push({
          itag: String(f.itag || ''),
          kind: /^audio/i.test(f.mimeType) && !/^video/i.test(f.mimeType) ? 'audio' : (/^video/i.test(f.mimeType) && !/mp4a|opus/i.test(f.mimeType) ? 'video' : 'muxed'),
          mime: f.mimeType,
          baseUrl: f.url,
          clen: Number(f.contentLength || 0),
          bitrate: Number(f.bitrate || 0),
          qualityLabel: f.qualityLabel || '',
          isAv1: /av01/i.test(f.mimeType),
        });
      }
    }
    return candidates;
  }

  function inspectManifestText(url, text) {
    if (!text || typeof text !== 'string') return;
    if (text.includes('#EXTM3U')) {
      panelDirty = true;
      if (text.includes('#EXT-X-STREAM-INF')) {
        const lines = text.split(/\r?\n/).map(l => l.trim());
        const variants = [], audioTracks = [];
        for (let i = 0; i < lines.length; i++) {
          const line = lines[i];
          if (line.startsWith('#EXT-X-MEDIA:')) {
            const a = parseAttrs(line.slice(13));
            if (a.TYPE === 'AUDIO' && a.URI) {
              audioTracks.push({
                name: a.NAME || a.LANGUAGE || 'Audio',
                groupId: a['GROUP-ID'] || '',
                isDefault: a.DEFAULT === 'YES',
                url: resolveUrl(url, a.URI),
              });
            }
          } else if (line.startsWith('#EXT-X-STREAM-INF:')) {
            const a = parseAttrs(line.slice(18));
            let next = '';
            for (let j = i + 1; j < lines.length; j++) {
              if (lines[j] && !lines[j].startsWith('#')) { next = lines[j]; i = j; break; }
            }
            if (next) {
              variants.push({
                url: resolveUrl(url, next),
                bandwidth: Number(a.BANDWIDTH || 0),
                resolution: a.RESOLUTION || '',
                codecs: a.CODECS || '',
                audioGroup: a.AUDIO || '',
                isAv1: /av01/i.test(a.CODECS || ''),
              });
            }
          }
        }
        detectedStreams.set(url, {
          kind: 'hls-master', url, label: 'HLS Master (' + variants.length + ' variants)',
          variants, audioTracks, isAv1: variants.some(v => v.isAv1),
        });
      } else {
        detectedStreams.set(url, { kind: 'hls-media', url, label: 'HLS Media Playlist', raw: text });
      }
    } else if (text.includes('<MPD')) {
      panelDirty = true;
      const reps = [];
      const repRe = /<Representation\b([^>]*)(?:\/>|>([\s\S]*?)<\/Representation>)/gi;
      let m;
      while ((m = repRe.exec(text)) !== null) {
        const attrs = m[1], body = m[2] || '';
        const codecs = (/codecs=["']([^"']+)["']/i.exec(attrs) || [])[1] || '';
        const bw = Number((/bandwidth=["'](\d+)["']/i.exec(attrs) || [])[1] || 0);
        const w = (/width=["'](\d+)["']/i.exec(attrs) || [])[1] || '';
        const h = (/height=["'](\d+)["']/i.exec(attrs) || [])[1] || '';
        const base = (/BaseURL[^>]*>([^<]+)<\/BaseURL>/i.exec(body) || [])[1] || '';
        reps.push({
          codecs, bandwidth: bw, resolution: w && h ? w + 'x' + h : '',
          url: base ? resolveUrl(url, base.trim()) : url,
          isAv1: /av01/i.test(codecs), isAudio: /mp4a|opus|vorbis|flac/i.test(codecs),
        });
      }
      detectedStreams.set(url, {
        kind: 'dash', url, label: 'DASH MPD (' + reps.length + ' streams)', raw: text, reps, isAv1: reps.some(r => r.isAv1),
      });
    }
  }

  const origFetch = win.fetch ? win.fetch.bind(win) : null;
  if (origFetch) {
    win.fetch = async function(input, init) {
      const url = typeof input === 'string' ? input : (input && input.url) || '';
      const method = (init && init.method ? String(init.method) : (input && input.method) || 'GET').toUpperCase();
      let rangeHdr = null;
      if (init && init.headers) rangeHdr = safe(() => new Headers(init.headers).get('range'), null);
      else if (input && input.headers) rangeHdr = safe(() => input.headers.get('range'), null);
      const cacheKey = buildCanonicalKey(url, rangeHdr);

      captureYouTubeSignedTrack(url);

      if (cfg.persistentCacheEnabled && method === 'GET' && isCacheableMediaUrl(url, '') && !/\.m3u8|\.mpd/i.test(url)) {
        const hit = await lookupCachedMediaWithRange(url, rangeHdr);
        if (hit) {
          cacheHits++;
          cacheSavedBytes += hit.data.byteLength;
          const headers = {
            'Content-Type': hit.mime,
            'Content-Length': String(hit.data.byteLength),
            'Accept-Ranges': 'bytes',
            'Access-Control-Allow-Origin': '*',
            'X-UVE-Cache': 'HIT',
          };
          if (hit.contentRange) headers['Content-Range'] = hit.contentRange;
          return new Response(hit.data, { status: hit.status, headers });
        }
      }

      const res = await origFetch(input, init);
      safe(() => {
        const ct = (res.headers && res.headers.get('content-type')) || '';
        if (/youtubei\/v1\/player/i.test(url) && res.ok) {
          res.clone().json().then(j => {
            if (j && j.streamingData) {
              ytPlayerFormats = [...(j.streamingData.adaptiveFormats || []), ...(j.streamingData.formats || [])];
            }
          }).catch(() => {});
        } else if (/\.m3u8(\?|$)|mpegurl/i.test(url + ct) || /\.mpd(\?|$)|dash\+xml/i.test(url + ct)) {
          res.clone().text().then(txt => inspectManifestText(url, txt)).catch(() => {});
        } else if (/\.(mp4|webm|mov|m4a|mp3|aac)(\?|$)/i.test(url) && !/googlevideo\.com/i.test(url)) {
          detectedStreams.set(url, {
            kind: /\.(m4a|mp3|aac)(\?|$)/i.test(url) ? 'audio' : 'mp4',
            url, label: /\.(m4a|mp3|aac)(\?|$)/i.test(url) ? 'Direct Audio File' : 'Direct Video File',
          });
          panelDirty = true;
        }
        if (cfg.persistentCacheEnabled && method === 'GET' && res.ok && isCacheableMediaUrl(url, ct)) {
          const clone = res.clone();
          if (clone.body && clone.body.getReader) {
            idbPutSegmentStream(cacheKey, getVideoFingerprint(), ct, clone).catch(() => {});
          } else {
            clone.arrayBuffer().then(ab => {
              if (ab && ab.byteLength > 256) idbPutSegment(cacheKey, getVideoFingerprint(), ct, new Uint8Array(ab)).catch(() => {});
            }).catch(() => {});
          }
        }
      });
      return res;
    };
  }

  const origXhrOpen = win.XMLHttpRequest.prototype.open;
  const origXhrSend = win.XMLHttpRequest.prototype.send;
  const origXhrAbort = win.XMLHttpRequest.prototype.abort;
  const origXhrHeader = win.XMLHttpRequest.prototype.setRequestHeader;

  win.XMLHttpRequest.prototype.open = function(method, url, asyncFlag) {
    this.__uveMethod = String(method || 'GET').toUpperCase();
    this.__uveUrl = resolveUrl(win.location.href, String(url || ''));
    this.__uveAsync = asyncFlag !== false;
    this.__uveRange = null;
    this.__uveAborted = false;
    captureYouTubeSignedTrack(this.__uveUrl);
    return origXhrOpen.apply(this, arguments);
  };
  win.XMLHttpRequest.prototype.setRequestHeader = function(name, val) {
    if (String(name).toLowerCase() === 'range') this.__uveRange = String(val);
    return origXhrHeader.apply(this, arguments);
  };
  win.XMLHttpRequest.prototype.abort = function() {
    this.__uveAborted = true;
    return origXhrAbort.apply(this, arguments);
  };
  win.XMLHttpRequest.prototype.send = function() {
    const xhr = this;
    const origArgs = arguments;
    const url = xhr.__uveUrl || '';
    const method = xhr.__uveMethod || 'GET';

    xhr.addEventListener('load', function() {
      if (xhr.__uveServedFromCache) return;
      const ct = safe(() => xhr.getResponseHeader('content-type') || '', '');
      if (/\.m3u8(\?|$)|mpegurl/i.test(url + ct) || /\.mpd(\?|$)|dash\+xml/i.test(url + ct)) {
        const txt = safe(() => typeof xhr.responseText === 'string' ? xhr.responseText : '', '');
        if (txt) inspectManifestText(url, txt);
      } else if (/\.(mp4|webm|mov)(\?|$)/i.test(url) && !/googlevideo\.com/i.test(url)) {
        detectedStreams.set(url, { kind: 'mp4', url, label: 'Direct Video File' });
        panelDirty = true;
      }
      if (cfg.persistentCacheEnabled && method === 'GET' && xhr.status >= 200 && xhr.status < 300 && isCacheableMediaUrl(url, ct)) {
        let bytes = null;
        if (xhr.response && (isArrayBufferLike(xhr.response) || ArrayBuffer.isView(xhr.response))) {
          bytes = toBytes(xhr.response);
        }
        if (bytes && bytes.byteLength > 256) {
          idbPutSegment(buildCanonicalKey(url, xhr.__uveRange), getVideoFingerprint(), ct, bytes).catch(() => {});
        }
      }
    });

    if (cfg.persistentCacheEnabled && method === 'GET' && xhr.__uveAsync && isCacheableMediaUrl(url, '') && !/\.m3u8|\.mpd/i.test(url)) {
      lookupCachedMediaWithRange(url, xhr.__uveRange).then(hit => {
        if (xhr.__uveAborted) return;
        if (!hit) { origXhrSend.apply(xhr, origArgs); return; }

        xhr.__uveServedFromCache = true;
        cacheHits++;
        cacheSavedBytes += hit.data.byteLength;

        const rType = xhr.responseType || '';
        const payload = rType === 'arraybuffer'
          ? hit.data.buffer.slice(hit.data.byteOffset, hit.data.byteOffset + hit.data.byteLength)
          : rType === 'blob'
          ? new Blob([hit.data], { type: hit.mime })
          : new TextDecoder('latin1').decode(hit.data);

        const hdrMap = {
          'content-type': hit.mime,
          'content-length': String(hit.data.byteLength),
          'accept-ranges': 'bytes',
          'x-uve-cache': 'HIT',
        };
        if (hit.contentRange) hdrMap['content-range'] = hit.contentRange;

        const defineProp = (k, val) => safe(() => Object.defineProperty(xhr, k, { configurable: true, get: () => val }));
        defineProp('status', hit.status);
        defineProp('statusText', hit.status === 206 ? 'Partial Content' : 'OK');
        defineProp('responseURL', url);
        defineProp('response', payload);
        if (rType === '' || rType === 'text') defineProp('responseText', typeof payload === 'string' ? payload : '');
        xhr.getResponseHeader = (name) => hdrMap[String(name).toLowerCase()] || null;
        xhr.getAllResponseHeaders = () => Object.entries(hdrMap).map(([k, v]) => k + ': ' + v).join('\r\n');

        defineProp('readyState', 2); safe(() => xhr.dispatchEvent(new Event('readystatechange')));
        defineProp('readyState', 3); safe(() => xhr.dispatchEvent(new Event('readystatechange')));
        safe(() => xhr.dispatchEvent(new ProgressEvent('progress', { lengthComputable: true, loaded: hit.data.byteLength, total: hit.data.byteLength })));
        defineProp('readyState', 4); safe(() => xhr.dispatchEvent(new Event('readystatechange')));
        safe(() => xhr.dispatchEvent(new ProgressEvent('load', { lengthComputable: true, loaded: hit.data.byteLength, total: hit.data.byteLength })));
        safe(() => xhr.dispatchEvent(new ProgressEvent('loadend', { lengthComputable: true, loaded: hit.data.byteLength, total: hit.data.byteLength })));
      }).catch(() => {
        if (!xhr.__uveAborted) origXhrSend.apply(xhr, origArgs);
      });
      return;
    }

    return origXhrSend.apply(xhr, origArgs);
  };

  let activeGmReqs = new Set();
  async function gmFetchBytes(url, rangeHdr) {
    if (origFetch) {
      try {
        const headers = rangeHdr ? { Range: rangeHdr } : undefined;
        const res = await origFetch(url, { headers, signal: dlAbort ? dlAbort.signal : undefined });
        if (res.ok) {
          if (rangeHdr && res.status !== 206) throw new Error('Server did not honor byte ranges');
          return new Uint8Array(await res.arrayBuffer());
        }
      } catch (e) {
        if (e && e.name === 'AbortError') throw e;
      }
    }
    if (typeof GM_xmlhttpRequest === 'function') {
      return new Promise((resolve, reject) => {
        if (dlAbort && dlAbort.signal.aborted) return reject(new Error('Aborted'));
        const headers = rangeHdr ? { Range: rangeHdr } : undefined;
        const req = GM_xmlhttpRequest({
          method: 'GET', url, headers, responseType: 'arraybuffer',
          onload: (r) => {
            activeGmReqs.delete(req);
            if (r.status >= 200 && r.status < 300 && r.response && (!rangeHdr || r.status === 206)) resolve(new Uint8Array(r.response));
            else reject(new Error(rangeHdr && r.status === 200 ? 'Server did not honor byte ranges' : 'HTTP ' + r.status));
          },
          onerror: () => { activeGmReqs.delete(req); reject(new Error('GM_xmlhttpRequest failed')); },
          onabort: () => { activeGmReqs.delete(req); reject(new Error('Cancelled')); },
        });
        activeGmReqs.add(req);
      });
    }
    throw new Error('Blocked by CORS (install via Tampermonkey)');
  }
  async function gmFetchText(url) {
    return new TextDecoder().decode(await gmFetchBytes(url, null));
  }

  // =========================================================================
  // 6. REAL DIRECT DOWNLOADERS (NEVER OPENS TABS) + 4GB+ STREAMING STITCHER
  // =========================================================================
  let dlStatus = '';
  let dlAbort = null;
  let dlDownloading = false;

  function setStatus(msg) {
    dlStatus = msg;
    panelDirty = true;
    refreshUI();
  }

  function cancelActiveDownload() {
    if (liveMediaRecorder && liveMediaRecorder.state !== 'inactive') { stopLiveMediaStreamRecording(); return; }
    if (dlAbort) safe(() => dlAbort.abort());
    for (const r of activeGmReqs) safe(() => r.abort && r.abort());
    activeGmReqs.clear();
    dlDownloading = false;
    setStatus('Download cancelled.');
  }

  // Streams > 4GB directly to disk via File System Access API so RAM stays tiny!
  async function saveRealVideoToDisk(partsOrBytes, filename, mime) {
    const parts = Array.isArray(partsOrBytes) ? partsOrBytes : [partsOrBytes];
    const totalSize = parts.reduce((sum, part) => sum + Number(part && (part.byteLength || part.size) || 0), 0);
    if (win.showSaveFilePicker && totalSize > 120 * 1024 * 1024) {
      try {
        const handle = await win.showSaveFilePicker({
          suggestedName: filename,
          types: [{ description: 'Real Video / Audio File', accept: { [mime || 'video/mp4']: ['.mp4', '.m4a', '.webm', '.ts'] } }],
        });
        const writable = await handle.createWritable();
        for (const p of parts) await writable.write(p);
        await writable.close();
        return true;
      } catch (e) {
        if (e && e.name === 'AbortError') return false;
      }
    }
    const finalBlob = parts.length === 1 && parts[0] instanceof Blob
      ? parts[0]
      : new Blob(parts, { type: mime || 'video/mp4' });
    triggerBlobDownload(finalBlob, filename);
    return true;
  }

  // NEVER uses target="_blank" — always triggers a real file download directly!
  function triggerBlobDownload(blob, filename) {
    const u = NativeCreateURL.call(win.URL, blob);
    const a = document.createElement('a');
    a.href = u;
    a.download = filename;
    a.style.display = 'none';
    (document.body || document.documentElement).appendChild(a);
    a.click();
    setTimeout(() => { a.remove(); win.URL.revokeObjectURL(u); }, 8000);
  }

  function safeFilename(base, ext) {
    const clean = (base || document.title || 'video').replace(/[\\/:*?"<>|]/g, '').trim().slice(0, 60) || 'video';
    return clean + ext;
  }

  async function downloadChunkedSignedStream(baseUrl, totalLen, labelPrefix) {
    const chunkSize = 1024 * 1024;
    const ranges = [];
    for (let start = 0; start < totalLen; start += chunkSize) {
      const end = Math.min(totalLen - 1, start + chunkSize - 1);
      ranges.push({ start, end, rangeHdr: 'bytes=' + start + '-' + end });
    }
    let done = 0;
    const chunks = await runConcurrentPool(ranges, 3, async rg => {
      const queryUrl = new URL(baseUrl);
      queryUrl.searchParams.set('range', rg.start + '-' + rg.end);
      // Playback engines differ: some encode the byte interval in ?range=, others send Range.
      const variants = [
        { url: queryUrl.href, rangeHdr: null },
        { url: baseUrl, rangeHdr: rg.rangeHdr },
      ];
      let data = null, storageKey = '';
      for (const variant of variants) {
        const cached = await lookupCachedMediaWithRange(variant.url, variant.rangeHdr);
        if (cached && cached.data && cached.data.byteLength) {
          data = new Uint8Array(cached.data); storageKey = buildCanonicalKey(variant.url, variant.rangeHdr);
          cacheHits++; cacheSavedBytes += data.byteLength; break;
        }
      }
      if (!data) {
        let lastError = null;
        for (const variant of variants) {
          try {
            data = await gmFetchBytes(variant.url, variant.rangeHdr);
            storageKey = buildCanonicalKey(variant.url, variant.rangeHdr);
            break;
          } catch (e) { lastError = e; }
        }
        if (!data) throw lastError || new Error('تعذر تحميل نطاق الفيديو');
        try { await idbPutSegment(storageKey, getVideoFingerprint(), 'application/octet-stream', data); }
        catch (_) { /* the requested download continues even when the vault is full */ }
      }
      done++;
      if (done % 2 === 0 || done === ranges.length) {
        dlStatus = labelPrefix + ' ' + done + '/' + ranges.length + ' نطاق (إعادة استخدام الذاكرة)';
        panelDirty = true; refreshUI();
      }
      return data;
    });
    return concatBytes(chunks);
  }

  async function downloadYouTubeFull(audioOnly) {
    dlAbort = new AbortController();
    dlDownloading = true;
    setStatus(audioOnly ? 'Finding YouTube audio stream...' : 'Finding YouTube Video + Audio streams...');

    try {
      const pageFmts = inspectYouTubeFormatsFromPage();
      const signedList = [...signedYtTracks.values()];
      const all = [...signedList, ...pageFmts];

      const audioCandidates = all.filter(f => f.kind === 'audio' && (f.baseUrl || f.url));
      const videoCandidates = all.filter(f => f.kind === 'video' && (f.baseUrl || f.url));

      // Sort Audio: prefer MP4 AAC (mp4a) in aac-compat mode so muxing & players work everywhere
      audioCandidates.sort((a, b) => {
        const aMp4 = /mp4a|mp4/i.test(a.mime) ? 1 : 0;
        const bMp4 = /mp4a|mp4/i.test(b.mime) ? 1 : 0;
        if (cfg.audioCodecMode === 'aac-compat' && aMp4 !== bMp4) return bMp4 - aMp4;
        return (b.bitrate || b.clen || 0) - (a.bitrate || a.clen || 0);
      });

      // Sort Video: prefer MP4 (AV1 > H264) when compatible, highest clen/bitrate
      videoCandidates.sort((a, b) => {
        const aMp4 = /mp4/i.test(a.mime) ? 1 : 0;
        const bMp4 = /mp4/i.test(b.mime) ? 1 : 0;
        if (aMp4 !== bMp4) return bMp4 - aMp4;
        if (cfg.av1Mode !== 'off' && Boolean(a.isAv1) !== Boolean(b.isAv1)) return b.isAv1 ? 1 : -1;
        return (b.clen || b.bitrate || 0) - (a.clen || a.bitrate || 0);
      });

      const bestAud = audioCandidates[0];
      const bestVid = videoCandidates[0];

      if (audioOnly) {
        if (!bestAud || !bestAud.clen) {
          exportWatchedAudioOnly();
          dlAbort = null; dlDownloading = false; return;
        }
        const aUrl = bestAud.baseUrl || bestAud.url;
        const aBytes = await downloadChunkedSignedStream(aUrl, bestAud.clen, 'YouTube Audio');
        const isWebmAud = /webm|opus/i.test(bestAud.mime) && !/mp4/i.test(bestAud.mime);
        const ext = isWebmAud ? '.webm' : '.m4a';
        await saveRealVideoToDisk(aBytes, safeFilename(document.title + ' (Audio)', ext), isWebmAud ? 'audio/webm' : 'audio/mp4');
        setStatus('Full YouTube Audio downloaded (' + bytesFmt(aBytes.byteLength) + ')!');
        dlAbort = null; dlDownloading = false; return;
      }

      if (bestVid && bestVid.clen && bestAud && bestAud.clen && /mp4/i.test(bestVid.mime) && /mp4/i.test(bestAud.mime)) {
        const vBytes = await downloadChunkedSignedStream(bestVid.baseUrl || bestVid.url, bestVid.clen, 'YT Video');
        const aBytes = await downloadChunkedSignedStream(bestAud.baseUrl || bestAud.url, bestAud.clen, 'YT Audio');
        const vParsed = splitFmp4Segments(vBytes);
        const aParsed = splitFmp4Segments(aBytes);
        if (vParsed.init && aParsed.init && vParsed.segs.length && aParsed.segs.length) {
          const muxed = muxFmp4(vParsed.init, vParsed.segs, aParsed.init, aParsed.segs);
          if (muxed) {
            await saveRealVideoToDisk(muxed, safeFilename(document.title, '.mp4'), 'video/mp4');
            setStatus('Full YouTube Video + Audio saved (' + bytesFmt(muxed.byteLength) + ')!');
            dlAbort = null; dlDownloading = false; return;
          }
        }
        await saveRealVideoToDisk(vBytes, safeFilename(document.title + ' (Video)', '.mp4'), 'video/mp4');
        await saveRealVideoToDisk(aBytes, safeFilename(document.title + ' (Audio)', '.m4a'), 'audio/mp4');
        setStatus('Saved Video + Audio tracks!');
      } else {
        exportWatchedMuxed();
      }
    } catch (e) {
      setStatus('YouTube download: ' + (e.message || 'Play 2s first then retry'));
    }
    dlAbort = null;
    dlDownloading = false;
  }

  function replayWatchedFromVault() {
    if (!activeVideo) { setStatus('No video element detected.'); return; }
    const hasMuxed = vault.muxedInit && vault.muxedChunks.length;
    const hasSep = (vault.videoInit && vault.videoChunks.length) || (vault.audioInit && vault.audioChunks.length);
    if (!hasMuxed && !hasSep) {
      setStatus('No watched MSE chunks yet. Play for 1-2s first.');
      return;
    }
    const ms = new win.MediaSource();
    const url = NativeCreateURL.call(win.URL, ms);
    ms.addEventListener('sourceopen', () => {
      const feed = (mime, init, chunks) => {
        if (!init || !chunks.length || !win.MediaSource.isTypeSupported(mime)) return;
        const sb = ms.addSourceBuffer(mime);
        const list = [init, ...chunks];
        let idx = 0;
        const next = () => {
          if (idx < list.length && !sb.updating) {
            try { NativeAppend.call(sb, list[idx++]); } catch (_) {}
          } else if (idx >= list.length && !sb.updating) {
            safe(() => { if (ms.readyState === 'open') ms.endOfStream(); });
          }
        };
        sb.addEventListener('updateend', next);
        next();
      };
      if (hasMuxed) feed(vault.muxedMime || 'video/mp4; codecs="avc1.42E01E, mp4a.40.2"', vault.muxedInit, vault.muxedChunks);
      else {
        if (vault.videoInit && vault.videoChunks.length) feed(vault.videoMime || 'video/mp4; codecs="avc1.4d401f"', vault.videoInit, vault.videoChunks);
        if (vault.audioInit && vault.audioChunks.length) feed(vault.audioMime || 'audio/mp4; codecs="mp4a.40.2"', vault.audioInit, vault.audioChunks);
      }
    });
    activeVideo.src = url;
    activeVideo.play().catch(() => {});
    setStatus('Replaying watched segments strictly from local memory (0 internet)!');
  }

  function exportWatchedMuxed() {
    if (vault.drmDetected) { setStatus('DRM protected stream: raw MSE bytes are encrypted.'); return; }
    if (vault.muxedInit && vault.muxedChunks.length) {
      const isWebm = isWebmInit(vault.muxedInit);
      const data = concatBytes([vault.muxedInit, ...vault.muxedChunks]);
      triggerBlobDownload(new Blob([data], { type: isWebm ? 'video/webm' : 'video/mp4' }),
        safeFilename(document.title + '-watched', isWebm ? '.webm' : '.mp4'));
      setStatus('Saved muxed watched video (0 internet)!');
      return;
    }
    if (vault.videoInit && vault.videoChunks.length && vault.audioInit && vault.audioChunks.length) {
      if (isFmp4Init(vault.videoInit) && isFmp4Init(vault.audioInit)) {
        const merged = muxFmp4(vault.videoInit, vault.videoChunks, vault.audioInit, vault.audioChunks);
        if (merged) {
          triggerBlobDownload(new Blob([merged], { type: 'video/mp4' }), safeFilename(document.title + '-watched', '.mp4'));
          setStatus('Saved Watched Video + Audio as real MP4!');
          return;
        }
      }
      exportSeparateTracks();
      return;
    }
    if (vault.videoInit && vault.videoChunks.length) {
      const isWebm = isWebmInit(vault.videoInit);
      triggerBlobDownload(new Blob([concatBytes([vault.videoInit, ...vault.videoChunks])]),
        safeFilename(document.title + '-watched-video', isWebm ? '.webm' : '.mp4'));
      setStatus('Saved watched video buffer.');
      return;
    }
    setStatus('No watched chunks yet. Play 1-2s first.');
  }

  function exportWatchedAudioOnly() {
    if (vault.drmDetected) { setStatus('DRM protected stream: audio cannot be decrypted.'); return; }
    if (vault.audioInit && vault.audioChunks.length) {
      const isWebm = isWebmInit(vault.audioInit);
      const data = concatBytes([vault.audioInit, ...vault.audioChunks]);
      triggerBlobDownload(new Blob([data], { type: isWebm ? 'audio/webm' : 'audio/mp4' }),
        safeFilename(document.title + '-watched-audio', isWebm ? '.webm' : '.m4a'));
      setStatus('Watched Audio-Only saved (0 internet)!');
      return;
    }
    if (vault.muxedInit && vault.muxedChunks.length && isFmp4Init(vault.muxedInit)) {
      const stripped = extractAudioOnlyFmp4(vault.muxedInit, vault.muxedChunks);
      if (stripped) {
        triggerBlobDownload(new Blob([stripped], { type: 'audio/mp4' }), safeFilename(document.title + '-watched-audio', '.m4a'));
        setStatus('Extracted Watched Audio-Only cleanly!');
        return;
      }
    }
    setStatus('No watched audio captured yet. Play 1-2s first.');
  }

  function exportSeparateTracks() {
    if (vault.videoInit && vault.videoChunks.length) {
      const ext = isWebmInit(vault.videoInit) ? '.webm' : '.mp4';
      triggerBlobDownload(new Blob([concatBytes([vault.videoInit, ...vault.videoChunks])]), safeFilename(document.title + '-video', ext));
    }
    if (vault.audioInit && vault.audioChunks.length) {
      const ext = isWebmInit(vault.audioInit) ? '.webm' : '.m4a';
      triggerBlobDownload(new Blob([concatBytes([vault.audioInit, ...vault.audioChunks])]), safeFilename(document.title + '-audio', ext));
    }
    setStatus('Saved Video + Audio files directly.');
  }

  async function exportFullSessionStitched(allSites) {
    setStatus(allSites ? 'جاري تجهيز جلسات كل المواقع...' : 'جاري تجهيز جلسة الموقع...');
    await flushCurrentClipToIDB(true);
    const siteClips = await getAllPersistedClips();
    const gmClips = allSites ? await loadAllGlobalGmClips() : [];
    const byId = new Map();
    for (const c of siteClips) byId.set(c.id, c);
    for (const c of gmClips) if (!byId.has(c.id)) byId.set(c.id, c);
    const allClips = [...byId.values()].sort((a, b) => a.createdAt - b.createdAt);
    if (!allClips.length) { setStatus('لا توجد جلسات محفوظة بعد.'); return; }
    // Encrypted segments remain in both vaults, but are not falsely labelled as a decrypted MP4 export.
    const protectedCount = allClips.filter(c => c.drmDetected).length;
    const clips = allClips.filter(c => !c.drmDetected);
    const batches = stitchSessionChunks(clips);
    if (!batches.length) {
      setStatus('لا توجد مجموعة غير مشفرة قابلة للتجميع الآن. السجلات المشفرة محفوظة كما هي: ' + protectedCount + '.');
      return;
    }
    for (let i = 0; i < batches.length; i++) {
      const prefix = allSites ? 'full-session-all-sites' : 'full-session-site';
      const name = batches.length === 1
        ? prefix + '-' + Date.now() + batches[i].ext
        : prefix + '-part-' + (i + 1) + '-' + Date.now() + batches[i].ext;
      await saveRealVideoToDisk(batches[i].parts, name, batches[i].mime);
    }
    setStatus('تم تصدير ' + clips.length + ' جلسة غير مشفرة إلى ' + batches.length + ' ملف. والسجلات المشفرة المحفوظة: ' + protectedCount + '.');
  }

  async function fetchWithCacheReuse(url, rangeHdr = null) {
    const hit = await lookupCachedMediaWithRange(url, rangeHdr);
    if (hit && hit.data && hit.data.byteLength) {
      cacheHits++;
      cacheSavedBytes += hit.data.byteLength;
      return new Uint8Array(hit.data);
    }
    const buf = await gmFetchBytes(url, rangeHdr);
    // Storage exhaustion must never cancel an otherwise successful user-requested download.
    try { await idbPutSegment(buildCanonicalKey(url, rangeHdr), getVideoFingerprint(), 'application/octet-stream', buf); }
    catch (_) { /* download continues; the panel exposes persistence errors separately */ }
    return buf;
  }

  async function runConcurrentPool(items, concurrency, workerFn) {
    const out = new Array(items.length);
    let nextIdx = 0;
    const workers = Array.from({ length: Math.min(concurrency, items.length) }, async () => {
      while (true) {
        if (dlAbort && dlAbort.signal.aborted) throw new Error('Cancelled');
        const idx = nextIdx++;
        if (idx >= items.length) return;
        out[idx] = await workerFn(items[idx], idx);
      }
    });
    await Promise.all(workers);
    return out;
  }

  function parseByteRangeTag(raw, prevEnd) {
    const m = /^(\d+)(?:@(\d+))?$/.exec(raw.trim());
    if (!m) return null;
    const len = Number(m[1]);
    const offset = m[2] !== undefined ? Number(m[2]) : prevEnd;
    return { rangeHdr: 'bytes=' + offset + '-' + (offset + len - 1), nextEnd: offset + len };
  }

  function parseHlsIv(value, sequenceNumber) {
    if (value && /^0x[0-9a-f]{1,32}$/i.test(value)) {
      const hex = value.slice(2).padStart(32, '0');
      const iv = new Uint8Array(16);
      for (let i = 0; i < 16; i++) iv[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
      return iv;
    }
    const iv = new Uint8Array(16);
    let n = BigInt(Math.max(0, Number(sequenceNumber) || 0));
    for (let i = 15; i >= 0 && n > 0n; i--) { iv[i] = Number(n & 255n); n >>= 8n; }
    return iv;
  }

  async function fetchHlsPlaylistChunks(playlistUrl, labelPrefix) {
    const text = await gmFetchText(playlistUrl);
    const lines = text.split(/\r?\n/).map(l => l.trim());
    const segs = [];
    let mapUrl = null, mapRange = null, mapKey = null;
    let currentKey = { method: 'NONE', uri: null, iv: null, keyFormat: 'identity' };
    let mediaSequence = 0, pendingRange = null, prevRangeEnd = 0;

    for (const line of lines) {
      if (line.startsWith('#EXT-X-MEDIA-SEQUENCE:')) {
        mediaSequence = Number(line.slice(22).trim()) || 0;
      } else if (line.startsWith('#EXT-X-MAP:')) {
        const attrs = parseAttrs(line.slice(11));
        if (attrs.URI) mapUrl = resolveUrl(playlistUrl, attrs.URI);
        if (attrs.BYTERANGE) {
          const range = parseByteRangeTag(attrs.BYTERANGE, 0);
          if (range) mapRange = range.rangeHdr;
        }
        mapKey = { ...currentKey };
      } else if (line.startsWith('#EXT-X-KEY:')) {
        const attrs = parseAttrs(line.slice(11));
        const method = attrs.METHOD || 'NONE';
        currentKey = {
          method,
          uri: attrs.URI && method !== 'NONE' ? resolveUrl(playlistUrl, attrs.URI) : null,
          iv: attrs.IV || null,
          keyFormat: attrs.KEYFORMAT || 'identity',
        };
      } else if (line.startsWith('#EXT-X-BYTERANGE:')) {
        const range = parseByteRangeTag(line.slice(17), prevRangeEnd);
        if (range) { pendingRange = range.rangeHdr; prevRangeEnd = range.nextEnd; }
      } else if (line && !line.startsWith('#')) {
        segs.push({ url: resolveUrl(playlistUrl, line), rangeHdr: pendingRange,
          key: { ...currentKey }, sequence: mediaSequence + segs.length });
        pendingRange = null;
      }
    }
    if (!segs.length) throw new Error('No segments in HLS playlist');
    const keyCache = new Map();
    const loadKey = async keyInfo => {
      if (!keyInfo || keyInfo.method === 'NONE') return null;
      if (keyInfo.method !== 'AES-128' || keyInfo.keyFormat !== 'identity' || !keyInfo.uri) {
        throw new Error('تعذر استخدام نوع تشفير HLS هذا؛ تم دعم AES-128/Identity مع تدوير المفاتيح');
      }
      if (!win.crypto || !win.crypto.subtle) throw new Error('WebCrypto غير متاح لفك AES-128 في هذا المتصفح');
      if (!keyCache.has(keyInfo.uri)) {
        const rawKey = await gmFetchBytes(keyInfo.uri, null);
        if (rawKey.byteLength !== 16) throw new Error('مفتاح AES-128 لا يحتوي على 16 بايت');
        keyCache.set(keyInfo.uri, await win.crypto.subtle.importKey('raw', rawKey, { name: 'AES-CBC' }, false, ['decrypt']));
      }
      return keyCache.get(keyInfo.uri);
    };
    let initBytes = mapUrl ? await fetchWithCacheReuse(mapUrl, mapRange) : null;
    if (initBytes && mapKey && mapKey.method !== 'NONE') {
      const mapCryptoKey = await loadKey(mapKey);
      initBytes = new Uint8Array(await win.crypto.subtle.decrypt({ name: 'AES-CBC', iv: parseHlsIv(mapKey.iv, mediaSequence) }, mapCryptoKey, initBytes));
    }
    let doneCount = 0;
    const chunks = await runConcurrentPool(segs, 4, async seg => {
      let bytes = await fetchWithCacheReuse(seg.url, seg.rangeHdr);
      if (seg.key && seg.key.method !== 'NONE') {
        const cryptoKey = await loadKey(seg.key);
        const iv = parseHlsIv(seg.key.iv, seg.sequence);
        bytes = new Uint8Array(await win.crypto.subtle.decrypt({ name: 'AES-CBC', iv }, cryptoKey, bytes));
      }
      doneCount++;
      if (doneCount % 3 === 0 || doneCount === segs.length) {
        dlStatus = labelPrefix + ' ' + doneCount + '/' + segs.length + ' (الموجود بالكاش يعاد استخدامه)';
        panelDirty = true;
        refreshUI();
      }
      return bytes;
    });
    return { initBytes, chunks, isFmp4: Boolean(mapUrl), segmentCount: segs.length };
  }

  async function downloadHlsStream(playlistUrl, audioOnly = false) {
    dlAbort = new AbortController(); dlDownloading = true;
    setStatus((audioOnly ? 'Fetching full HLS audio' : 'Fetching full HLS video') + '...');
    try {
      const { initBytes, chunks, isFmp4 } = await fetchHlsPlaylistChunks(playlistUrl, audioOnly ? 'Audio HLS' : 'Video HLS');
      const all = initBytes ? [initBytes, ...chunks] : chunks;
      let out = concatBytes(all);
      if (audioOnly && initBytes && isFmp4Init(initBytes)) {
        const stripped = extractAudioOnlyFmp4(initBytes, chunks);
        if (stripped) out = stripped;
      }
      const ext = audioOnly ? (isFmp4 ? '.m4a' : '.aac') : (isFmp4 ? '.mp4' : '.ts');
      const mime = audioOnly ? 'audio/mp4' : (isFmp4 ? 'video/mp4' : 'video/mp2t');
      await saveRealVideoToDisk(out, safeFilename(document.title, ext), mime);
      setStatus('Downloaded ' + chunks.length + ' segments directly!');
    } catch (e) { setStatus('HLS download: ' + e.message); }
    dlAbort = null; dlDownloading = false; refreshUI();
  }

  async function downloadHlsMasterFull(stream, audioOnly = false) {
    dlAbort = new AbortController(); dlDownloading = true;
    setStatus('Preparing HLS Master download...');
    try {
      const sorted = [...stream.variants].sort((a, b) => {
        if (cfg.av1Mode !== 'off') {
          const avDiff = (b.isAv1 ? 1 : 0) - (a.isAv1 ? 1 : 0);
          if (avDiff !== 0) return avDiff;
        }
        return b.bandwidth - a.bandwidth;
      });
      const bestV = sorted[0];
      const matchedA = stream.audioTracks.find(a => a.groupId && bestV && a.groupId === bestV.audioGroup) || stream.audioTracks[0] || null;
      if (audioOnly) {
        if (matchedA) await downloadHlsStream(matchedA.url, true);
        else if (bestV) await downloadHlsStream(bestV.url, true);
        return;
      }
      const vData = await fetchHlsPlaylistChunks(bestV.url, 'HLS Video');
      if (matchedA && vData.initBytes && isFmp4Init(vData.initBytes)) {
        const aData = await fetchHlsPlaylistChunks(matchedA.url, 'HLS Audio');
        if (aData.initBytes && isFmp4Init(aData.initBytes)) {
          const muxed = muxFmp4(vData.initBytes, vData.chunks, aData.initBytes, aData.chunks);
          if (muxed) {
            await saveRealVideoToDisk(muxed, safeFilename(document.title, '.mp4'), 'video/mp4');
            setStatus('Full HLS Video + Audio saved!');
            dlAbort = null; dlDownloading = false; return;
          }
        }
      }
      const fallback = concatBytes(vData.initBytes ? [vData.initBytes, ...vData.chunks] : vData.chunks);
      await saveRealVideoToDisk(fallback, safeFilename(document.title, vData.isFmp4 ? '.mp4' : '.ts'), vData.isFmp4 ? 'video/mp4' : 'video/mp2t');
      setStatus('Full HLS saved!');
    } catch (e) { setStatus('HLS Master: ' + e.message); }
    dlAbort = null; dlDownloading = false; refreshUI();
  }

  async function downloadDashStream(stream, audioOnly = false) {
    dlAbort = new AbortController(); dlDownloading = true;
    setStatus('تحليل DASH وتجهيز المقاطع الموجودة والناقصة...');
    try {
      const xml = stream.raw || stream.xml || await gmFetchText(stream.url);
      const videoPlan = audioOnly ? null : (stream.plan && !stream.plan.isAudio ? stream.plan : parseDashDownloadPlan(xml, stream.url, false));
      let audioPlan = stream.audioPlan || null;
      if (!audioPlan) { try { audioPlan = parseDashDownloadPlan(xml, stream.url, true); } catch (_) { audioPlan = null; } }
      const fetchPlan = async (plan, label) => {
        if (!plan) return null;
        if (plan.directUrl) {
          const direct = await fetchWithCacheReuse(plan.directUrl, plan.mediaRange || null);
          return { direct, init: null, chunks: [], codecs: plan.codecs || '', isAudio: plan.isAudio };
        }
        const init = plan.initUrl ? await fetchWithCacheReuse(plan.initUrl, plan.initRange || null) : new Uint8Array(0);
        let done = 0;
        const chunks = await runConcurrentPool(plan.segments || [], 4, async part => {
          const bytes = await fetchWithCacheReuse(part.url, part.rangeHdr || null);
          done++;
          if (done % 4 === 0 || done === plan.segments.length) {
            dlStatus = label + ' ' + done + '/' + plan.segments.length + ' (' + (plan.segments.length - done) + ' مقطع متبقٍ)';
            panelDirty = true; refreshUI();
          }
          return bytes;
        });
        return { init, chunks, codecs: plan.codecs || '', isAudio: plan.isAudio };
      };
      if (audioOnly) {
        if (!audioPlan) throw new Error('لا يحتوي هذا البث على مسار صوت منفصل قابل للتنزيل');
        const audio = await fetchPlan(audioPlan, 'DASH Audio');
        if (!audio) throw new Error('لم يتم العثور على مسار صوت صالح داخل MPD');
        if (audio.direct) {
          await saveRealVideoToDisk(audio.direct, safeFilename(document.title + ' (Audio)', '.m4a'), 'audio/mp4');
        } else {
          const bytes = concatBytes([...(audio.init && audio.init.byteLength ? [audio.init] : []), ...audio.chunks]);
          await saveRealVideoToDisk(bytes, safeFilename(document.title + ' (Audio)', '.m4a'), 'audio/mp4');
        }
        setStatus('تم تجهيز وتنزيل مسار DASH الصوتي مع إعادة استخدام الأجزاء المحفوظة.');
      } else {
        const video = await fetchPlan(videoPlan, 'DASH Video');
        if (!video) throw new Error('لم يتم العثور على مسار فيديو صالح داخل MPD');
        if (video.direct) {
          await saveRealVideoToDisk(video.direct, safeFilename(document.title, '.mp4'), 'video/mp4');
          setStatus('تم تنزيل ملف الفيديو المباشر من DASH.');
        } else {
          const audio = audioPlan ? await fetchPlan(audioPlan, 'DASH Audio') : null;
          let muxed = null;
          if (audio && !audio.direct && video.init && audio.init && video.chunks.length && audio.chunks.length) {
            muxed = muxFmp4(video.init, video.chunks, audio.init, audio.chunks);
          }
          if (muxed) {
            await saveRealVideoToDisk(muxed, safeFilename(document.title, '.mp4'), 'video/mp4');
            setStatus('تم تنزيل فيديو وصوت DASH بعد مطابقة المسارين وإعادة استخدام الأجزاء المحفوظة.');
          } else {
            const videoBytes = concatBytes([...(video.init && video.init.byteLength ? [video.init] : []), ...video.chunks]);
            await saveRealVideoToDisk(videoBytes, safeFilename(document.title + ' (Video)', '.mp4'), 'video/mp4');
            if (audio) {
              if (audio.direct) await saveRealVideoToDisk(audio.direct, safeFilename(document.title + ' (Audio)', '.m4a'), 'audio/mp4');
              else {
                const audioBytes = concatBytes([...(audio.init && audio.init.byteLength ? [audio.init] : []), ...audio.chunks]);
                await saveRealVideoToDisk(audioBytes, safeFilename(document.title + ' (Audio)', '.m4a'), 'audio/mp4');
              }
            }
            setStatus('حُفظت مسارات DASH كلٌ على حدة لأن مزج البنية/التوقيت لم يكن آمنًا؛ لم يتم إسقاط الصوت أو الفيديو.');
          }
        }
      }
    } catch (e) { setStatus('DASH download: ' + (e && e.message ? e.message : 'تعذر التنزيل')); }
    dlAbort = null; dlDownloading = false; refreshUI();
  }

  async function downloadDirectUrl(url, filename, audioOnly = false, actualMime = '') {
    dlAbort = new AbortController(); dlDownloading = true;
    setStatus(audioOnly ? 'Downloading & extracting audio-only...' : 'Downloading full file directly...');
    try {
      const bytes = await fetchWithCacheReuse(url);
      if (audioOnly && isFmp4Init(bytes)) {
        const boxes = parseBoxes(bytes);
        const moov = boxes.find(b => b.type === 'moov');
        if (moov) {
          const hasMoof = boxes.some(b => b.type === 'moof');
          const stripped = hasMoof
            ? extractAudioOnlyFmp4(bytes.slice(0, moov.end), [bytes.slice(moov.end)])
            : extractAudioOnlyFmp4(bytes, []);
          if (stripped) {
            await saveRealVideoToDisk(stripped, safeFilename(document.title + ' (Audio)', '.m4a'), 'audio/mp4');
            setStatus('Full Audio-Only extracted & saved!');
            dlAbort = null; dlDownloading = false; return;
          }
        }
      }
      await saveRealVideoToDisk(bytes, filename || safeFilename(document.title, audioOnly ? '.m4a' : '.mp4'), audioOnly ? 'audio/mp4' : (actualMime || 'video/mp4'));
      setStatus('Download complete!');
    } catch (e) {
      if (typeof GM_download === 'function') {
        GM_download({ url, name: filename || 'video.mp4', saveAs: true });
        setStatus('Downloading via Tampermonkey Download Manager...');
      } else {
        // NEVER use target="_blank" to redirect to a page! Save cleanly or report.
        setStatus('Download failed (' + (e.message || 'CORS') + ') — install in Tampermonkey or use Save Watched.');
      }
    }
    dlAbort = null; dlDownloading = false; refreshUI();
  }

  let downloadAnalysis = { items: [], skipped: 0, checkedAt: 0, status: 'لم يبدأ التحليل' };
  let downloadAnalysisBusy = false;

  function parseHeaderMap(raw) {
    const out = {};
    String(raw || '').split(/\r?\n/).forEach(line => {
      const i = line.indexOf(':');
      if (i > 0) out[line.slice(0, i).trim().toLowerCase()] = line.slice(i + 1).trim();
    });
    return out;
  }

  function probeHttpHeaders(url, method = 'HEAD', range = null) {
    return new Promise(resolve => {
      let settled = false, req = null, ignoredRange = false;
      let latestStatus = 0, latestHeaders = {};
      const done = result => {
        if (settled) return;
        settled = true;
        if (req) activeGmReqs.delete(req);
        resolve(result);
      };
      if (typeof GM_xmlhttpRequest === 'function') {
        try {
          req = GM_xmlhttpRequest({
            method, url, timeout: 12000,
            headers: range ? { Range: range } : undefined,
            responseType: 'arraybuffer',
            onload: r => {
              const headers = parseHeaderMap(r.responseHeaders);
              done({ ok: r.status >= 200 && r.status < 400, status: r.status, headers,
                finalUrl: r.finalUrl || url, contentLength: Number(headers['content-length'] || 0),
                contentType: headers['content-type'] || '', acceptRanges: headers['accept-ranges'] || '',
                rangeHonored: r.status === 206 });
            },
            onprogress: e => {
              latestStatus = Number(e && (e.status || (e.target && e.target.status)) || latestStatus || 0);
              latestHeaders = parseHeaderMap(e && (e.responseHeaders || (e.target && e.target.responseHeaders)) || '');
              // A range probe should never download a whole large file merely to test the URL.
              if (range && Number(e && e.loaded || 0) > 128 * 1024 && req && typeof req.abort === 'function') {
                ignoredRange = true; safe(() => req.abort());
              }
            },
            onerror: () => done({ ok: false, status: latestStatus, error: 'network' }),
            ontimeout: () => done({ ok: false, status: latestStatus, error: 'timeout' }),
            onabort: () => done({
              // Some CDNs ignore Range and begin a 200 response. The abort after 128 KB
              // is still a valid reachability proof; it is not a complete size measurement.
              ok: Boolean(ignoredRange && latestStatus >= 200 && latestStatus < 400),
              status: latestStatus, headers: latestHeaders,
              finalUrl: url, contentLength: Number(latestHeaders['content-length'] || 0),
              contentType: latestHeaders['content-type'] || '', acceptRanges: latestHeaders['accept-ranges'] || '',
              rangeHonored: false, rangeIgnored: ignoredRange, error: ignoredRange ? 'range-ignored' : 'aborted'
            }),
          });
          if (req) activeGmReqs.add(req);
        } catch (_) { done({ ok: false, status: 0, error: 'request-error' }); }
      } else {
        fetch(url, { method, headers: range ? { Range: range } : undefined, credentials: 'include' })
          .then(r => done({ ok: r.ok, status: r.status, headers: Object.fromEntries(r.headers.entries()),
            finalUrl: r.url || url, contentLength: Number(r.headers.get('content-length') || 0),
            contentType: r.headers.get('content-type') || '', acceptRanges: r.headers.get('accept-ranges') || '',
            rangeHonored: r.status === 206 }))
          .catch(() => done({ ok: false, status: 0, error: 'fetch-failed' }));
      }
    });
  }

  async function probeDownloadAccess(url, alreadyCached = false) {
    if (alreadyCached) return { ok: true, status: 200, cached: true };
    let probe = await probeHttpHeaders(url, 'HEAD');
    if (probe.ok) return probe;
    // Many CDNs reject HEAD while allowing normal media GET requests.
    if ([0, 400, 403, 405, 501].includes(Number(probe.status)) || probe.error === 'network') {
      const ranged = await probeHttpHeaders(url, 'GET', 'bytes=0-0');
      if (ranged.ok && (ranged.status === 206 || ranged.contentType || ranged.rangeIgnored)) return ranged;
    }
    return probe;
  }

  async function hasCachedMedia(url, rangeHdr = null) {
    const db = await openVaultDB();
    if (!db) return false;
    const key = buildCanonicalKey(url, rangeHdr);
    return new Promise(resolve => {
      try {
        const tx = db.transaction('segments', 'readonly');
        const req = tx.objectStore('segments').getKey(key);
        req.onsuccess = () => resolve(req.result !== undefined);
        req.onerror = () => resolve(false);
      } catch (_) { resolve(false); }
    });
  }

  async function countCachedParts(parts) {
    if (!parts || !parts.length) return { cached: 0, total: 0 };
    let next = 0, cached = 0;
    const workers = Array.from({ length: Math.min(8, parts.length) }, async () => {
      while (true) {
        const i = next++;
        if (i >= parts.length) return;
        if (await hasCachedMedia(parts[i].url, parts[i].rangeHdr || null)) cached++;
      }
    });
    await Promise.all(workers);
    return { cached, total: parts.length };
  }

  async function inspectHlsDownloadSource(candidate) {
    let manifestText = await gmFetchText(candidate.url);
    let manifestUrl = candidate.url;
    let codec = '', bandwidth = 0, audioAvailable = false;
    let variants = [], audioTracks = [];
    const lines = manifestText.split(/\r?\n/).map(x => x.trim());
    if (lines.some(x => x.startsWith('#EXT-X-STREAM-INF:'))) {
      for (let i = 0; i < lines.length; i++) {
        if (lines[i].startsWith('#EXT-X-MEDIA:')) {
          const a = parseAttrs(lines[i].slice(13));
          if (a.TYPE === 'AUDIO' && a.URI) audioTracks.push({ name: a.NAME || a.LANGUAGE || 'Audio', groupId: a['GROUP-ID'] || '', url: resolveUrl(manifestUrl, a.URI) });
        }
        if (!lines[i].startsWith('#EXT-X-STREAM-INF:')) continue;
        const a = parseAttrs(lines[i].slice(18));
        let uri = '';
        for (let j = i + 1; j < lines.length; j++) if (lines[j] && !lines[j].startsWith('#')) { uri = lines[j]; break; }
        if (!uri) continue;
        variants.push({ url: resolveUrl(manifestUrl, uri), bandwidth: Number(a.BANDWIDTH || 0),
          codecs: a.CODECS || '', resolution: a.RESOLUTION || '', audioGroup: a.AUDIO || '', isAv1: /av01/i.test(a.CODECS || '') });
      }
      const av1 = variants.filter(v => v.isAv1);
      const chosenPool = cfg.av1Mode === 'force' ? av1 : (cfg.av1Mode === 'off' ? variants : (av1.length ? av1 : variants));
      if (!chosenPool.length) throw new Error('لا توجد نسخة AV1 داخل قائمة البث الحالية');
      chosenPool.sort((a, b) => b.bandwidth - a.bandwidth);
      const selected = chosenPool[0];
      manifestUrl = selected.url; codec = selected.codecs; bandwidth = selected.bandwidth;
      audioAvailable = audioTracks.length > 0;
      manifestText = await gmFetchText(manifestUrl);
    }
    if (!manifestText.includes('#EXTM3U')) throw new Error('الاستجابة ليست قائمة HLS صالحة');
    const mediaLines = manifestText.split(/\r?\n/).map(x => x.trim());
    const parts = [];
    let duration = 0, pendingRange = null, previousRangeEnd = 0, unsupportedEncryption = false;
    for (const line of mediaLines) {
      if (line.startsWith('#EXTINF:')) {
        const d = Number.parseFloat(line.slice(8).split(',')[0]);
        if (Number.isFinite(d)) duration += d;
      } else if (line.startsWith('#EXT-X-BYTERANGE:')) {
        const br = parseByteRangeTag(line.slice(17), previousRangeEnd);
        if (br) { pendingRange = br.rangeHdr; previousRangeEnd = br.nextEnd; }
      } else if (line.startsWith('#EXT-X-KEY:')) {
        const a = parseAttrs(line.slice(11));
        if (a.METHOD && a.METHOD !== 'NONE' && (a.METHOD !== 'AES-128' || (a.KEYFORMAT && a.KEYFORMAT !== 'identity') || !a.URI)) unsupportedEncryption = true;
      } else if (line && !line.startsWith('#')) {
        parts.push({ url: resolveUrl(manifestUrl, line), rangeHdr: pendingRange });
        pendingRange = null;
      }
    }
    if (!parts.length) throw new Error('قائمة HLS لا تحتوي على مقاطع قابلة للتنزيل');
    if (unsupportedEncryption) throw new Error('نوع التشفير يحتاج مسار فك تشفير غير متاح في هذا المحلل');
    const cached = await countCachedParts(parts);
    const firstCached = await hasCachedMedia(parts[0].url, parts[0].rangeHdr || null);
    const firstProbe = await probeDownloadAccess(parts[0].url, firstCached);
    if (!firstProbe.ok) throw new Error('تعذر التحقق من إمكانية الوصول إلى أول مقطع HLS');
    let sizeBytes = bandwidth && duration ? Math.round(bandwidth * duration / 8) : 0;
    let sizeIsEstimate = Boolean(sizeBytes);
    if (!sizeBytes && firstProbe.contentLength) { sizeBytes = firstProbe.contentLength * parts.length; sizeIsEstimate = true; }
    return { type: 'hls', downloadUrl: candidate.url, mediaUrl: manifestUrl, title: document.title,
      codec, bandwidth, duration, sizeBytes, sizeIsEstimate, segmentCount: parts.length,
      cachedSegments: cached.cached, remainingSegments: parts.length - cached.cached,
      audioAvailable, variants, audioTracks, parts, status: 'verified' };
  }

  function parseIsoDuration(value) {
    const m = /^P(?:(\d+(?:\.\d+)?)D)?(?:T(?:(\d+(?:\.\d+)?)H)?(?:(\d+(?:\.\d+)?)M)?(?:(\d+(?:\.\d+)?)S)?)?$/i.exec(value || '');
    if (!m) return 0;
    return Number(m[1] || 0) * 86400 + Number(m[2] || 0) * 3600 + Number(m[3] || 0) * 60 + Number(m[4] || 0);
  }

  function getXmlChildren(node, localName) {
    return Array.from(node ? node.getElementsByTagNameNS('*', localName) : []);
  }

  function findDirectXmlChild(node, localName) {
    return Array.from(node && node.children ? node.children : []).find(x => x.localName === localName) || null;
  }

  function expandDashTemplate(template, id, bandwidth, number, time) {
    return String(template || '').replace(/\$\$/g, '\u0000')
      .replace(/\$RepresentationID\$/g, String(id))
      .replace(/\$Bandwidth\$/g, String(bandwidth))
      .replace(/\$Number(?:%0(\d+)d)?\$/g, (_, width) => width ? String(number).padStart(Number(width), '0') : String(number))
      .replace(/\$Time(?:%0(\d+)d)?\$/g, (_, width) => width ? String(time).padStart(Number(width), '0') : String(time))
      .replace(/\u0000/g, '$');
  }

  function parseDashDownloadPlan(xmlText, manifestUrl, audioOnly = false) {
    const doc = new DOMParser().parseFromString(xmlText, 'application/xml');
    if (doc.querySelector('parsererror') || !doc.documentElement || doc.documentElement.localName !== 'MPD') throw new Error('ملف DASH غير صالح');
    const mpd = doc.documentElement;
    if (getXmlChildren(mpd, 'ContentProtection').length) throw new Error('المصدر يعلن حماية DRM؛ لن أتعامل مع مفاتيح الحماية');
    const totalDuration = parseIsoDuration(mpd.getAttribute('mediaPresentationDuration') || '');
    const periods = getXmlChildren(mpd, 'Period');
    const period = periods[0] || mpd;
    const periodDuration = parseIsoDuration(period.getAttribute && period.getAttribute('duration') || '') || totalDuration;
    const baseOf = (node, parent) => {
      const base = findDirectXmlChild(node, 'BaseURL');
      return base && base.textContent.trim() ? resolveUrl(parent, base.textContent.trim()) : parent;
    };
    const mpdBase = baseOf(mpd, manifestUrl);
    const periodBase = baseOf(period, mpdBase);
    const mpdTemplate = findDirectXmlChild(mpd, 'SegmentTemplate');
    const periodTemplate = findDirectXmlChild(period, 'SegmentTemplate') || mpdTemplate;
    const mpdList = findDirectXmlChild(mpd, 'SegmentList');
    const periodList = findDirectXmlChild(period, 'SegmentList') || mpdList;
    const mpdBaseSeg = findDirectXmlChild(mpd, 'SegmentBase');
    const periodBaseSeg = findDirectXmlChild(period, 'SegmentBase') || mpdBaseSeg;
    const reps = [];
    for (const adapt of getXmlChildren(period, 'AdaptationSet')) {
      const contentType = String(adapt.getAttribute('contentType') || adapt.getAttribute('mimeType') || '').toLowerCase();
      const adaptCodecHint = [adapt.getAttribute('codecs') || '', ...Array.from(adapt.children || []).filter(x => x.localName === 'Representation').map(x => x.getAttribute('codecs') || '')].join(' ');
      const isAudio = /audio/.test(contentType) || (/mp4a|opus|vorbis|ac-3|ec-3/i.test(adaptCodecHint) && !/av01|avc1|avc3|vp0?9|hev1|hvc1/i.test(adaptCodecHint));
      if (audioOnly !== isAudio) continue;
      const adaptBase = baseOf(adapt, periodBase);
      const adaptTemplate = findDirectXmlChild(adapt, 'SegmentTemplate') || periodTemplate;
      const adaptList = findDirectXmlChild(adapt, 'SegmentList') || periodList;
      const adaptBaseSeg = findDirectXmlChild(adapt, 'SegmentBase') || periodBaseSeg;
      const adaptReps = Array.from(adapt.children || []).filter(x => x.localName === 'Representation');
      for (const rep of adaptReps) {
        const id = rep.getAttribute('id') || '1';
        const bw = Number(rep.getAttribute('bandwidth') || 0);
        const codecs = rep.getAttribute('codecs') || adapt.getAttribute('codecs') || '';
        const repBase = baseOf(rep, adaptBase);
        const template = findDirectXmlChild(rep, 'SegmentTemplate') || adaptTemplate;
        const list = findDirectXmlChild(rep, 'SegmentList') || adaptList;
        const segBase = findDirectXmlChild(rep, 'SegmentBase') || adaptBaseSeg;
        let plan = { id, bandwidth: bw, codecs, isAv1: /av01/i.test(codecs), isAudio, baseUrl: repBase, initUrl: null, initRange: null, segments: [], directUrl: null };
        if (template) {
          const timescale = Number(template.getAttribute('timescale') || 1);
          const startNumber = Number(template.getAttribute('startNumber') || 1);
          const durationUnits = Number(template.getAttribute('duration') || 0);
          const initTpl = template.getAttribute('initialization') || '';
          const mediaTpl = template.getAttribute('media') || '';
          if (initTpl) plan.initUrl = resolveUrl(repBase, expandDashTemplate(initTpl, id, bw, startNumber, 0));
          const timeline = findDirectXmlChild(template, 'SegmentTimeline');
          let number = startNumber;
          if (timeline && mediaTpl) {
            const ss = Array.from(timeline.children || []).filter(x => x.localName === 'S');
            for (let i = 0; i < ss.length && plan.segments.length < 5000; i++) {
              const item = ss[i];
              const t = Number(item.getAttribute('t') || 0);
              const d = Number(item.getAttribute('d') || 0);
              let repeat = Number(item.getAttribute('r') || 0);
              if (repeat < 0) {
                const nextT = ss[i + 1] ? Number(ss[i + 1].getAttribute('t') || 0) : Math.round(periodDuration * timescale);
                repeat = d > 0 ? Math.max(0, Math.ceil((nextT - (t || 0)) / d) - 1) : 0;
              }
              for (let n = 0; n <= repeat && plan.segments.length < 5000; n++) {
                const time = t + n * d;
                const rel = expandDashTemplate(mediaTpl, id, bw, number++, time);
                plan.segments.push({ url: resolveUrl(repBase, rel), rangeHdr: null });
              }
            }
          } else if (mediaTpl && durationUnits > 0 && periodDuration > 0) {
            const count = Math.min(5000, Math.ceil(periodDuration * timescale / durationUnits));
            for (let n = 0; n < count; n++) {
              const time = n * durationUnits;
              const rel = expandDashTemplate(mediaTpl, id, bw, number++, time);
              plan.segments.push({ url: resolveUrl(repBase, rel), rangeHdr: null });
            }
          }
        } else if (list) {
          const init = findDirectXmlChild(list, 'Initialization');
          if (init && init.getAttribute('sourceURL')) plan.initUrl = resolveUrl(repBase, init.getAttribute('sourceURL'));
          if (init && init.getAttribute('range')) plan.initRange = 'bytes=' + init.getAttribute('range').replace('-', '-');
          for (const seg of Array.from(list.children || []).filter(x => x.localName === 'SegmentURL')) {
            const media = seg.getAttribute('media');
            if (!media) continue;
            const range = seg.getAttribute('mediaRange');
            plan.segments.push({ url: resolveUrl(repBase, media), rangeHdr: range ? 'bytes=' + range : null });
          }
        } else if (segBase) {
          const init = findDirectXmlChild(segBase, 'Initialization');
          if (init && init.getAttribute('range')) plan.initRange = 'bytes=' + init.getAttribute('range');
          plan.directUrl = repBase;
        } else {
          // A representation with a BaseURL and no segment addressing is a single progressive file.
          if (repBase && repBase !== periodBase && repBase !== manifestUrl) plan.directUrl = repBase;
        }
        if (plan.directUrl || plan.segments.length) reps.push(plan);
      }
    }
    const av1 = reps.filter(x => x.isAv1);
    const pool = cfg.av1Mode === 'force' && !audioOnly ? av1 : (cfg.av1Mode === 'off' || audioOnly ? reps : (av1.length ? av1 : reps));
    if (!pool.length) throw new Error(audioOnly ? 'لا توجد مسارات صوت مستقلة في MPD' : (cfg.av1Mode === 'force' ? 'لا توجد نسخة AV1 في MPD الحالي' : 'لم يتم العثور على تمثيل DASH قابل للتنزيل'));
    pool.sort((a, b) => b.bandwidth - a.bandwidth);
    return pool[0];
  }

  async function inspectDashDownloadSource(candidate) {
    const xml = await gmFetchText(candidate.url);
    if (!/<MPD[\s>]/i.test(xml)) throw new Error('الاستجابة ليست ملف DASH MPD صالحًا');
    const plan = parseDashDownloadPlan(xml, candidate.url, false);
    let audioPlan = null; try { audioPlan = parseDashDownloadPlan(xml, candidate.url, true); } catch (_) {}
    const duration = parseIsoDuration((/<MPD[^>]*mediaPresentationDuration=["']([^"']+)/i.exec(xml) || [])[1] || '');
    const parts = plan.segments || [];
    const cached = await countCachedParts(parts);
    const probeUrl = plan.initUrl || (parts[0] && parts[0].url) || plan.directUrl;
    const probe = probeUrl ? await probeDownloadAccess(probeUrl, await hasCachedMedia(probeUrl, plan.initRange || null)) : null;
    if (!probe || !probe.ok) throw new Error('تعذر إثبات الوصول إلى ملف التهيئة أو أول مقطع DASH');
    const sizeBytes = plan.bandwidth && duration ? Math.round(plan.bandwidth * duration / 8) : (probe.contentLength || 0);
    return { type: 'dash', downloadUrl: candidate.url, mediaUrl: candidate.url, title: document.title,
      codec: plan.codecs, bandwidth: plan.bandwidth, duration, sizeBytes, sizeIsEstimate: Boolean(plan.bandwidth && duration),
      segmentCount: parts.length, cachedSegments: cached.cached, remainingSegments: parts.length - cached.cached,
      audioAvailable: Boolean(audioPlan), audioPlan, plan, xml, status: 'verified' };
  }

  function makeDirectRangePlan(url, totalBytes, chunkBytes = 1024 * 1024) {
    const parts = [];
    for (let start = 0; start < totalBytes; start += chunkBytes) {
      const end = Math.min(totalBytes - 1, start + chunkBytes - 1);
      parts.push({ url, rangeHdr: 'bytes=' + start + '-' + end, start, end });
    }
    return parts;
  }

  async function inspectBlobDownloadSource(candidate) {
    // A page-created Blob URL is accessible only in its creating document context.
    // Fetch it here rather than passing it to GM_download or treating it as a network URL.
    const response = await fetch(candidate.url, { credentials: 'same-origin' });
    if (!response || !response.ok) throw new Error('تعذر قراءة Blob من الصفحة الحالية');
    let mime = String(response.headers.get('content-type') || candidate.mimeHint || '').toLowerCase();
    if (/text\/html/.test(mime)) throw new Error('استجابة Blob ليست ملف وسائط');
    const blob = await response.blob();
    if (!blob || !blob.size) throw new Error('Blob فارغ أو غير قابل للقراءة');
    mime = mime || String(blob.type || '').toLowerCase();
    const mediaType = /^audio\//.test(mime) || candidate.audioHint ? 'audio' : 'video';
    if (!/^audio\//.test(mime) && !/^video\//.test(mime) && !candidate.audioHint) throw new Error('نوع Blob غير معروف');
    return { type: 'blob', downloadUrl: candidate.url, title: document.title,
      codec: mime || mediaType.toUpperCase(), sizeBytes: blob.size, sizeIsEstimate: false,
      contentType: mime || (mediaType === 'audio' ? 'audio/webm' : 'video/webm'),
      segmentCount: 1, cachedSegments: 1, remainingSegments: 0,
      audioAvailable: mediaType === 'audio', status: 'verified', mediaType };
  }

  async function inspectDirectDownloadSource(candidate) {
    const cachedWhole = await hasCachedMedia(candidate.url, null);
    const probe = await probeDownloadAccess(candidate.url, cachedWhole);
    let rangeProbe = null;
    // Confirm byte-range support before showing partial-download / resume counters.
    if (probe.ok && probe.acceptRanges !== 'bytes' && probe.contentLength > 0 && !cachedWhole) {
      rangeProbe = await probeHttpHeaders(candidate.url, 'GET', 'bytes=0-0');
    }
    const responseSize = Number(probe.contentLength || 0);
    const contentRange = String((rangeProbe && rangeProbe.headers && rangeProbe.headers['content-range']) || (probe.headers && probe.headers['content-range']) || '');
    const rangeTotal = Number((/\/(\d+)\s*$/.exec(contentRange) || [])[1] || 0);
    const sizeBytes = responseSize > 1 ? responseSize : rangeTotal;
    const rangeSupported = Boolean((probe.acceptRanges || '').toLowerCase().includes('bytes') || probe.rangeHonored || (rangeProbe && rangeProbe.ok && rangeProbe.rangeHonored));
    const mime = String(probe.contentType || candidate.mimeHint || '').toLowerCase();
    const htmlResponse = /text\/html/.test(mime);
    const sourceLabel = String(candidate.source || candidate.label || '');
    const elementEvidence = /(?:VIDEO|AUDIO|SOURCE)\s+(?:src|data|href)|current source|media element/i.test(sourceLabel);
    const kindOkay = candidate.kind === 'audio'
      ? (/^audio\//.test(mime) || /\.(?:mp3|m4a|aac|ogg|opus|wav|flac)(?:$|\?)/i.test(candidate.url) || elementEvidence)
      : (/^video\//.test(mime) || /\.(?:mp4|m4v|webm|mov|mkv|avi|ogv|ts)(?:$|\?)/i.test(candidate.url)
        || /googlevideo\.com\/videoplayback/i.test(candidate.url) || elementEvidence);
    if (!probe.ok || htmlResponse || !kindOkay) throw new Error('لم يثبت فحص الرابط أنه ملف وسائط مباشر');
    const rangeParts = rangeSupported && sizeBytes > 0 ? makeDirectRangePlan(probe.finalUrl || candidate.url, sizeBytes) : [];
    const cached = rangeParts.length ? await countCachedParts(rangeParts) : { cached: cachedWhole ? 1 : 0, total: 1 };
    return { type: 'direct', downloadUrl: probe.finalUrl || candidate.url, title: document.title,
      codec: candidate.mimeHint || mime, sizeBytes, sizeIsEstimate: false,
      contentType: mime, segmentCount: rangeParts.length || 1,
      cachedSegments: cached.cached, remainingSegments: Math.max(0, cached.total - cached.cached),
      audioAvailable: candidate.kind === 'audio', rangeSupported, acceptRanges: probe.acceptRanges || '',
      rangeChunkBytes: 1024 * 1024, status: 'verified' };
  }

  async function inspectYoutubeDownloadSource() {
    // Only advertise a full YouTube download when both separate MP4 tracks
    // are present, signed, reachable, and have known byte lengths.
    const all = [...signedYtTracks.values(), ...inspectYouTubeFormatsFromPage()];
    const unique = new Map();
    for (const track of all) {
      const key = String(track.itag || '') + '|' + String(track.baseUrl || track.url || '');
      if (!unique.has(key)) unique.set(key, track);
    }
    const tracks = [...unique.values()];
    let videos = tracks.filter(x => x.kind === 'video' && (x.baseUrl || x.url) && Number(x.clen || x.contentLength || 0) > 0);
    let audios = tracks.filter(x => x.kind === 'audio' && (x.baseUrl || x.url) && Number(x.clen || x.contentLength || 0) > 0);
    const rankVideo = (a, b) => {
      if (cfg.av1Mode !== 'off') {
        const av = Number(Boolean(b.isAv1)) - Number(Boolean(a.isAv1));
        if (av) return av;
      }
      return Number(/mp4/i.test(b.mime || '')) - Number(/mp4/i.test(a.mime || '')) ||
        Number(b.bitrate || b.clen || 0) - Number(a.bitrate || a.clen || 0);
    };
    videos.sort(rankVideo);
    audios.sort((a, b) => {
      if (cfg.audioCodecMode === 'aac-compat') {
        const aac = Number(/mp4a/i.test(b.mime || '')) - Number(/mp4a/i.test(a.mime || ''));
        if (aac) return aac;
      }
      return Number(b.bitrate || b.clen || 0) - Number(a.bitrate || a.clen || 0);
    });
    if (cfg.av1Mode === 'force') videos = videos.filter(x => x.isAv1 || /av01/i.test(x.mime || ''));
    const verifyTrack = async track => {
      const url = track && (track.baseUrl || track.url);
      if (!url || !/mp4/i.test(track.mime || '')) return false;
      const probe = await probeDownloadAccess(url, await hasCachedMedia(url, null));
      const type = String(probe && probe.contentType || '').toLowerCase();
      return Boolean(probe && probe.ok && !/text\/html/.test(type) &&
        (/video\//.test(type) || /audio\//.test(type) || /googlevideo\.com\/videoplayback/i.test(url)));
    };
    let bestVideo = null, bestAudio = null;
    for (const track of videos.slice(0, 4)) { if (await verifyTrack(track)) { bestVideo = track; break; } }
    for (const track of audios.slice(0, 4)) { if (await verifyTrack(track)) { bestAudio = track; break; } }
    if (!bestVideo || !bestAudio) return null;

    const selected = [bestVideo, bestAudio];
    const sizeBytes = selected.reduce((sum, track) => sum + Number(track.clen || track.contentLength || 0), 0);
    if (!sizeBytes) return null;
    const chunkSize = 1024 * 1024;
    const rangeParts = [];
    for (const track of selected) {
      const baseUrl = track.baseUrl || track.url;
      const total = Number(track.clen || track.contentLength || 0);
      for (let start = 0; start < total; start += chunkSize) {
        const end = Math.min(total - 1, start + chunkSize - 1);
        const u = new URL(baseUrl);
        u.searchParams.set('range', start + '-' + end);
        rangeParts.push({ url: u.href, rangeHdr: null });
      }
    }
    const cached = await countCachedParts(rangeParts);
    return {
      type: 'youtube', downloadUrl: win.location.href, title: document.title,
      codec: selected.map(x => x.mime || '').join(' · '),
      sizeBytes, sizeIsEstimate: false,
      segmentCount: cached.total, cachedSegments: cached.cached,
      remainingSegments: Math.max(0, cached.total - cached.cached),
      audioAvailable: true, videoTracks: videos.length, audioTracks: audios.length,
      selectedVideo: bestVideo.qualityLabel || bestVideo.mime || 'Video',
      selectedAudio: bestAudio.mime || 'Audio', status: 'verified',
    };
  }

  async function analyzeDownloadSources() {
    if (downloadAnalysisBusy) return;
    downloadAnalysisBusy = true;
    downloadAnalysis = { items: [], skipped: 0, checkedAt: 0, status: 'جاري فحص الروابط والـManifests والتحقق من إمكانية التنزيل...' };
    panelDirty = true; refreshUI();
    try {
      const candidates = await scanCurrentPageForMedia();
      const results = [];
      let skipped = 0;
      for (const candidate of candidates) {
        if (candidate && candidate.kind === 'mediastream') results.push({ type: 'mediastream', status: 'verified', title: candidate.title || document.title,
          source: candidate.label, codec: 'MediaStream / WebRTC', sizeBytes: 0, sizeIsEstimate: false,
          stream: candidate.stream, mediaType: candidate.mediaType, segmentCount: 0, cachedSegments: 0, remainingSegments: 0 });
      }
      if (/youtube\.com|youtu\.be/.test(win.location.hostname)) {
        const yt = await inspectYoutubeDownloadSource();
        if (yt) results.push(yt);
      }
      for (const candidate of candidates) {
        if (!candidate || candidate.kind === 'segment') { skipped++; continue; }
        try {
          let result = null;
          if (candidate.kind === 'hls') result = await inspectHlsDownloadSource(candidate);
          else if (candidate.kind === 'dash') result = await inspectDashDownloadSource(candidate);
          else if (candidate.kind === 'video' || candidate.kind === 'audio') result = await inspectDirectDownloadSource(candidate);
          else if (candidate.kind === 'blob') result = await inspectBlobDownloadSource(candidate);
          if (result && !results.some(x => x.downloadUrl === result.downloadUrl || x.mediaUrl === result.mediaUrl)) {
            result.source = candidate.source || candidate.label || 'مصدر مكتشف';
            result.url = candidate.url;
            result.kind = candidate.kind;
            results.push(result);
          } else if (!result) skipped++;
        } catch (e) { skipped++; }
      }
      downloadAnalysis = { items: results, skipped, checkedAt: Date.now(),
        status: results.length ? 'تم التحقق من ' + results.length + ' مصدر/مصادر قابلة للتنزيل.' : 'لم يتم العثور على رابط تنزيل صالح بعد التحقق.' };
    } catch (e) {
      downloadAnalysis.status = 'فشل التحليل: ' + (e && e.message ? e.message : 'خطأ غير معروف');
    } finally {
      downloadAnalysisBusy = false;
      panelDirty = true; refreshUI();
    }
  }

  function startManagerDirectDownload(item) {
    if (!item || !item.downloadUrl || typeof GM_download !== 'function') return false;
    dlDownloading = true;
    setStatus('جاري إرسال الملف المباشر إلى مدير التنزيلات دون تحميله كاملًا في RAM...');
    try {
      const handle = GM_download({
        url: item.downloadUrl,
        name: safeFilename(item.title || document.title, (item.url.split('?')[0].match(/\.[a-z0-9]+$/i) || ['.mp4'])[0]),
        saveAs: true,
        headers: { Referer: win.location.href },
        onload: () => { dlDownloading = false; dlAbort = null; setStatus('اكتمل تنزيل الملف المباشر.'); },
        onerror: err => { dlDownloading = false; dlAbort = null; setStatus('فشل مدير التنزيلات: ' + (err && (err.error || err.message) || 'تعذر التنزيل')); },
        ontimeout: () => { dlDownloading = false; dlAbort = null; setStatus('انتهت مهلة تنزيل الملف المباشر.'); },
      });
      dlAbort = handle && typeof handle.abort === 'function' ? handle : null;
      return true;
    } catch (_) {
      dlDownloading = false; dlAbort = null;
      return false;
    }
  }

  async function downloadDirectByRanges(item) {
    dlAbort = new AbortController(); dlDownloading = true;
    setStatus('جاري استكمال الملف المباشر من الذاكرة وتنزيل النطاقات الناقصة فقط...');
    try {
      const ranges = makeDirectRangePlan(item.downloadUrl, item.sizeBytes, item.rangeChunkBytes || 1024 * 1024);
      let done = 0;
      const chunks = await runConcurrentPool(ranges, 3, async part => {
        const bytes = await fetchWithCacheReuse(part.url, part.rangeHdr);
        done++;
        if (done % 4 === 0 || done === ranges.length) {
          dlStatus = 'الملف المباشر: ' + done + '/' + ranges.length + ' نطاق';
          panelDirty = true; refreshUI();
        }
        return bytes;
      });
      const extension = (item.downloadUrl.split('?')[0].match(/\.([a-z0-9]+)$/i) || [,'mp4'])[1].toLowerCase();
      await saveRealVideoToDisk(chunks, safeFilename(item.title || document.title, '.' + extension), item.contentType || 'video/mp4');
      setStatus('اكتمل الملف المباشر؛ أُعيد استخدام ' + item.cachedSegments + ' نطاقًا محفوظًا وتنزيل النطاقات المتبقية.');
    } catch (e) { setStatus('تعذر استكمال النطاقات: ' + (e && e.message ? e.message : 'خطأ')); }
    dlAbort = null; dlDownloading = false; refreshUI();
  }

  let liveMediaRecorder = null;
  let liveMediaRecorderChunks = [];
  let liveMediaRecorderItem = null;

  function startLiveMediaStreamRecording(item) {
    const stream = item && item.stream;
    if (!stream || typeof MediaRecorder === 'undefined') { setStatus('تسجيل هذا البث غير مدعوم في المتصفح الحالي.'); return; }
    if (liveMediaRecorder && liveMediaRecorder.state !== 'inactive') { setStatus('يوجد تسجيل بث مباشر قيد التشغيل بالفعل.'); return; }
    const choices = ['video/webm;codecs=vp9,opus','video/webm;codecs=vp8,opus','video/webm','video/mp4'];
    const mimeType = choices.find(type => safe(() => MediaRecorder.isTypeSupported(type), false)) || '';
    let recorder;
    try { recorder = new MediaRecorder(stream, mimeType ? { mimeType } : undefined); }
    catch (e) { setStatus('تعذر بدء تسجيل البث: ' + (e.message || e)); return; }
    liveMediaRecorderChunks = [];
    liveMediaRecorderItem = item;
    liveMediaRecorder = recorder;
    recorder.ondataavailable = event => { if (event.data && event.data.size) liveMediaRecorderChunks.push(event.data); };
    recorder.onerror = event => { setStatus('حدث خطأ في تسجيل البث المباشر: ' + (event.error && event.error.message || 'خطأ تسجيل')); };
    recorder.onstop = async () => {
      try {
        const type = recorder.mimeType || mimeType || 'video/webm';
        const blob = new Blob(liveMediaRecorderChunks, { type });
        if (!blob.size) throw new Error('لم تصل بيانات تسجيل قابلة للحفظ');
        const ext = /mp4/i.test(type) ? '.mp4' : '.webm';
        await saveRealVideoToDisk(blob, safeFilename(item.title || document.title, ext), type);
        setStatus('تم حفظ تسجيل البث المباشر (' + bytesFmt(blob.size) + ').');
      } catch (e) { setStatus('تعذر حفظ تسجيل البث: ' + (e.message || e)); }
      liveMediaRecorder = null; liveMediaRecorderChunks = []; liveMediaRecorderItem = null;
      dlDownloading = false; panelDirty = true; refreshUI();
    };
    recorder.start(1000);
    dlDownloading = true;
    setStatus('بدأ تسجيل البث الحي من هذه اللحظة. اضغط إيقاف التسجيل لحفظ الملف.');
    panelDirty = true; refreshUI();
  }

  function stopLiveMediaStreamRecording() {
    if (liveMediaRecorder && liveMediaRecorder.state !== 'inactive') {
      try { liveMediaRecorder.stop(); setStatus('جاري إغلاق ملف تسجيل البث...'); }
      catch (e) { setStatus('تعذر إيقاف التسجيل: ' + (e.message || e)); }
    }
  }

  function startVerifiedDownload(item, audioOnly = false) {
    if (!item || item.status !== 'verified') return;
    if (item.type === 'mediastream') { startLiveMediaStreamRecording(item); return; }
    if (item.type === 'blob') {
      dlAbort = new AbortController(); dlDownloading = true;
      setStatus('جاري استخراج ملف Blob من الصفحة...');
      fetch(item.downloadUrl, { credentials: 'same-origin', signal: dlAbort.signal })
        .then(response => { if (!response.ok) throw new Error('Blob fetch failed'); return response.blob(); })
        .then(blob => saveRealVideoToDisk(blob, safeFilename(item.title || document.title, item.mediaType === 'audio' ? '.m4a' : (/mp4/i.test(blob.type) ? '.mp4' : '.webm')), item.contentType || blob.type || 'video/webm'))
        .then(() => setStatus('تم حفظ ملف Blob المحلي.'))
        .catch(e => setStatus('تعذر تنزيل Blob: ' + (e.message || e)))
        .finally(() => { dlAbort = null; dlDownloading = false; refreshUI(); });
      return;
    }
    if (item.type === 'youtube') { downloadYouTubeFull(audioOnly); return; }
    if (item.type === 'hls') {
      if (item.variants && item.variants.length) {
        downloadHlsMasterFull({ kind: 'hls-master', url: item.downloadUrl || item.url,
          variants: item.variants, audioTracks: item.audioTracks || [] }, audioOnly);
        return;
      }
      const stream = detectedStreams.get(item.url) || detectedStreams.get(item.mediaUrl);
      if (stream && stream.kind === 'hls-master' && stream.variants && stream.variants.length) downloadHlsMasterFull(stream, audioOnly);
      else downloadHlsStream(item.mediaUrl || item.url, audioOnly);
      return;
    }
    if (item.type === 'dash') { downloadDashStream({ url: item.url, raw: item.xml || '', plan: item.plan }, audioOnly); return; }
    if (item.type === 'direct') {
      if (item.rangeSupported && item.segmentCount > 1) {
        // When nothing is cached, let the download manager stream very large files directly.
        // When cached ranges exist, keep the range path so only missing ranges are requested.
        if (item.sizeBytes > 128 * 1024 * 1024 && item.cachedSegments === 0 && startManagerDirectDownload(item)) return;
        downloadDirectByRanges(item); return;
      }
      if (item.sizeBytes > 64 * 1024 * 1024 && startManagerDirectDownload(item)) return;
      const ext = (item.url.split('?')[0].match(/\.([a-z0-9]+)$/i) || [,'mp4'])[1].toLowerCase();
      const mime = item.contentType || (item.kind === 'audio' ? 'audio/' + ext : 'video/' + ext);
      downloadDirectUrl(item.url, safeFilename(document.title, '.' + ext), false, mime);
    }
  }

  function humanBytes(value, estimate = false) {
    if (!value || !Number.isFinite(value) || value <= 0) return 'الحجم غير متاح';
    return (estimate ? '~' : '') + bytesFmt(value) + (estimate ? ' تقديري' : '');
  }

  function downloadBestFullStream(audioOnly) {
    if (/youtube\.com|youtu\.be/.test(win.location.hostname)) {
      downloadYouTubeFull(audioOnly);
      return;
    }
    for (const st of detectedStreams.values()) {
      if (st.kind === 'hls-master') { downloadHlsMasterFull(st, audioOnly); return; }
      if (st.kind === 'hls-media') { downloadHlsStream(st.url, audioOnly); return; }
      if (st.kind === 'dash') { downloadDashStream(st, audioOnly); return; }
      if (st.kind === 'mp4' || st.kind === 'audio') {
        downloadDirectUrl(st.url, safeFilename(document.title, audioOnly ? '.m4a' : '.mp4'), audioOnly);
        return;
      }
    }
    if (audioOnly) exportWatchedAudioOnly();
    else exportWatchedMuxed();
  }

  function copyText(str) {
    if (win.navigator.clipboard && win.navigator.clipboard.writeText) {
      win.navigator.clipboard.writeText(str).then(() => setStatus('Link copied!')).catch(() => {});
    }
  }

  // =========================================================================
  // 6.5 MANUAL-ONLY LAYERED EXTERNAL MEDIA ANALYZER (INSPIRED BY BIBALEX)
  // No page scan runs at startup or SPA navigation. This code is invoked only
  // =========================================================================
  let externalPlayerModal = null;
  let externalPlayerInstance = null;
  const EXTERNAL_HLS_CDN = 'https://cdn.jsdelivr.net/npm/hls.js@1.5.17/dist/hls.min.js';
  const EXTERNAL_DASH_CDN = 'https://cdn.jsdelivr.net/npm/dashjs@4.7.4/dist/dash.all.min.js';

  let pageScanStatus = 'لم يبدأ التحليل — اضغط زر تحليل الصفحة عند الحاجة';

  function decodePageMediaText(value) {
    return String(value || '')
      .replace(/&amp;/gi, '&').replace(/&#38;/g, '&').replace(/&quot;/gi, '"')
      .replace(/\\u0026/gi, '&').replace(/\\x26/gi, '&').replace(/\\\//g, '/')
      .replace(/\\u003a/gi, ':').replace(/\\u002f/gi, '/')
      .replace(/&#x2f;/gi, '/').replace(/&#x3a;/gi, ':');
  }

  function classifyPageMedia(raw, label, audioHint, mimeHint) {
    const value = decodePageMediaText(raw).trim().replace(/[),;]+$/, '');
    if (!value) return null;
    let url;
    try { url = new URL(value, win.location.href); } catch (_) { return null; }
    if (!['http:', 'https:', 'blob:'].includes(url.protocol)) return null;
    const href = url.href;
    const path = (url.pathname || '').toLowerCase();
    const query = (url.search || '').toLowerCase();
    const mime = String(mimeHint || '').toLowerCase();
    const extMatch = /\.([a-z0-9]+)$/.exec(path);
    const ext = extMatch ? extMatch[1] : '';
    let kind = '';
    if (/\.m3u8?$/.test(path) || /mpegurl/.test(query) || /mpegurl/.test(mime)) kind = 'hls';
    else if (/\.mpd$/.test(path) || /dash\+xml/.test(query) || /dash\+xml/.test(mime)) kind = 'dash';
    else if (/\.(?:mp3|m4a|aac|oga|ogg|opus|wav|flac)$/.test(path) || /^audio\//.test(mime)) kind = 'audio';
    else if (/\.(?:ts|m4s|cmfv|cmfa)$/.test(path)) kind = 'segment';
    else if (/\.(?:mp4|m4v|webm|mov|mkv|avi|ogv)$/.test(path) || /^video\//.test(mime)) kind = 'video';
    else if (/googlevideo\.com\/videoplayback/i.test(href)) kind = audioHint || /mime=audio/i.test(query) ? 'audio' : 'video';
    else if (/^blob:/.test(href)) kind = 'blob';
    else return null;
    return { url: href, kind, ext, label: label || (kind === 'hls' ? 'HLS Stream' : kind === 'dash' ? 'DASH Stream' : kind === 'audio' ? 'Audio File' : 'Video File'),
      audioHint: Boolean(audioHint || kind === 'audio'), source: label || 'page scan', mimeHint: mime || '' };
  }

  function addPageStream(map, raw, label, audioHint, mimeHint) {
    const item = classifyPageMedia(raw, label, audioHint, mimeHint);
    if (!item) return;
    const key = item.url;
    const old = map.get(key);
    if (!old || (!old.audioHint && item.audioHint)) map.set(key, item);
  }

  function bibalexStreamFromFrameUrl(raw) {
    try {
      const u = new URL(raw, win.location.href);
      const appName = u.searchParams.get('ApplicationName') || u.searchParams.get('applicationName') || u.searchParams.get('app');
      const fileName = u.searchParams.get('filename') || u.searchParams.get('fileName') || u.searchParams.get('FileName');
      if (!appName || !fileName) return null;
      let filePath = fileName.trim();
      let audio = /\/sound\//i.test(filePath) || /(?:^|\/)AUD-/i.test(filePath) || /AUD-/i.test(win.location.href) || /\.mp3(?:$|\?)/i.test(filePath);
      if (!/^(?:mp4|mp3):/i.test(filePath) && /\.mp4(?:$|\?)/i.test(filePath)) filePath = 'mp4:' + filePath;
      else if (/\.mp3(?:$|\?)/i.test(filePath) && !/^mp3:/i.test(filePath)) { filePath = 'mp3:' + filePath; audio = true; }
      const safeApp = encodeURIComponent(appName.trim());
      const safePath = filePath.split('/').map(part => encodeURIComponent(part).replace(/%3A/gi, ':')).join('/');
      return { url: 'https://bastream.bibalex.org/' + safeApp + '/' + safePath + '/playlist.m3u8', audio };
    } catch (_) { return null; }
  }

  function collectUrlsFromText(text, map, label) {
    const source = decodePageMediaText(String(text || '').slice(0, 4_500_000))
      .replace(/\\\//g, '/')
      .replace(/\\u0026/gi, '&')
      .replace(/&amp;/gi, '&');
    const re = /(?:https?:)?\/\/[^\s"'<>`\\]+?\.(?:m3u8?|mpd|mp4|m4v|webm|mov|mkv|avi|flv|f4v|ts|m4s|cmfv|cmfa|mp3|m4a|aac|oga|ogg|opus|wav|flac)(?:\?[^\s"'<>`\\]*)?/gi;
    let m, count = 0;
    while ((m = re.exec(source)) && count++ < 350) {
      const raw = m[0].startsWith('//') ? win.location.protocol + m[0] : m[0];
      addPageStream(map, raw, label || 'رابط من كود الصفحة');
    }
    const relativeRe = /(?:src|file|url|manifest|source|hlsUrl|dashUrl|mediaUrl|videoUrl|audioUrl)\s*[:=]\s*['"]([^'"]+\.(?:m3u8?|mpd|mp4|m4v|webm|mov|mkv|avi|flv|f4v|ts|m4s|cmfv|cmfa|mp3|m4a|aac|ogg|opus)(?:\?[^'"]*)?)['"]/gi;
    let rm, relativeCount = 0;
    while ((rm = relativeRe.exec(source)) && relativeCount++ < 180) addPageStream(map, rm[1], label || 'رابط نسبي من كود الصفحة');
    const appM = /(?:ApplicationName|applicationName|application_name)\s*[:=]\s*['"]([^'"]+)['"]/i.exec(source);
    const fileM = /(?:fileName|filename|FileName|file_path)\s*[:=]\s*['"]([^'"]+)['"]/i.exec(source);
    if (appM && fileM) {
      const constructed = bibalexStreamFromFrameUrl('https://nasser.bibalex.org/?ApplicationName=' + encodeURIComponent(appM[1]) + '&filename=' + encodeURIComponent(fileM[1]));
      if (constructed) addPageStream(map, constructed.url, 'BibAlex: رابط HLS مستخرج من إعدادات المشغل', constructed.audio);
    }
  }

  function inspectKnownPagePlayers(map) {
    const addSourceObject = (obj, label) => {
      if (!obj) return;
      if (typeof obj === 'string') { addPageStream(map, obj, label); return; }
      if (Array.isArray(obj)) { for (const x of obj) addSourceObject(x, label); return; }
      if (typeof obj === 'object') {
        for (const key of ['src', 'url', 'file', 'source', 'manifest', 'hls', 'dash', 'currentSrc']) {
          if (typeof obj[key] === 'string') addPageStream(map, obj[key], label + ' · ' + key, /audio/i.test(key));
        }
        for (const key of ['sources', 'playlist', 'tracks', 'levels', 'representations']) {
          if (obj[key] && typeof obj[key] !== 'string') addSourceObject(obj[key], label + ' · ' + key);
        }
      }
    };
    safe(() => {
      if (win.videojs && typeof win.videojs.getPlayers === 'function') {
        for (const p of Object.values(win.videojs.getPlayers() || {})) {
          if (!p) continue;
          addSourceObject(safe(() => p.currentSources(), null), 'Video.js');
          addSourceObject(safe(() => p.currentSrc(), null), 'Video.js current source');
        }
      }
    });
    safe(() => {
      if (typeof win.jwplayer === 'function') {
        const p = win.jwplayer();
        addSourceObject(safe(() => p.getPlaylistItem(), null), 'JW Player');
        addSourceObject(safe(() => p.getConfig(), null), 'JW Player config');
      }
    });
    safe(() => {
      const candidates = [win.hls, win.hlsPlayer, ...[...videos].map(v => v.hls)].filter(Boolean);
      for (const h of candidates) {
        addSourceObject(h.url, 'HLS.js');
        addSourceObject(safe(() => h.levels, null), 'HLS.js levels');
      }
    });
    safe(() => {
      if (win.shaka && win.shaka.Player && typeof win.shaka.Player.getAllPlayers === 'function') {
        for (const p of win.shaka.Player.getAllPlayers()) addSourceObject(safe(() => p.getAssetUri(), null), 'Shaka Player');
      }
    });
    safe(() => {
      if (win.dashjs && win.dashjs.MediaPlayer) {
        const p = safe(() => win.dashjs.MediaPlayer().getInstance(), null);
        if (p) addSourceObject(safe(() => p.getSource(), null), 'dash.js');
      }
    });
    for (const [itag, track] of signedYtTracks.entries()) {
      if (track && (track.baseUrl || track.url)) addPageStream(map, track.baseUrl || track.url, 'YouTube ' + (track.kind || 'track') + ' itag ' + itag, track.kind === 'audio');
    }
    addSourceObject(safe(() => ytPlayerFormats, null), 'YouTube formats');
    // Probe additional common player families and site-specific globals without traversing all of window.
    for (const name of ['player', 'videoPlayer', 'mediaPlayer', 'playerInstance', 'artplayer', 'dplayer', 'clappr', 'flowplayer', 'PlyrInstance']) {
      const candidate = safe(() => win[name], null);
      if (!candidate) continue;
      addSourceObject(candidate, name);
      for (const method of ['getSrc', 'getSource', 'getSources', 'getPlaylist', 'getConfig', 'getCurrentSrc', 'currentSrc']) {
        const value = safe(() => typeof candidate[method] === 'function' ? candidate[method]() : null, null);
        addSourceObject(value, name + ' · ' + method);
      }
    }
    safe(() => {
      for (const node of document.querySelectorAll('[data-player], [data-video], [data-hls], [data-mpd], [data-manifest], [data-config]')) {
        for (const attr of [...node.attributes]) {
          if (/^(?:data-(?:player|video|hls|mpd|manifest|config|src|url|file)|src|href)$/i.test(attr.name)) {
            collectUrlsFromText(attr.value, map, 'بيانات مشغل داخل DOM');
          }
        }
      }
    });
    collectUniversalPlayerSources(map);
  }

  function requestPageText(url) {
    return new Promise((resolve, reject) => {
      if (typeof GM_xmlhttpRequest === 'function') {
        GM_xmlhttpRequest({ method: 'GET', url, timeout: 12000,
          onload: res => res.status >= 200 && res.status < 400 ? resolve(res.responseText || '') : reject(new Error('HTTP ' + res.status)),
          onerror: () => reject(new Error('Network error')), ontimeout: () => reject(new Error('Request timeout')) });
      } else {
        fetch(url).then(r => r.ok ? r.text() : Promise.reject(new Error('HTTP ' + r.status))).then(resolve).catch(reject);
      }
    });
  }

  async function scanCurrentPageForMedia() {
    pageScanStatus = 'بدأ التحليل بناءً على ضغطك على زر الفحص...';
    const found = new Map();
    const addElement = (el) => {
      if (!el || !el.getAttribute) return;
      const tag = String(el.tagName || '').toLowerCase();
      const mimeHint = el.getAttribute('type') || '';
      const hint = tag === 'audio' || /audio|sound/i.test(mimeHint);
      for (const attr of ['src', 'data', 'data-src', 'data-url', 'data-file', 'data-hls', 'data-mpd', 'href']) {
        const raw = el.getAttribute(attr);
        if (raw) addPageStream(found, raw, tag.toUpperCase() + ' ' + attr, hint, mimeHint);
      }
      const bib = tag === 'iframe' ? bibalexStreamFromFrameUrl(el.getAttribute('src') || '') : null;
      if (bib) addPageStream(found, bib.url, 'BibAlex iframe HLS', bib.audio);
    };

    for (const node of safe(() => document.querySelectorAll('video,audio,source,iframe,embed,object,a[href],[data-player],[data-video],[data-hls],[data-mpd],[data-manifest]'), [])) {
      addElement(node);
      const tag = String(node.tagName || '').toLowerCase();
      if (tag === 'video' || tag === 'audio') {
        addPageStream(found, safe(() => node.currentSrc, ''), 'مصدر التشغيل الحالي للمشغل', tag === 'audio', node.type || '');
        const stream = safe(() => node.srcObject, null);
        if (stream && safe(() => stream.getTracks().length, 0)) {
          const key = 'stream:' + (stream.id || stableKeyHash(win.location.href + tag));
          found.set(key, { url: key, kind: 'mediastream', label: 'بث حي MediaStream / WebRTC', source: tag.toUpperCase() + ' srcObject',
            title: document.title, stream, mediaType: tag, status: 'verified' });
        }
      }
    }
    for (const entry of safe(() => win.performance.getEntriesByType('resource'), [])) {
      const name = String(entry.name || '');
      addPageStream(found, name, 'Network resource · ' + (entry.initiatorType || 'unknown'));
    }
    // Open shadow roots can host video controls and player configuration.
    for (const host of Array.from(safe(() => document.querySelectorAll('*'), [])).slice(0, 2500)) {
      const root = safe(() => host.shadowRoot, null);
      if (!root) continue;
      for (const node of safe(() => root.querySelectorAll('video,audio,source,iframe'), [])) {
        const tag = String(node.tagName || '').toLowerCase();
        for (const attr of ['src', 'data-src', 'data-url', 'data-file', 'href']) {
          const raw = node.getAttribute && node.getAttribute(attr);
          if (raw) addPageStream(found, raw, 'Shadow DOM ' + tag + ' ' + attr, tag === 'audio', node.type || '');
        }
        addPageStream(found, safe(() => node.currentSrc, ''), 'Shadow DOM current source', tag === 'audio', node.type || '');
      }
    }
    inspectKnownPagePlayers(found);

    // Strip script bodies from the outerHTML pass, then inspect real inline page scripts
    // separately. Ignore this userscript if the manager injects it as a visible <script>;
    // otherwise our own regex strings (e.g. ".m3u8") could be misread as media URLs.
    const html = safe(() => {
      const clone = document.documentElement.cloneNode(true);
      clone.querySelectorAll('script').forEach(node => node.remove());
      return clone.outerHTML;
    }, '');
    collectUrlsFromText(html, found, 'رابط من HTML الصفحة');
    for (const script of safe(() => document.querySelectorAll('script:not([src])'), [])) {
      const body = script.textContent || '';
      if (/__UNIVERSAL_VIDEO_ENGINE_V14__|scanPageForMedia|PAGE_HLS_JS_URL|Universal Video Engine V14\.6 Smart Additions/i.test(body)) continue;
      collectUrlsFromText(body, found, 'رابط من JavaScript');
    }

    // Inspect same-origin frames directly, and try GM-enabled HTML fetch for other player frames.
    const frames = [...safe(() => document.querySelectorAll('iframe[src]'), [])].slice(0, 16);
    for (const frame of frames) {
      const raw = frame.getAttribute('src') || '';
      if (!raw) continue;
      const bib = bibalexStreamFromFrameUrl(raw);
      if (bib) addPageStream(found, bib.url, 'BibAlex player iframe', bib.audio);
      let u;
      try { u = new URL(raw, win.location.href); } catch (_) { continue; }
      try {
        const doc = frame.contentDocument;
        if (doc && doc.documentElement) collectUrlsFromText(doc.documentElement.outerHTML, found, 'iframe same-origin');
        else if (/^https?:$/.test(u.protocol) && u.origin !== win.location.origin && /bibalex\.org|player|embed|media|video|watch/i.test(u.hostname + u.pathname)) {
          const txt = await requestPageText(u.href);
          collectUrlsFromText(txt, found, 'iframe external HTML');
          const a = /(?:ApplicationName|applicationName)\s*[:=]\s*['"]([^'"]+)['"]/i.exec(txt);
          const f = /(?:fileName|filename|FileName)\s*[:=]\s*['"]([^'"]+)['"]/i.exec(txt);
          if (a && f) {
            const b = bibalexStreamFromFrameUrl('https://nasser.bibalex.org/?ApplicationName=' + encodeURIComponent(a[1]) + '&filename=' + encodeURIComponent(f[1]));
            if (b) addPageStream(found, b.url, 'BibAlex iframe config', b.audio);
          }
        }
      } catch (_) { /* cross-origin or sandboxed frame; keep scanning other sources */ }
    }

    // Add passively captured network/manifest sources to the same candidate set.
    detectedStreams.forEach(s => addPageStream(found, s.url, s.label, s.kind === 'audio', s.mime || ''));
    for (const s of found.values()) {
      const internalKind = s.kind === 'hls' ? 'hls-media' : s.kind === 'dash' ? 'dash' : s.kind === 'audio' ? 'audio' : s.kind === 'video' ? 'mp4' : s.kind;
      if (s.kind !== 'segment') detectedStreams.set(s.url, { ...s, kind: internalKind, label: s.label || s.source });
    }
    pageScanStatus = 'اكتمل الفحص اليدوي: ' + found.size + ' مصادر مرشحة من عناصر الصفحة والمشغلات والإطارات والـHTML وموارد الشبكة.';
    panelDirty = true;
    return [...found.values()].filter(s => s.kind !== 'segment');
  }


  function loadExternalPlayerLibrary(url, globalName) {
    if (win[globalName]) return Promise.resolve(win[globalName]);
    return new Promise((resolve, reject) => {
      const existing = document.querySelector('script[data-uve-external="' + globalName + '"]');
      if (existing) { existing.addEventListener('load', () => win[globalName] ? resolve(win[globalName]) : reject(new Error('تعذر تهيئة مكتبة المشغل')), { once: true }); existing.addEventListener('error', () => reject(new Error('تعذر تحميل مكتبة المشغل')), { once: true }); return; }
      const script = document.createElement('script'); script.src = url; script.async = true; script.dataset.uveExternal = globalName;
      script.onload = () => win[globalName] ? resolve(win[globalName]) : reject(new Error('مكتبة المشغل لم تعمل'));
      script.onerror = () => reject(new Error('الموقع منع تحميل مكتبة المشغل الخارجي'));
      (document.head || document.documentElement).appendChild(script);
    });
  }

  function destroyExternalPlayer() {
    if (externalPlayerInstance) {
      safe(() => externalPlayerInstance.destroy && externalPlayerInstance.destroy());
      safe(() => externalPlayerInstance.reset && externalPlayerInstance.reset());
      externalPlayerInstance = null;
    }
  }

  async function attachExternalMedia(mediaEl, stream, statusEl) {
    destroyExternalPlayer();
    mediaEl.pause(); mediaEl.removeAttribute('src'); safe(() => mediaEl.load());
    if (stream.kind === 'hls') {
      if (mediaEl.canPlayType('application/vnd.apple.mpegurl')) mediaEl.src = stream.url;
      else {
        const HlsLib = await loadExternalPlayerLibrary(EXTERNAL_HLS_CDN, 'Hls');
        if (!HlsLib || !HlsLib.isSupported()) throw new Error('المتصفح لا يدعم تشغيل HLS عبر المشغل البديل');
        const h = new HlsLib({ enableWorker: true, lowLatencyMode: false, maxBufferLength: 12, maxMaxBufferLength: 18 });
        h.loadSource(stream.url); h.attachMedia(mediaEl); externalPlayerInstance = h;
        h.on(HlsLib.Events.ERROR, (_e, data) => { if (data && data.fatal) statusEl.textContent = 'خطأ HLS: ' + (data.details || data.type || 'تعذر التشغيل'); });
      }
    } else if (stream.kind === 'dash') {
      const dashjs = await loadExternalPlayerLibrary(EXTERNAL_DASH_CDN, 'dashjs');
      if (!dashjs || !dashjs.MediaPlayer) throw new Error('تعذر تهيئة مشغل DASH');
      const player = dashjs.MediaPlayer().create(); externalPlayerInstance = player; player.initialize(mediaEl, stream.url, true);
    } else mediaEl.src = stream.url;
    mediaEl.play().catch(() => {});
  }

  async function openUniversalExternalPlayer() {
    if (externalPlayerModal) { destroyExternalPlayer(); externalPlayerModal.remove(); externalPlayerModal = null; }
    const modal = el('div', { position: 'fixed', inset: '0', zIndex: '2147483647', background: 'rgba(2,6,23,.88)', display: 'flex', alignItems: 'center', justifyContent: 'center', padding: '12px', direction: 'rtl', pointerEvents: 'auto' });
    const card = el('div', { width: 'min(900px, 98vw)', maxHeight: '94vh', overflow: 'auto', background: '#0f172a', color: '#f8fafc', border: '1px solid #334155', borderRadius: '12px', padding: '12px', display: 'flex', flexDirection: 'column', gap: '10px' });
    const header = el('div', { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '8px' });
    header.append(el('strong', {}, 'المشغل الخارجي — تحليل يدوي متعدد الطبقات'));
    const close = el('button', btnStyle(false), 'إغلاق'); close.type = 'button'; close.onclick = () => { destroyExternalPlayer(); modal.remove(); externalPlayerModal = null; }; header.appendChild(close);
    const status = el('div', { color: '#7dd3fc', fontSize: '12px' }, 'بدأ التحليل بطلبك — يتم الآن فحص الصفحة ومصادرها...');
    const mediaWrap = el('div', { background: '#020617', borderRadius: '8px', padding: '8px', minHeight: '80px' });
    const controls = el('div', { display: 'flex', gap: '8px', flexWrap: 'wrap' });
    const select = el('select', { flex: '1', minWidth: '180px', background: '#111827', color: '#fff', border: '1px solid #475569', borderRadius: '7px', padding: '8px' });
    const play = el('button', btnStyle(true), 'تشغيل المصدر المختار'); play.type = 'button'; play.disabled = true;
    const copy = el('button', btnStyle(false), 'نسخ الرابط'); copy.type = 'button'; copy.disabled = true;
    const rescan = el('button', btnStyle(false), 'إعادة التحليل'); rescan.type = 'button'; rescan.onclick = () => openUniversalExternalPlayer();
    controls.append(select, play, copy, rescan); card.append(header, status, controls, mediaWrap); modal.appendChild(card);
    modal.addEventListener('click', e => { if (e.target === modal) { destroyExternalPlayer(); modal.remove(); externalPlayerModal = null; } });
    (document.body || document.documentElement).appendChild(modal); externalPlayerModal = modal;

    let streams = [];
    try { streams = await scanCurrentPageForMedia(); }
    catch (e) { status.textContent = 'حدث خطأ أثناء التحليل: ' + (e.message || e); }
    if (!modal.isConnected) return;
    if (!streams.length) { status.textContent = 'لم يظهر رابط مكشوف. قد يكون المصدر داخل DRM أو إطار محمي أو blob/MSE فقط. شغّل الفيديو الأصلي لثوانٍ ثم اضغط إعادة التحليل.'; }
    else {
      status.textContent = 'تم العثور على ' + streams.length + ' مصدر/مصادر. اختر المصدر المناسب.';
      streams.forEach((stream, i) => { const opt = document.createElement('option'); opt.value = String(i); opt.textContent = (i + 1) + '. ' + stream.kind.toUpperCase() + ' — ' + stream.label + ' — ' + stream.url.slice(0, 115); select.appendChild(opt); });
      const mediaEl = document.createElement('video'); mediaEl.controls = true; mediaEl.playsInline = true; mediaEl.style.cssText = 'width:100%;max-height:65vh;background:#000;border-radius:8px;'; mediaWrap.appendChild(mediaEl);
      play.disabled = false; copy.disabled = false;
      const chosen = () => streams[Number(select.value) || 0];
      play.onclick = async () => { status.textContent = 'جاري تشغيل المصدر...'; try { await attachExternalMedia(mediaEl, chosen(), status); status.textContent = 'تم إرسال المصدر إلى المشغل البديل.'; } catch (e) { status.textContent = 'تعذر التشغيل: ' + (e.message || e); } };
      copy.onclick = () => copyText(chosen().url);
      select.onchange = () => { destroyExternalPlayer(); mediaEl.pause(); mediaEl.removeAttribute('src'); safe(() => mediaEl.load()); };
      play.click();
    }
  }

  function codecFamilyOfClip(c) {
    const sig = [c.codecSummary || '', c.muxedMime || '', c.vMime || '', c.videoCodec || '', c.muxedInit ? getFmp4Signature(c.muxedInit) : '', c.vInit ? getFmp4Signature(c.vInit) : ''].join('|').toLowerCase();
    if (/av01|av1/.test(sig)) return 'av1';
    if (/vp09|vp9|v_vp9/.test(sig)) return 'vp9';
    if (/avc1|avc3|h264/.test(sig)) return 'h264';
    return '';
  }

  let codecDashboard = {
    av1: { clips: 0, sites: 0, bytes: 0 },
    vp9: { clips: 0, sites: 0, bytes: 0 },
    h264: { clips: 0, sites: 0, bytes: 0 },
  };
  let sharedIndexSnapshot = [];
  let codecDashboardAt = 0;
  let codecDashboardBusy = null;

  function codecFamilyFromMetadata(meta) {
    const sig = [meta.codecSummary || '', meta.muxedMime || '', meta.vMime || '', meta.codec || ''].join('|').toLowerCase();
    if (/av01|\bav1\b/.test(sig)) return 'av1';
    if (/vp09|vp9|v_vp9/.test(sig)) return 'vp9';
    if (/avc1|avc3|h264/.test(sig)) return 'h264';
    return '';
  }

  async function refreshCodecDashboard(force = false) {
    if (!force && Date.now() - codecDashboardAt < 5000) return codecDashboard;
    if (codecDashboardBusy) return codecDashboardBusy;
    codecDashboardBusy = (async () => {
      const next = {
        av1: { clips: 0, sites: new Set(), bytes: 0 },
        vp9: { clips: 0, sites: new Set(), bytes: 0 },
        h264: { clips: 0, sites: new Set(), bytes: 0 },
      };
      const unique = new Map();
      const local = await getAllPersistedClipMeta();
      for (const clip of local) unique.set(clip.id, { ...clip, origin: 'local' });
      const shared = await readSharedIndex();
      sharedIndexSnapshot = Array.isArray(shared) ? shared : [];
      for (const entry of sharedIndexSnapshot) {
        const id = entry.id || '';
        if (!id) continue;
        let sharedCodec = entry.codecSummary || '';
        if (!sharedCodec && entry.metaKey) {
          try {
            const rawMeta = await gmValueGet(entry.metaKey, '');
            const meta = JSON.parse(rawMeta || 'null');
            sharedCodec = meta && (meta.codecSummary || meta.vMime || meta.muxedMime) || '';
          } catch (_) {}
        } else if (!sharedCodec && entry.gmKey) {
          try {
            const rawLegacy = await gmValueGet(entry.gmKey, '');
            const legacy = JSON.parse(rawLegacy || 'null');
            sharedCodec = legacy && (legacy.codecSummary || legacy.vMime || legacy.muxedMime) || '';
          } catch (_) {}
        }
        if (!unique.has(id)) unique.set(id, {
          id, siteKind: entry.site || '', title: entry.title || '', totalBytes: entry.bytes || 0,
          codecSummary: sharedCodec, origin: 'shared',
        });
        else {
          const prior = unique.get(id);
          if (!prior.codecSummary && sharedCodec) prior.codecSummary = sharedCodec;
          if (!prior.siteKind && entry.site) prior.siteKind = entry.site;
        }
      }
      for (const clip of unique.values()) {
        const family = codecFamilyFromMetadata(clip);
        if (!family || !next[family]) continue;
        next[family].clips++;
        if (clip.siteKind) next[family].sites.add(clip.siteKind);
        next[family].bytes += Number(clip.totalBytes || 0);
      }
      codecDashboard = Object.fromEntries(Object.entries(next).map(([key, value]) => [key, {
        clips: value.clips, sites: value.sites.size, bytes: value.bytes,
      }]));
      codecDashboardAt = Date.now();
      return codecDashboard;
    })().finally(() => { codecDashboardBusy = null; });
    return codecDashboardBusy;
  }

  function getDiscoveredCodecSummary() {
    const found = new Set();
    const add = value => {
      const s = String(value || '').toLowerCase();
      if (/av01|\bav1\b/.test(s)) found.add('AV1');
      if (/vp09|vp9|v_vp9/.test(s)) found.add('VP9');
      if (/avc1|avc3|h264/.test(s)) found.add('H.264');
    };
    getActiveCodecs().forEach(add);
    for (const track of signedYtTracks.values()) add(track.mime || track.codecs || '');
    for (const stream of detectedStreams.values()) add([stream.codecs || '', stream.mime || '', stream.raw || ''].join('|'));
    for (const { adapter, player } of discoverUniversalPlayers()) {
      let levels = [];
      try { levels = adapter.qualities(player) || []; } catch (_) {}
      for (const level of (Array.isArray(levels) ? levels : [])) {
        add([level.videoCodec, level.codec, level.codecs, level.mimeType, level.mime, level.type, level.id].join('|'));
      }
    }
    return [...found].join(' · ');
  }

  async function exportCodecSession(codecFamily) {
    setStatus('جاري جمع المقاطع المحفوظة بترميز ' + codecFamily.toUpperCase() + ' من المواقع المتاحة...');
    await flushCurrentClipToIDB(true);
    const local = await getAllPersistedClips();
    const global = await loadAllGlobalGmClips(codecFamily);
    const byId = new Map();
    for (const c of local) byId.set(c.id, c);
    for (const c of global) if (!byId.has(c.id)) byId.set(c.id, c);
    const familyClips = [...byId.values()].filter(c => codecFamilyOfClip(c) === codecFamily && (c.vInit || c.muxedInit));
    if (!familyClips.length) { setStatus('لا توجد فيديوهات محفوظة بترميز ' + codecFamily.toUpperCase() + ' حتى الآن.'); return; }
    const protectedCount = familyClips.filter(c => c.drmDetected).length;
    const clips = familyClips.filter(c => !c.drmDetected);
    if (!clips.length) { setStatus('تم العثور على ' + protectedCount + ' سجل مشفر بهذا الترميز وحُفظت بياناته كما هي؛ لا توجد مقاطع غير مشفرة لتجميعها.'); return; }
    const batches = stitchSessionChunks(clips);
    if (!batches.length) { setStatus('وُجدت ' + clips.length + ' جلسة بهذا الترميز، لكن لا توجد مجموعة متوافقة فنيًا؛ راجع تشخيص المجموعات.'); return; }
    let saved = 0;
    for (const batch of batches) {
      const name = 'uve-' + codecFamily + '-all-sites-' + (saved + 1) + '-' + Date.now() + batch.ext;
      await saveRealVideoToDisk(batch.parts, name, batch.mime); saved++;
    }
    setStatus('تم تجميع ' + clips.length + ' جلسة غير مشفرة في ' + saved + ' ملف/ملفات ' + codecFamily.toUpperCase() + '. السجلات المشفرة المحفوظة دون فك: ' + protectedCount + '.');
  }

  // =========================================================================
  // 7. BOTTOM HUD WITH ▾ MINIMIZE CHIP, DIRECT VIDEO/AUDIO DL & 4GB+ STITCHER
  // =========================================================================
  let uiHost = null, shadow = null, barEl = null, miniChip = null;
  let barFill = null, barAheadLabel = null, barStatusLabel = null, barModeBtn = null;
  let barCodecLabel = null, barVaultLabel = null, panelEl = null, panelBody = null;
  let expanded = false, activeTab = 'control';
  let lastPanelRenderTime = 0;
  const tabButtons = {};

  const I18N = {
    ar: {
      control: 'التحكم', offline: 'الذاكرة والجلسة', links: 'تنزيل كامل / صوت', telemetry: 'المشغلات',
      smartMode: 'البفر الذكي (2ث ← 3ث)',
      delaySec: 'زمن الاستقرار', seekTarget: 'البفر الطبيعي', steadyTarget: 'بعد الاستقرار', externalPlayer: 'مشغل خارجي',
      replayVault: 'تشغيل المشاهد من الذاكرة (بدون نت)',
      saveAV: 'تنزيل المشاهد (صوت + صورة .mp4)', saveWatchedAud: 'تنزيل الصوت المشاهد فقط (.m4a)',
      fullVid: 'تنزيل الفيديو كامل (صوت + صورة)', fullAud: 'تنزيل الصوت كامل فقط (توفير إنترنت)',
      cancelDl: 'إلغاء التنزيل الجاري',
      saveSiteSession: 'تنزيل جلسة هذا الموقع (فيديو واحد .mp4)',
      saveAllSitesSession: 'تنزيل جلسة كل المواقع (فيديو حقيقي 4GB+)',
      clearVault: 'مسح الذاكرة الدائمة', copyLink: 'نسخ الرابط',
      hold: 'تثبيت', seek: 'طبيعي', steady: 'مستقر', off: 'معطل',
    },
    en: {
      control: 'Control', offline: 'Vault & Session', links: 'Full & Audio DL', telemetry: 'Adapters',
      smartMode: 'Smart Buffer (2s -> 3s)',
      delaySec: 'Stabilize Delay', seekTarget: 'Normal Buffer', steadyTarget: 'Stable Buffer', externalPlayer: 'External Player',
      replayVault: 'Replay Watched From Memory (0 Net)',
      saveAV: 'Save Watched Video (.mp4)', saveWatchedAud: 'Save Watched Audio (.m4a)',
      fullVid: 'Download FULL Video (A+V .mp4)', fullAud: 'Download FULL Audio Only (.m4a)',
      cancelDl: 'Cancel Download',
      saveSiteSession: 'Download Site Session (1 Real Video)',
      saveAllSitesSession: 'Download ALL Websites Session (1 Video 4GB+)',
      clearVault: 'Clear Persistent Cache', copyLink: 'Copy Link',
      hold: 'HOLD', seek: 'NORMAL', steady: 'STEADY', off: 'OFF',
    }
  };
  function t(k) { return (I18N[cfg.uiLang] || I18N.ar)[k] || k; }
  function bytesFmt(v) {
    if (!Number.isFinite(v) || v <= 0) return '0 B';
    if (v < 1024) return v + ' B';
    if (v < 1048576) return (v / 1024).toFixed(1) + ' KB';
    if (v < 1073741824) return (v / 1048576).toFixed(2) + ' MB';
    return (v / 1073741824).toFixed(2) + ' GB';
  }
  function getActiveCodecs() {
    const list = [];
    for (const sb of sourceBuffers) { const st = states.get(sb); if (st && st.type) list.push(st.type); }
    return [...new Set(list)];
  }
  function el(tag, styles, text) {
    const node = document.createElement(tag);
    if (styles) Object.assign(node.style, styles);
    if (text !== undefined) node.textContent = text;
    return node;
  }
  function btnStyle(active) {
    return {
      border: '1px solid ' + (active ? '#0284c7' : 'rgba(255,255,255,0.16)'),
      background: active ? '#0284c7' : 'rgba(255,255,255,0.07)',
      color: '#fff', borderRadius: '7px', padding: '6px 9px', fontSize: '11px', fontWeight: '600', cursor: 'pointer',
    };
  }
  function applyHudPosition() {
    if (!uiHost) return;
    uiHost.style.left = ''; uiHost.style.right = ''; uiHost.style.transform = '';
    if (cfg.hudPosition === 'bottom-left') uiHost.style.left = '12px';
    else if (cfg.hudPosition === 'bottom-center') { uiHost.style.left = '50%'; uiHost.style.transform = 'translateX(-50%)'; }
    else uiHost.style.right = '12px';
  }
  function applyMinimizeState() {
    if (!barEl || !miniChip) return;
    if (cfg.hudMinimized) {
      expanded = false;
      if (panelEl) panelEl.style.display = 'none';
      barEl.style.display = 'none';
      miniChip.style.display = 'inline-flex';
    } else {
      miniChip.style.display = 'none';
      barEl.style.display = 'flex';
    }
  }

  function ensureUI() {
    const parent = document.fullscreenElement || document.body || document.documentElement;
    if (!parent) return;
    if (uiHost && uiHost.isConnected) {
      if (uiHost.parentElement !== parent) parent.appendChild(uiHost);
      return;
    }

    uiHost = el('div', {
      position: 'fixed', bottom: '10px', zIndex: '2147483647',
      fontFamily: 'system-ui, -apple-system, Segoe UI, Arial, sans-serif', pointerEvents: 'none',
    });
    uiHost.id = 'uve-v14-host';
    applyHudPosition();
    shadow = origAttachShadow.call(uiHost, { mode: 'open' });

    const wrapper = el('div', {
      display: 'flex', flexDirection: 'column',
      alignItems: cfg.hudPosition === 'bottom-left' ? 'flex-start' : cfg.hudPosition === 'bottom-center' ? 'center' : 'flex-end',
      gap: '8px', pointerEvents: 'none',
    });

    panelEl = el('div', {
      display: 'none', width: 'min(350px, 94vw)', maxHeight: '66vh', overflowY: 'auto',
      background: 'rgba(13, 17, 26, 0.96)', color: '#f1f5f9',
      border: '1px solid rgba(255,255,255,0.16)', borderRadius: '12px',
      boxShadow: '0 12px 32px rgba(0,0,0,0.55)', padding: '9px', fontSize: '11px',
      pointerEvents: 'auto', backdropFilter: 'blur(10px)',
    });

    const pHeader = el('div', {
      display: 'flex', alignItems: 'center', justifyContent: 'space-between',
      paddingBottom: '8px', marginBottom: '8px', borderBottom: '1px solid rgba(255,255,255,0.12)',
    });
    const pTitle = el('strong', { fontSize: '12px', color: '#fff' }, 'Universal Video Engine V14.9');
    const pHeadBtns = el('div', { display: 'flex', gap: '6px', alignItems: 'center' });

    const langBtn = el('button', {
      background: 'rgba(255,255,255,0.1)', color: '#e2e8f0', border: '1px solid rgba(255,255,255,0.16)',
      borderRadius: '6px', padding: '2px 7px', fontSize: '11px', cursor: 'pointer',
    }, cfg.uiLang === 'ar' ? 'EN' : 'AR');
    langBtn.type = 'button';
    langBtn.addEventListener('click', () => {
      cfg.uiLang = cfg.uiLang === 'ar' ? 'en' : 'ar';
      langBtn.textContent = cfg.uiLang === 'ar' ? 'EN' : 'AR';
      saveConfig(); panelDirty = true; renderPanelBody(); refreshUI();
    });

    const closeBtn = el('button', {
      background: 'transparent', color: '#94a3b8', border: 'none', fontSize: '16px', cursor: 'pointer', lineHeight: '1',
    }, '×');
    closeBtn.type = 'button';
    closeBtn.addEventListener('click', () => {
      expanded = false;
      cfg.hudMinimized = true;
      saveConfig();
      panelEl.style.display = 'none';
      uiHost.style.display = 'none';
    });
    pHeadBtns.append(langBtn, closeBtn);
    pHeader.append(pTitle, pHeadBtns);

    const tabsRow = el('div', {
      display: 'grid', gridTemplateColumns: 'repeat(4, 1fr)', gap: '4px', marginBottom: '10px',
      background: 'rgba(255,255,255,0.04)', padding: '3px', borderRadius: '8px',
    });
    ['control', 'offline', 'links', 'telemetry'].forEach(id => {
      const tb = el('button', {
        border: 'none', borderRadius: '6px', padding: '6px 4px', fontSize: '11px', fontWeight: '600',
        cursor: 'pointer', background: 'transparent', color: '#94a3b8',
      }, t(id));
      tb.type = 'button';
      tb.addEventListener('click', () => { activeTab = id; panelDirty = true; renderPanelBody(); });
      tabButtons[id] = tb;
      tabsRow.appendChild(tb);
    });
    panelBody = el('div', { display: 'flex', flexDirection: 'column', gap: '8px' });
    panelEl.append(pHeader, tabsRow, panelBody);

    miniChip = el('button', {
      display: 'none', alignItems: 'center', justifyContent: 'center',
      padding: '5px 9px', borderRadius: '8px', background: 'rgba(13, 17, 26, 0.94)',
      border: '1px solid rgba(56, 189, 248, 0.55)', color: '#38bdf8',
      fontFamily: 'monospace', fontWeight: '700', fontSize: '12px', cursor: 'pointer',
      boxShadow: '0 4px 16px rgba(0,0,0,0.45)', pointerEvents: 'auto',
    }, '0.0s');
    miniChip.type = 'button';
    miniChip.title = 'Restore buffer bar';
    miniChip.addEventListener('click', () => {
      cfg.hudMinimized = false; saveConfig(); applyMinimizeState(); refreshUI();
    });

    barEl = el('div', {
      display: 'flex', alignItems: 'center', gap: '7px', padding: '6px 10px', borderRadius: '10px',
      background: 'rgba(13, 17, 26, ' + (cfg.hudOpacity || 0.94) + ')', color: '#f8fafc',
      border: '1px solid rgba(255,255,255,0.16)', boxShadow: '0 6px 24px rgba(0,0,0,0.45)',
      pointerEvents: 'auto', cursor: 'pointer', fontSize: '11px', backdropFilter: 'blur(8px)', userSelect: 'none',
    });

    const minBtn = el('button', {
      width: '22px', height: '22px', borderRadius: '6px', border: '1px solid rgba(255,255,255,0.2)',
      background: 'rgba(255,255,255,0.08)', color: '#e2e8f0', cursor: 'pointer', fontWeight: '700',
    }, '▾');
    minBtn.type = 'button';
    minBtn.title = 'Minimize to corner seconds';
    minBtn.addEventListener('click', e => {
      e.stopPropagation(); cfg.hudMinimized = true; saveConfig(); applyMinimizeState(); refreshUI();
    });

    const minusBtn = el('button', {
      width: '22px', height: '22px', borderRadius: '6px', border: '1px solid rgba(255,255,255,0.2)',
      background: 'rgba(255,255,255,0.08)', color: '#fff', cursor: 'pointer', fontWeight: '700',
    }, '−');
    minusBtn.type = 'button';
    minusBtn.addEventListener('click', e => {
      e.stopPropagation(); cfg.seekTargetSeconds = Math.max(0.5, +(cfg.seekTargetSeconds - 0.5).toFixed(1)); cfg.steadyTargetSeconds = Math.max(cfg.seekTargetSeconds, cfg.steadyTargetSeconds);
      saveConfig(); processQueue(); panelDirty = true; refreshUI();
    });

    const plusBtn = el('button', {
      width: '22px', height: '22px', borderRadius: '6px', border: '1px solid rgba(255,255,255,0.2)',
      background: 'rgba(255,255,255,0.08)', color: '#fff', cursor: 'pointer', fontWeight: '700',
    }, '+');
    plusBtn.type = 'button';
    plusBtn.addEventListener('click', e => {
      e.stopPropagation(); cfg.seekTargetSeconds = Math.min(10, +(cfg.seekTargetSeconds + 0.5).toFixed(1)); cfg.steadyTargetSeconds = Math.max(cfg.seekTargetSeconds, cfg.steadyTargetSeconds);
      saveConfig(); processQueue(); panelDirty = true; refreshUI();
    });

    const barTrack = el('div', {
      width: '62px', height: '7px', background: 'rgba(255,255,255,0.14)', borderRadius: '4px', overflow: 'hidden',
    });
    barFill = el('div', { width: '0%', height: '100%', background: '#38bdf8', transition: 'width 0.2s ease' });
    barTrack.appendChild(barFill);

    barAheadLabel = el('span', { fontFamily: 'monospace', fontWeight: '700', color: '#fff' }, '0.0s / 2s');
    barModeBtn = el('button', {
      border: '1px solid rgba(20,184,166,0.5)', background: 'rgba(13,148,136,0.22)', color: '#99f6e4',
      borderRadius: '6px', padding: '3px 7px', fontSize: '10px', fontWeight: '700', cursor: 'pointer',
    }, 'مشغل خارجي');
    barModeBtn.type = 'button';
    barModeBtn.addEventListener('click', e => { e.stopPropagation(); openUniversalExternalPlayer(); });

    barStatusLabel = el('span', { fontWeight: '700', fontSize: '10px', color: '#38bdf8' }, 'SEEK');
    barCodecLabel = el('span', { fontFamily: 'monospace', fontSize: '10px', color: '#94a3b8' }, '—');
    barVaultLabel = el('span', { fontFamily: 'monospace', fontSize: '10px', color: '#a7f3d0' }, '0 B');

    barEl.addEventListener('click', () => {
      expanded = !expanded;
      panelEl.style.display = expanded ? 'block' : 'none';
      if (expanded) { panelDirty = true; renderPanelBody(); }
    });

    barEl.append(minBtn, minusBtn, barTrack, barAheadLabel, plusBtn, barModeBtn, barStatusLabel, barCodecLabel, barVaultLabel);
    wrapper.append(panelEl, barEl, miniChip);
    shadow.appendChild(wrapper);
    parent.appendChild(uiHost);
    applyMinimizeState();
  }

  function renderPanelBody() {
    if (!panelBody || !expanded) return;
    panelDirty = false;
    lastPanelRenderTime = Date.now();
    panelEl.style.direction = cfg.uiLang === 'ar' ? 'rtl' : 'ltr';
    for (const [k, btn] of Object.entries(tabButtons)) {
      btn.textContent = t(k);
      Object.assign(btn.style, { background: activeTab === k ? '#0284c7' : 'transparent', color: activeTab === k ? '#fff' : '#94a3b8' });
    }
    while (panelBody.firstChild) panelBody.removeChild(panelBody.firstChild);

    if (activeTab === 'control') {
      const info = el('div', { background: 'rgba(255,255,255,0.05)', padding: '8px', borderRadius: '8px', fontSize: '11px' },
        (smartPhase === 'steady' ? 'البفر المستقر: ' + cfg.steadyTargetSeconds + ' ثانية' : 'البفر الطبيعي: ' + cfg.seekTargetSeconds + ' ثانية — الاستقرار خلال ' + secondsUntilSteady + ' ثانية'));
      panelBody.appendChild(info);

      const addBufferSlider = (label, key, min, max, step) => {
        const row = el('div', { display: 'flex', flexDirection: 'column', gap: '4px' });
        const value = el('span', { fontWeight: '600' }, label + ': ' + cfg[key] + 's');
        const slider = el('input', { width: '100%', accentColor: '#0284c7' });
        slider.type = 'range'; slider.min = String(min); slider.max = String(max); slider.step = String(step); slider.value = String(cfg[key]);
        slider.addEventListener('input', () => {
          cfg[key] = Number(slider.value);
          if (key === 'seekTargetSeconds' && cfg.steadyTargetSeconds < cfg.seekTargetSeconds) cfg.steadyTargetSeconds = cfg.seekTargetSeconds;
          if (key === 'steadyTargetSeconds' && cfg.steadyTargetSeconds < cfg.seekTargetSeconds) cfg.steadyTargetSeconds = cfg.seekTargetSeconds;
          value.textContent = label + ': ' + cfg[key] + 's'; saveConfig(); processQueue(); panelDirty = true;
        });
        row.append(value, slider); panelBody.appendChild(row);
      };
      addBufferSlider(t('seekTarget'), 'seekTargetSeconds', 0.5, 10, 0.5);
      addBufferSlider(t('steadyTarget'), 'steadyTargetSeconds', 1, 15, 0.5);

      const delayRow = el('div', { display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '6px' });
      delayRow.appendChild(el('span', {}, t('delaySec') + ': ' + cfg.stabilizeDelaySeconds + 's'));
      const dBtns = el('div', { display: 'flex', gap: '4px' });
      [20, 35, 50, 75].forEach(sec => {
        const b = el('button', btnStyle(cfg.stabilizeDelaySeconds === sec), sec + 's');
        b.type = 'button'; b.addEventListener('click', () => { cfg.stabilizeDelaySeconds = sec; triggerSeekReset(); saveConfig(); renderPanelBody(); });
        dBtns.appendChild(b);
      });
      delayRow.appendChild(dBtns); panelBody.appendChild(delayRow);

      const avBtns = el('div', { display: 'grid', gridTemplateColumns: 'repeat(3, 1fr)', gap: '5px' });
      [{ id: 'prefer', label: 'Prefer AV1' }, { id: 'force', label: 'Force AV1' }, { id: 'off', label: 'AV1 Off' }].forEach(opt => {
        const b = el('button', btnStyle(cfg.av1Mode === opt.id), opt.label);
        b.type = 'button';
        b.addEventListener('click', () => { cfg.av1Mode = opt.id; saveConfig(); applyUniversalCodecPreference(true); renderPanelBody(); });
        avBtns.appendChild(b);
      });
      panelBody.appendChild(avBtns);

      const audBtns = el('div', { display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '5px' });
      [{ id: 'aac-compat', label: 'Audio: AAC (MP4 Stitch)' }, { id: 'opus-native', label: 'Audio: Opus Native' }].forEach(opt => {
        const b = el('button', btnStyle(cfg.audioCodecMode === opt.id), opt.label);
        b.type = 'button';
        b.addEventListener('click', () => { cfg.audioCodecMode = opt.id; saveConfig(); renderPanelBody(); });
        audBtns.appendChild(b);
      });
      panelBody.appendChild(audBtns);
    } else if (activeTab === 'offline') {
      const gmIdx = sharedIndexSnapshot;
      const distinctSites = Array.isArray(gmIdx) ? new Set(gmIdx.map(x => x.site).filter(Boolean)).size : 0;
      const storageInfo = storageQuotaInfo.available
        ? bytesFmt(storageQuotaInfo.usage) + ' مستخدم · ' + bytesFmt(Math.max(0, storageQuotaInfo.quota - storageQuotaInfo.usage)) + ' متاح تقريبًا · إجمالي الحصة ' + bytesFmt(storageQuotaInfo.quota)
        : 'المتصفح لا يكشف حجم الحصة';
      const info = el('div', { background: 'rgba(255,255,255,0.05)', padding: '7px', borderRadius: '8px', display: 'flex', flexDirection: 'column', gap: '3px', fontFamily: 'monospace', fontSize: '10px' });
      info.append(
        el('div', {}, 'RAM التشغيل المحدودة: ' + bytesFmt(vault.totalBytes) + ' · كاش ' + bytesFmt(memSegmentBytes)),
        el('div', {}, 'محفوظ محليًا: ' + bytesFmt(persistedBytesTotal) + ' · ' + persistedClipsCount + ' فيديو/جلسة'),
        el('div', {}, 'الجلسة الحالية المحفوظة فعليًا: ' + bytesFmt(currentClipPersistedBytes) + ' · ' + currentClipPersistedParts + ' جزء'),
        el('div', {}, 'مخزن المواقع المشتركة: ' + (Array.isArray(gmIdx) ? gmIdx.length : 0) + ' جلسة · ' + distinctSites + ' موقع'),
        el('div', {}, 'حصة المتصفح: ' + storageInfo),
        el('div', {}, storageQuotaInfo.persisted ? 'التخزين الدائم: مفعّل' : 'التخزين الدائم: غير مضمون حتى يمنحه المتصفح'),
        clipPersistenceError ? el('div', { color: '#fca5a5' }, 'خطأ الحفظ: ' + clipPersistenceError) : el('div', { color: '#86efac' }, 'لا يوجد حد ثابت من UVE لحجم الذاكرة الدائمة'),
        globalVaultError ? el('div', { color: '#fca5a5' }, 'المزامنة المشتركة: ' + globalVaultError) : el('div', { color: '#86efac' }, globalVaultLastSync ? 'آخر مزامنة مشتركة: ' + new Date(globalVaultLastSync).toLocaleTimeString() : 'المزامنة المشتركة جاهزة')
      );
      panelBody.appendChild(info);

      const persistBtn = el('button', btnStyle(false), 'طلب مساحة تخزين دائمة من المتصفح');
      persistBtn.type = 'button'; persistBtn.addEventListener('click', requestPersistentStorage);
      const syncBtn = el('button', btnStyle(true), 'مزامنة كل فيديوهات هذا الموقع مع المواقع الأخرى');
      syncBtn.type = 'button'; syncBtn.addEventListener('click', syncAllLocalClipsToGlobal);
      panelBody.append(persistBtn, syncBtn);

      const replayBtn = el('button', { ...btnStyle(true), width: '100%', padding: '7px', background: '#0f766e', borderColor: '#14b8a6' }, t('replayVault'));
      replayBtn.type = 'button'; replayBtn.addEventListener('click', replayWatchedFromVault);
      const saveBtn = el('button', { ...btnStyle(true), width: '100%', padding: '7px', background: '#16a34a', borderColor: '#16a34a' }, t('saveAV'));
      saveBtn.type = 'button'; saveBtn.addEventListener('click', exportWatchedMuxed);
      const audBtn = el('button', { ...btnStyle(false), width: '100%', borderColor: '#38bdf8', color: '#7dd3fc' }, t('saveWatchedAud'));
      audBtn.type = 'button'; audBtn.addEventListener('click', exportWatchedAudioOnly);
      const allSitesBtn = el('button', { ...btnStyle(true), width: '100%', padding: '7px', background: '#0ea5e9', borderColor: '#0ea5e9' }, t('saveAllSitesSession'));
      allSitesBtn.type = 'button'; allSitesBtn.addEventListener('click', () => exportFullSessionStitched(true));
      const siteBtn = el('button', { ...btnStyle(false), width: '100%' }, t('saveSiteSession'));
      siteBtn.type = 'button'; siteBtn.addEventListener('click', () => exportFullSessionStitched(false));

      const codecTitle = el('div', { fontWeight: '700', color: '#bae6fd', marginTop: '5px' }, 'المحفوظ حسب الترميز — عدد الفيديوهات والمواقع');
      const codecRow = el('div', { display: 'grid', gridTemplateColumns: 'repeat(3, 1fr)', gap: '5px' });
      const codecDefs = [['av1','AV1'],['vp9','VP9'],['h264','H.264']];
      for (const [codec, label] of codecDefs) {
        const b = el('button', btnStyle(false), label + '\nجارٍ تحديث العدادات');
        b.type = 'button'; b.style.whiteSpace = 'pre-line';
        b.addEventListener('click', () => exportCodecSession(codec));
        codecRow.appendChild(b);
      }
      const unknownInfo = el('div', { color: '#94a3b8', fontSize: '9px' }, 'المقاطع التي لم يمكن تحديد ترميزها بدقة ستظهر ضمن الإجمالي العام دون نسبتها خطأً إلى AV1 أو VP9 أو H.264.');
      panelBody.append(replayBtn, saveBtn, audBtn, allSitesBtn, siteBtn, codecTitle, codecRow, unknownInfo);
      if (dlStatus) panelBody.appendChild(el('div', { color: '#38bdf8', fontSize: '10px' }, dlStatus));
      refreshCodecDashboard().then(() => {
        if (!expanded || activeTab !== 'offline' || !panelBody) return;
        const buttons = codecRow.querySelectorAll('button');
        codecDefs.forEach(([codec, label], i) => {
          const d = codecDashboard[codec] || { clips: 0, sites: 0, bytes: 0 };
          buttons[i].textContent = label + '\n' + d.clips + ' فيديو · ' + d.sites + ' مواقع';
          buttons[i].title = 'الحجم المحفوظ: ' + bytesFmt(d.bytes);
        });
      });
    } else if (activeTab === 'links') {
      const heading = el('div', { fontWeight: '700', color: '#bae6fd' }, 'تحليل مصادر التنزيل الفعلية');
      const desc = el('div', { color: '#94a3b8', fontSize: '10px', lineHeight: '1.5' }, 'لن تظهر هنا روابط عشوائية. اضغط تحليل الصفحة لفحص الرابط والـManifest والتأكد من وجود مقاطع قابلة للتنزيل.');
      const analyzeBtn = el('button', { ...btnStyle(true), width: '100%', padding: '8px' }, downloadAnalysisBusy ? 'جاري التحليل...' : 'تحليل الصفحة واستخراج روابط التنزيل الصالحة');
      analyzeBtn.type = 'button'; analyzeBtn.disabled = downloadAnalysisBusy;
      analyzeBtn.addEventListener('click', analyzeDownloadSources);
      panelBody.append(heading, desc, analyzeBtn);
      if (downloadAnalysis.status) panelBody.appendChild(el('div', { color: '#7dd3fc', fontSize: '10px' }, downloadAnalysis.status));
      if (downloadAnalysis.checkedAt) {
        panelBody.appendChild(el('div', { color: '#94a3b8', fontSize: '9px' }, 'تم الفحص: ' + new Date(downloadAnalysis.checkedAt).toLocaleTimeString() + ' · مستبعد: ' + downloadAnalysis.skipped));
      }
      for (const item of downloadAnalysis.items || []) {
        const sc = el('div', { background: 'rgba(255,255,255,0.05)', padding: '7px', borderRadius: '8px', display: 'flex', flexDirection: 'column', gap: '4px' });
        const title = item.title || document.title || 'وسائط';
        sc.appendChild(el('div', { fontWeight: '700', color: '#e2e8f0', fontSize: '11px', overflowWrap: 'anywhere' }, title));
        sc.appendChild(el('div', { color: '#94a3b8', fontSize: '9px', overflowWrap: 'anywhere' }, (item.source || item.type.toUpperCase()) + ' · ' + (item.codec || item.type.toUpperCase())));
        sc.appendChild(el('div', { color: '#86efac', fontSize: '10px' }, item.type === 'mediastream' ? 'حجم التسجيل يتحدد أثناء تسجيل البث' : humanBytes(item.sizeBytes, item.sizeIsEstimate)));
        if (item.segmentCount) sc.appendChild(el('div', { color: '#cbd5e1', fontSize: '10px' }, item.type === 'youtube'
          ? 'مسارات يوتيوب المختارة: ' + item.segmentCount + ' · الحجم يحسب مسارات الفيديو والصوت المختارة فقط'
          : item.type === 'direct'
            ? (item.rangeSupported ? 'ملف مباشر · النطاقات: ' + item.segmentCount + ' · محفوظ: ' + item.cachedSegments + ' · متبقٍ: ' + item.remainingSegments : 'ملف مباشر · ' + (item.cachedSegments ? 'موجود بالكامل بالكاش' : 'تنزيل مباشر كامل'))
            : 'الأجزاء: ' + item.segmentCount + ' · موجودة: ' + item.cachedSegments + ' · المتبقي: ' + item.remainingSegments));
        if (item.audioAvailable) sc.appendChild(el('div', { color: '#7dd3fc', fontSize: '9px' }, 'يوجد مسار صوت منفصل قابل للاختيار'));
        const actions = el('div', { display: 'flex', gap: '5px', flexWrap: 'wrap' });
        const dl = el('button', btnStyle(true), item.type === 'mediastream' ? 'بدء تسجيل البث الحي' : item.type === 'blob' ? 'حفظ ملف Blob' : item.type === 'youtube' ? 'تنزيل الفيديو والصوت' : 'تنزيل هذا الفيديو');
        dl.type = 'button'; dl.addEventListener('click', () => startVerifiedDownload(item, false));
        actions.appendChild(dl);
        if (item.audioAvailable && item.type !== 'direct') {
          const aud = el('button', btnStyle(false), 'تنزيل الصوت');
          aud.type = 'button'; aud.addEventListener('click', () => startVerifiedDownload(item, true));
          actions.appendChild(aud);
        }
        sc.appendChild(actions);
        panelBody.appendChild(sc);
      }
      if (liveMediaRecorder && liveMediaRecorder.state !== 'inactive') {
        const stopRecordBtn = el('button', { ...btnStyle(true), width: '100%', background: '#dc2626', borderColor: '#dc2626' }, 'إيقاف تسجيل البث وحفظ الملف');
        stopRecordBtn.type = 'button'; stopRecordBtn.addEventListener('click', stopLiveMediaStreamRecording);
        panelBody.appendChild(stopRecordBtn);
      } else if (dlDownloading) {
        const cancelBtn = el('button', { ...btnStyle(true), width: '100%', background: '#dc2626', borderColor: '#dc2626' }, t('cancelDl'));
        cancelBtn.type = 'button'; cancelBtn.addEventListener('click', cancelActiveDownload);
        panelBody.appendChild(cancelBtn);
      }
      if (dlStatus) panelBody.appendChild(el('div', { color: '#38bdf8', fontSize: '10px' }, dlStatus));
    } else if (activeTab === 'telemetry') {
      const ahead = getAhead(activeVideo);
      const target = getEffectiveTarget();
      const lines = [
        'Engine        : V14.9 Universal Multi-Site Adapters (' + (typeof GM_xmlhttpRequest === 'function' ? 'GM CORS+Hub ON' : 'Fallback Mode') + ')',
        'Smart Phase   : ' + smartPhase.toUpperCase() + (smartPhase === 'seek' ? ' (' + secondsUntilSteady + 's)' : ''),
        'Ahead/Target  : ' + ahead.toFixed(2) + 's / ' + (target || '∞') + 's',
        'Adapters      : ' + (detectedAdapterNames.join(', ') || 'Scanning'),
        'Codecs        : ' + (getDiscoveredCodecSummary() || getActiveCodecs().join(' | ') || '—'),
        'Page Scan     : ' + pageScanStatus,
        'RAM Cache     : ' + bytesFmt(memSegmentBytes) + ' LRU / Disk: ' + bytesFmt(persistedBytesTotal),
        'Cache Hits    : ' + cacheHits + ' (' + bytesFmt(cacheSavedBytes) + ' saved via Fetch+XHR)',
      ];
      panelBody.appendChild(el('pre', { margin: '0', fontFamily: 'monospace', fontSize: '11px', lineHeight: '1.55', color: '#cbd5e1', whiteSpace: 'pre-wrap' }, lines.join('\n')));
    }
  }

  function refreshUI() {
    selectVideo();
    ensureUI();
    if (!uiHost) return;
    uiHost.style.display = expanded ? 'block' : 'none';

    const curT = activeVideo ? safe(() => activeVideo.currentTime, 0) : lastVideoTime;
    if (activeVideo && Math.abs(curT - lastVideoTime) > 1.85) triggerSeekReset();
    if (activeVideo) lastVideoTime = curT;

    const target = getEffectiveTarget();
    syncNativePlayerTuners(target);

    const ahead = getAhead(activeVideo);
    const heldNow = isAnyBufferHeld();
    const pct = target > 0 ? Math.min(100, Math.round((ahead / target) * 100)) : 100;

    if (miniChip) {
      miniChip.textContent = ahead.toFixed(1) + 's';
      miniChip.style.color = !cfg.engineEnabled ? '#94a3b8' : heldNow ? '#fbbf24' : '#38bdf8';
    }
    barFill.style.width = pct + '%';
    barFill.style.background = !cfg.engineEnabled ? '#64748b' : heldNow ? '#f59e0b' : '#38bdf8';
    barAheadLabel.textContent = ahead.toFixed(1) + 's / ' + (target > 0 ? target + 's' : 'OFF');
    barModeBtn.textContent = t('externalPlayer');
    barStatusLabel.textContent = !cfg.engineEnabled ? t('off') : heldNow ? t('hold') : t(smartPhase);
    barStatusLabel.style.color = !cfg.engineEnabled ? '#94a3b8' : heldNow ? '#fbbf24' : smartPhase === 'steady' ? '#4ade80' : '#38bdf8';

    const codecs = getActiveCodecs();
    barCodecLabel.textContent = codecs.some(c => /av01/i.test(c)) ? 'AV1' : codecs.some(c => /vp0?9/i.test(c)) ? 'VP9' : codecs.some(c => /avc1/i.test(c)) ? 'H264' : 'MEDIA';
    barVaultLabel.textContent = bytesFmt(persistedBytesTotal || vault.totalBytes);

    if (expanded && (panelDirty || Date.now() - lastPanelRenderTime > 1200)) {
      renderPanelBody();
    }
  }


  function openIbrahimPanel(tabName) {
    ensureUI();
    if (!uiHost || !panelEl) return;
    activeTab = ['control', 'offline', 'links', 'telemetry'].includes(tabName) ? tabName : 'control';
    cfg.hudMinimized = true;
    expanded = true;
    saveConfig();
    applyMinimizeState();
    if (barEl) barEl.style.display = 'none';
    if (miniChip) miniChip.style.display = 'none';
    panelEl.style.display = 'block';
    uiHost.style.display = 'block';
    panelDirty = true;
    renderPanelBody();
    refreshUI();
  }

  function closeIbrahimPanel() {
    expanded = false;
    cfg.hudMinimized = true;
    saveConfig();
    if (panelEl) panelEl.style.display = 'none';
    if (uiHost) uiHost.style.display = 'none';
  }

  if (typeof GM_registerMenuCommand === 'function') {
    GM_registerMenuCommand('إبراهيم · إعدادات البفر', () => openIbrahimPanel('control'));
    GM_registerMenuCommand('إبراهيم · التنزيلات وتحليل الوسائط', () => openIbrahimPanel('links'));
    GM_registerMenuCommand('إبراهيم · الترميز واستهلاك البيانات', () => openIbrahimPanel('telemetry'));
    GM_registerMenuCommand('إبراهيم · إغلاق لوحة الوسائط', closeIbrahimPanel);
  }

  observeRoot(document);
  // Queue drain runs only when buffered chunks are queued; UI refresh remains lightweight.
  setInterval(() => {
    if (queueCount > 0) processQueue();
  }, 180);
  setInterval(() => {
    handleSpaNavigationIfChanged();
    refreshUI();
  }, 500);
})();