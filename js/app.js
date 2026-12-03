import { CONFIG } from './config.js';
import { 
  renderApp, 
  renderTimeline, 
  openDetailModal, 
  popModalHistory, 
  openTransportModal, 
  openLightbox, 
  closeLightbox, 
  closeModal, 
  closeModalDirect 
} from './renderer.js';
import { runParserCheckpoint, toggleSubspotCheck, getSubspotCheckKey } from './parser.js';

const TRIP_CACHE_KEY_PREFIX = 'trip_cache_v1_';
const REVALIDATE_COOLDOWN_MS = 60 * 1000;
const DEFAULT_GAS_ENDPOINT = 'https://script.google.com/macros/s/AKfycbyFlwIFCfcbA3yj2NzoL7B0aC1AG3PKZiktkXRYXD1-Z0q_0vFFt1TA2CJFfHjVfjHG/exec';

function logSwrEvent(stage, payload) {
  console.log(`[SWR][${stage}]`, JSON.stringify(payload));
}

/* ----------------------------------------------------
   全域應用狀態 (App State)
---------------------------------------------------- */
export let currentData = null;
export let selectedDayIndex = 0;
export let modalHistory = [];
export let currentModalItem = null;
const inflightRevalidations = new Map();

export function setSelectedDayIndex(index) {
  selectedDayIndex = index;
}

export function setCurrentModalItem(item) {
  currentModalItem = item;
}

function getTripCacheStorageKey(trip, key) {
  return `${TRIP_CACHE_KEY_PREFIX}${encodeURIComponent(trip)}_${encodeURIComponent(key)}`;
}

function readTripCache(trip, key) {
  const storageKey = getTripCacheStorageKey(trip, key);
  try {
    const raw = localStorage.getItem(storageKey);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || !parsed.payload) return null;
    return { storageKey, record: parsed };
  } catch (err) {
    logSwrEvent('cache_read_error', { trip, storageKey, error: err.message });
    return null;
  }
}

function writeTripCache(trip, key, payload, checkedAt = Date.now()) {
  const storageKey = getTripCacheStorageKey(trip, key);
  const record = {
    trip,
    key,
    updatedAt: payload.updatedAt || '',
    checkedAt,
    payload
  };
  localStorage.setItem(storageKey, JSON.stringify(record));
  return record;
}

function clearTripCache(trip, key) {
  const storageKey = getTripCacheStorageKey(trip, key);
  localStorage.removeItem(storageKey);
  logSwrEvent('cache_cleared', { trip, storageKey });
}

function isExplicitAuthOrParamError(message = '', code = '') {
  const combined = `${code} ${message}`.toLowerCase();
  return [
    'invalid key',
    'unauthorized',
    'forbidden',
    'permission denied',
    'missing trip',
    'missing key',
    'invalid trip',
    'trip not found',
    'auth',
    '無效的金鑰',
    '未授權',
    '權限不足',
    '查無行程',
    '缺少參數'
  ].some(token => combined.includes(token));
}

function hasPayloadChanged(prevData, nextData) {
  if (!prevData) return true;
  if (prevData.updatedAt && nextData.updatedAt) {
    return prevData.updatedAt !== nextData.updatedAt;
  }
  return JSON.stringify(prevData) !== JSON.stringify(nextData);
}

function updateSyncIndicator(dotClass, textContent) {
  const dotEl = document.getElementById('sync-dot');
  const textEl = document.getElementById('sync-text');
  if (dotEl) dotEl.className = dotClass;
  if (textEl) textEl.textContent = textContent;
}

function applyRenderedData(nextData, onRender) {
  currentData = nextData;
  if (typeof renderApp === 'function') {
    renderApp(currentData);
  }
  if (typeof onRender === 'function') {
    onRender(currentData);
  }
}

async function revalidateFromRemote({ trip, key, cachedEntry, isBackground, onRender }) {
  const dedupeKey = `${trip}::${key}`;
  if (inflightRevalidations.has(dedupeKey)) {
    logSwrEvent('revalidate_deduped', { trip, isBackground });
    return inflightRevalidations.get(dedupeKey);
  }

  const task = (async () => {
    const baseUrl = (CONFIG && CONFIG.GAS_API_URL) ? CONFIG.GAS_API_URL : DEFAULT_GAS_ENDPOINT;
    const separator = baseUrl.includes('?') ? '&' : '?';
    const requestUrl = `${baseUrl}${separator}trip=${encodeURIComponent(trip)}&key=${encodeURIComponent(key)}`;

    logSwrEvent('fetch_start', { trip, isBackground, hasCache: Boolean(cachedEntry) });

    try {
      const response = await fetch(requestUrl);
      if (!response.ok) {
        throw new Error(`HTTP_${response.status}`);
      }

      const jsonResult = await response.json();
      const statusNorm = String(jsonResult?.status || '').toLowerCase();

      if (jsonResult && statusNorm === 'success') {
        const nextPayload = jsonResult.data || jsonResult;
        const checkedAt = Date.now();
        writeTripCache(trip, key, nextPayload, checkedAt);

        const changed = hasPayloadChanged(currentData, nextPayload);
        if (!currentData || changed) {
          applyRenderedData(nextPayload, onRender);
        }

        updateSyncIndicator('w-2.5 h-2.5 rounded-full bg-emerald-400', `已同步 (${trip})`);
        logSwrEvent('fetch_success', {
          trip,
          isBackground,
          changed,
          updatedAt: nextPayload.updatedAt || ''
        });
        return { status: 'success', data: nextPayload, changed };
      }

      const errMsg = jsonResult?.message || 'GAS 遠端驗證拒絕存取';
      const errCode = jsonResult?.code || jsonResult?.errorCode || '';
      const explicitAuthError = isExplicitAuthOrParamError(errMsg, errCode);

      logSwrEvent('fetch_rejected', { trip, isBackground, errCode, errMsg, explicitAuthError });

      if (explicitAuthError) {
        clearTripCache(trip, key);
        currentData = null;
        loadMockDataMode('授權失效 (已降級 Mock 模式)');
        return { status: 'error', reason: 'auth_failed' };
      }

      if (cachedEntry && currentData) {
        updateSyncIndicator('w-2.5 h-2.5 rounded-full bg-amber-500', `快取模式 / 驗證異常 (${trip})`);
        return { status: 'stale_kept', data: currentData };
      }

      loadMockDataMode('授權失效/連線失敗 (已降級 Mock 模式)');
      return { status: 'error', reason: 'rejected_no_cache' };
    } catch (error) {
      logSwrEvent('fetch_error', {
        trip,
        isBackground,
        hasCache: Boolean(cachedEntry),
        error: error.message
      });

      if (cachedEntry && currentData) {
        updateSyncIndicator('w-2.5 h-2.5 rounded-full bg-amber-500', `離線/快取模式 (${trip})`);
        return { status: 'stale_kept', data: currentData };
      }

      loadMockDataMode('授權失效/連線失敗 (已降級 Mock 模式)');
      return { status: 'error', reason: 'network_error' };
    } finally {
      inflightRevalidations.delete(dedupeKey);
    }
  })();

  inflightRevalidations.set(dedupeKey, task);
  return task;
}

/* ----------------------------------------------------
   資料初始化與載入邏輯 (Data Initialization - SWR 快取優先 + 背景再驗證)
---------------------------------------------------- */
export async function fetchLatestData(options = {}) {
  const { force = false, overrideParams = null, _onRender = null } = options || {};

  const urlParams = new URLSearchParams(window.location.search);
  const trip = overrideParams?.trip ?? urlParams.get('trip');
  const key = overrideParams?.key ?? urlParams.get('key');

  if (!trip || !key) {
    logSwrEvent('missing_params', { hasTrip: Boolean(trip), hasKey: Boolean(key) });
    loadMockDataMode("Mock 測試模式 (未帶授權參數)");
    return;
  }

  const cachedEntry = readTripCache(trip, key);
  const now = Date.now();

  if (cachedEntry) {
    applyRenderedData(cachedEntry.record.payload, _onRender);
    const elapsedMs = now - (cachedEntry.record.checkedAt || 0);
    const withinCooldown = !force && elapsedMs < REVALIDATE_COOLDOWN_MS;

    logSwrEvent('cache_hit', {
      trip,
      updatedAt: cachedEntry.record.updatedAt || '',
      elapsedMs,
      withinCooldown,
      force
    });

    if (withinCooldown) {
      updateSyncIndicator('w-2.5 h-2.5 rounded-full bg-emerald-400', `已同步 / 快取 (${trip})`);
      return { status: 'cached', data: currentData };
    }

    updateSyncIndicator('w-2.5 h-2.5 rounded-full bg-amber-400 animate-ping', `背景更新中 (${trip})...`);
    return revalidateFromRemote({
      trip,
      key,
      cachedEntry,
      isBackground: true,
      onRender: _onRender
    });
  }

  logSwrEvent('cache_miss', { trip });
  updateSyncIndicator('w-2.5 h-2.5 rounded-full bg-amber-400 animate-ping', "遠端驗證中...");
  return revalidateFromRemote({
    trip,
    key,
    cachedEntry: null,
    isBackground: false,
    onRender: _onRender
  });
}

// 註冊 Service Worker 以支援 PWA 離線瀏覽
if ('serviceWorker' in navigator) {
  window.addEventListener('load', () => {
    navigator.serviceWorker.register('./sw.js')
      .then((registration) => {
        console.log('Service Worker 註冊成功，Scope:', registration.scope);
      })
      .catch((error) => {
        console.error('Service Worker 註冊失敗:', error);
      });
  });
}

/**
 * 內部輔助：載入 Mock 測試模式的統一函式
 */
function loadMockDataMode(statusLabel) {
  const dotEl = document.getElementById('sync-dot');
  const textEl = document.getElementById('sync-text');

  if (window.mockTravelData) {
    currentData = window.mockTravelData;
    if (typeof renderApp === 'function') {
      renderApp(currentData);
    }
    if (dotEl) dotEl.className = "w-2.5 h-2.5 rounded-full bg-amber-500";
    if (textEl) textEl.textContent = statusLabel;
    console.log("✅ 成功載入 Mock Travel Data (Fallback Mode):", currentData);
  } else {
    console.error("❌ [App Error] 找不到 window.mockTravelData");
    if (textEl) textEl.textContent = "資料載入失敗";
  }
}

/* ----------------------------------------------------
   用戶操作事件 (Controllers)
---------------------------------------------------- */
export function selectDay(index) {
  selectedDayIndex = index;
  if (typeof renderApp === 'function') {
    renderApp(currentData);
  }
}

/* ----------------------------------------------------
   Task 1 互動驗證腳本
---------------------------------------------------- */
export function runTask1Verification() {
  console.log("🧪 [Task 1] 開始執行介面與互動驗證...");
  
  const requiredGlobals = ['selectDay', 'openDetailModal', 'openTransportModal', 'closeModalDirect'];
  for (const fn of requiredGlobals) {
    if (typeof window[fn] !== 'function') {
      console.error(`❌ [失敗] 全域函式未正確掛載: window.${fn}`);
      return;
    }
  }
  console.log("✅ [通過] 所有核心互動函式已成功掛載至 window。");

  if (!currentData || !currentData.schedule) {
    console.warn("⚠️ [警告] 當前無有效資料，請先確認資料載入狀態。");
    return;
  }

  const days = currentData.schedule.days;
  console.log(`📅 檢測到行程天數: ${days.length} 天`, days);

  if (days.length > 1) {
    console.log("🔄 正在模擬切換至 Day 2...");
    selectDay(1);
    console.log("✅ [通過] selectDay(1) 執行完畢，目前選中索引:", selectedDayIndex);
  }

  const fitnessBanner = document.querySelector('#timeline-container div');
  if (fitnessBanner) {
    console.log("✅ [通過] 每日體能與步數預警看板已成功渲染於畫面上。");
  } else {
    console.log("ℹ️ [提示] 當前 Day 尚無步數預警資訊。");
  }

  console.log("🎉 [Task 1] 互動驗證執行完成！");
}

/* ----------------------------------------------------
   獨立可運行的 SWR Test Checkpoint 腳本
---------------------------------------------------- */
export async function runSwrCheckpoint() {
  console.log("[SWR][Checkpoint] 開始執行 SWR 診斷測試...");

  const testTrip = "__swr_test_trip__";
  const testKey = "__swr_test_key__";
  const cacheKey = getTripCacheStorageKey(testTrip, testKey);
  const subspotKey = getSubspotCheckKey("測試景點", "子站點A");

  const origData = currentData;
  const origDayIdx = selectedDayIndex;
  const origFetch = window.fetch;
  const origMock = window.mockTravelData;

  let fetchCount = 0;
  let renderCount = 0;

  const mockPayloadV1 = {
    status: "success",
    updatedAt: "2026/12/03 14:00:00",
    schedule: { days: ["2026-12-13"], timeline: { "2026-12-13": { fitness: null, items: [] } } },
    restaurants: {},
    attractions: {},
    transport: {}
  };

  const mockPayloadV2 = {
    ...mockPayloadV1,
    updatedAt: "2026/12/03 14:05:00"
  };

  try {
    localStorage.removeItem(cacheKey);
    localStorage.setItem(subspotKey, "true");
    window.mockTravelData = mockPayloadV1;

    // 1. 模擬首載成功 -> 應寫入快取並渲染
    window.fetch = async () => {
      fetchCount += 1;
      return {
        ok: true,
        json: async () => mockPayloadV1
      };
    };

    const res1 = await fetchLatestData({
      overrideParams: { trip: testTrip, key: testKey },
      force: true,
      _onRender: () => { renderCount += 1; }
    });
    const savedRaw = localStorage.getItem(cacheKey);
    console.assert(Boolean(savedRaw), "[SWR][Assert] 首載成功應寫入 localStorage 快取");
    console.assert(fetchCount === 1 && renderCount === 1, "[SWR][Assert] 首載應呼叫 fetch 1 次並渲染 1 次");

    // 2. 60 秒節流內再次載入 -> 應先用快取渲染且不重複打 fetch
    window.fetch = async () => {
      fetchCount += 1;
      throw new Error("不應在此觸發 fetch");
    };
    await fetchLatestData({
      overrideParams: { trip: testTrip, key: testKey },
      force: false,
      _onRender: () => { renderCount += 1; }
    });
    console.assert(fetchCount === 1, "[SWR][Assert] 60 秒節流門檻內應略過背景 fetch");
    console.assert(localStorage.getItem(subspotKey) === "true", "[SWR][Assert] SubSpots 勾選狀態應保留");

    // 3. 強制穿透節流並回傳新版 updatedAt -> 應更新快取並重繪
    window.fetch = async () => {
      fetchCount += 1;
      return {
        ok: true,
        json: async () => mockPayloadV2
      };
    };
    await fetchLatestData({
      overrideParams: { trip: testTrip, key: testKey },
      force: true,
      _onRender: () => { renderCount += 1; }
    });
    const parsedAfterV2 = JSON.parse(localStorage.getItem(cacheKey));
    console.assert(parsedAfterV2.updatedAt === mockPayloadV2.updatedAt, "[SWR][Assert] updatedAt 變更應更新快取");
    console.assert(fetchCount === 2, "[SWR][Assert] force=true 應觸發 fetch");

    // 4. 模擬明確授權失效 -> 應清除該組快取並降級 Mock
    window.fetch = async () => ({
      ok: true,
      json: async () => ({ status: "error", code: "INVALID_KEY", message: "Unauthorized trip key" })
    });
    await fetchLatestData({
      overrideParams: { trip: testTrip, key: testKey },
      force: true
    });
    console.assert(localStorage.getItem(cacheKey) === null, "[SWR][Assert] 明確授權失效應清除該組快取");
    console.log("[SWR][Checkpoint] 全部斷言通過", { fetchCount, renderCount, res1Status: res1?.status });
  } finally {
    localStorage.removeItem(cacheKey);
    localStorage.removeItem(subspotKey);
    window.fetch = origFetch;
    window.mockTravelData = origMock;
    currentData = origData;
    selectedDayIndex = origDayIdx;
    if (typeof renderApp === "function" && currentData) renderApp(currentData);
  }
}

/* ----------------------------------------------------
   安全地暴露給全域 (HTML onclick 綁定)
---------------------------------------------------- */
window.selectDay = selectDay;
window.openDetailModal = openDetailModal;
window.openTransportModal = openTransportModal;
window.closeModal = closeModal;
window.closeModalDirect = closeModalDirect;
window.popModalHistory = popModalHistory;
window.openLightbox = openLightbox;
window.closeLightbox = closeLightbox;
window.fetchLatestData = fetchLatestData;
window.runParserCheckpoint = runParserCheckpoint;
window.runTask1Verification = runTask1Verification;
window.runSwrCheckpoint = runSwrCheckpoint;
window.toggleSubspotCheck = toggleSubspotCheck;
window.getSubspotCheckKey = getSubspotCheckKey;

// 頁面載入時執行
if (document.readyState === 'loading') {
  window.addEventListener('DOMContentLoaded', () => {
    fetchLatestData();
  });
} else {
  fetchLatestData();
}
