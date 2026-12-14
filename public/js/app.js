/**
 * Tableau AI DTSEN - Multi-Topic Insight Extension
 * Hybrid Fast Loading (~2.5s) + Silent In-Memory Background Prefetch
 */

// Application State
const state = {
  dashboard: null,
  availableWorksheets: [],
  filterUnregisterHandlers: [],
  debounceTimer: null,
  debounceDelayMs: 900,
  activeAbortController: null,
  prefetchAbortController: null,
  isTableauEnvironment: false,
  language: 'id',
  activeTopic: 'overview',
  allTopics: ['overview', 'desil', 'wilayah', 'integrasi', 'anggaran', 'temuan'],
  cachedInsights: {}, // { overview: '', desil: '', wilayah: '', integrasi: '', anggaran: '', temuan: '' }
  lastFingerprint: null,
  isGenerating: false,
  isPrefetching: false,
  generationId: 0,
  extractedPayload: null
};

const CACHE_STORAGE_KEY = 'dtsen_insight_cache_v2';
const CACHE_TTL_MS = 24 * 60 * 60 * 1000; // 24 hours
const CACHE_MAX_ENTRIES = 20;

function readSessionCache(fingerprint) {
  try {
    const raw = sessionStorage.getItem(CACHE_STORAGE_KEY);
    if (!raw) return null;
    const store = JSON.parse(raw);
    const entry = store[fingerprint];
    if (!entry || !entry.ts || (Date.now() - entry.ts > CACHE_TTL_MS)) {
      return null;
    }
    return entry.insights || null;
  } catch (e) {
    return null;
  }
}

function writeSessionCache(fingerprint, insightsObj) {
  try {
    const raw = sessionStorage.getItem(CACHE_STORAGE_KEY);
    const store = raw ? JSON.parse(raw) : {};
    store[fingerprint] = { ts: Date.now(), insights: insightsObj };
    const keys = Object.keys(store);
    if (keys.length > CACHE_MAX_ENTRIES) {
      keys.sort((a, b) => (store[a].ts || 0) - (store[b].ts || 0));
      for (let i = 0; i < keys.length - CACHE_MAX_ENTRIES; i++) {
        delete store[keys[i]];
      }
    }
    sessionStorage.setItem(CACHE_STORAGE_KEY, JSON.stringify(store));
  } catch (e) {}
}

// DOM Elements
const elements = {
  pillsToolbar: document.getElementById('pillsToolbar'),
  pills: document.querySelectorAll('.topic-pill'),
  loadingView: document.getElementById('loadingView'),
  loadingHint: document.getElementById('loadingHint'),
  insightView: document.getElementById('insightView'),
  errorView: document.getElementById('errorView'),
  errorMessage: document.getElementById('errorMessage')
};

// Initialize Application on DOM Ready
document.addEventListener('DOMContentLoaded', () => {
  initTopicPillListeners();
  initTableauExtension();
});

/**
 * 1. Initialize Topic Pill Button Click Listeners
 */
function initTopicPillListeners() {
  elements.pills.forEach(pill => {
    pill.addEventListener('click', () => {
      const selectedTopic = pill.getAttribute('data-topic');
      if (selectedTopic === state.activeTopic && !state.isGenerating) {
        return;
      }
      switchTopic(selectedTopic);
    });
  });
}

/**
 * Switch Active Topic Pill with Instant Render from Memory Cache
 * 100% PASSIVE: Only reads from memory cache, ZERO network requests!
 */
function switchTopic(newTopic) {
  state.activeTopic = newTopic;

  // Update UI Pills styling
  elements.pills.forEach(p => {
    const isCurrent = p.getAttribute('data-topic') === newTopic;
    p.classList.toggle('active', isCurrent);
    p.setAttribute('aria-selected', isCurrent ? 'true' : 'false');
  });

  // 1. If insight for this topic is already in memory cache, render instantly (0ms lag!)
  if (state.cachedInsights[newTopic]) {
    renderInsightMarkdown(state.cachedInsights[newTopic]);
    setLoadingState(false);
    return;
  }

  // 2. If not yet in cache:
  // If nothing is currently fetching, trigger an immediate on-demand recovery fetch so it never spins forever
  if (!state.isGenerating && !state.isPrefetching && state.extractedPayload) {
    setLoadingState(true, 'Sedang menyiapkan insight untuk topik ini...');
    const genId = state.generationId;
    const signal = state.activeAbortController ? state.activeAbortController.signal : undefined;
    fetchSingleTopic(newTopic, state.extractedPayload, signal)
      .then(res => {
        if (genId !== state.generationId) return;
        if (res && res.insight) {
          state.cachedInsights[newTopic] = res.insight;
          if (state.lastFingerprint) writeSessionCache(state.lastFingerprint, state.cachedInsights);
          if (state.activeTopic === newTopic) {
            renderInsightMarkdown(res.insight);
            setLoadingState(false);
          }
        } else if (state.activeTopic === newTopic) {
          showError('Gagal memuat insight untuk topik ini.');
        }
      })
      .catch(err => {
        if (err && err.name === 'AbortError') return;
        if (genId === state.generationId && state.activeTopic === newTopic) {
          showError(err.message || 'Gagal memuat insight untuk topik ini.');
        }
      });
    return;
  }

  // 3. Otherwise, still being processed by active/background request
  setLoadingState(true, 'Sedang menyiapkan insight untuk topik ini...');
}

/**
 * 2. Initialize Tableau Extensions SDK
 */
function initTableauExtension() {
  if (typeof tableau !== 'undefined' && tableau.extensions && tableau.extensions.initializeAsync) {
    tableau.extensions.initializeAsync().then(() => {
      state.isTableauEnvironment = true;
      state.dashboard = tableau.extensions.dashboardContent.dashboard;
      state.availableWorksheets = state.dashboard.worksheets || [];

      console.log('[Tableau AI DTSEN] Connected to Dashboard:', state.dashboard.name);
      detectDashboardLanguage();
      attachAllEventListeners();
      
      // Initial Fast Insight Generation
      triggerDataExtractionAndAnalysis();

    }).catch((err) => {
      console.error('[Tableau AI DTSEN] initializeAsync error:', err);
      setupBrowserPreviewMode();
    });
  } else {
    setupBrowserPreviewMode();
  }
}

/**
 * Fallback Browser Preview Mode (When opened directly in Chrome/Edge/Safari outside Tableau)
 * DILARANG NEMBAK API KE OPENROUTER! Hanya tampilkan pesan bahwa halaman ini adalah ekstensi Tableau.
 */
function setupBrowserPreviewMode() {
  state.isTableauEnvironment = false;
  detectDashboardLanguage();
  console.log('[Tableau AI DTSEN] Running in standalone browser preview. API calls disabled.');
  
  // Render demo placeholder without calling OpenRouter
  hideAllViews();
  elements.insightView.classList.remove('hidden');
  elements.insightView.innerHTML = `
    <div style="padding: 16px; background: rgba(0,0,0,0.03); border-radius: 8px; font-size: 13px; color: #475569; line-height: 1.6;">
      <strong>Mode Preview Browser Terdeteksi.</strong><br>
      Ekstensi ini dirancang khusus untuk berjalan di dalam <strong>Tableau Desktop / Tableau Server</strong>.<br>
      Panggilan API ke OpenRouter dinonaktifkan di browser biasa untuk mencegah pemborosan token. Silakan gunakan ekstensi ini di dashboard Tableau Anda.
    </div>
  `;
}

/**
 * 3. Attach Filter & Parameter Listeners Across All Worksheets
 */
function attachAllEventListeners() {
  state.filterUnregisterHandlers.forEach(unregister => {
    try { unregister(); } catch (e) {}
  });
  state.filterUnregisterHandlers = [];

  state.availableWorksheets.forEach(ws => {
    try {
      const unregFilter = ws.addEventListener(
        tableau.TableauEventType.FilterChanged,
        onTableauFilterChanged
      );
      state.filterUnregisterHandlers.push(unregFilter);

      const unregSelection = ws.addEventListener(
        tableau.TableauEventType.MarkSelectionChanged,
        onTableauFilterChanged
      );
      state.filterUnregisterHandlers.push(unregSelection);
    } catch (e) {
      console.warn('[Tableau AI DTSEN] Listener warning on worksheet:', ws.name, e);
    }
  });

  if (state.dashboard && state.dashboard.getParametersAsync) {
    state.dashboard.getParametersAsync().then(params => {
      params.forEach(param => {
        try {
          const unregParam = param.addEventListener(
            tableau.TableauEventType.ParameterChanged,
            onTableauFilterChanged
          );
          state.filterUnregisterHandlers.push(unregParam);
        } catch (e) {}
      });
    }).catch(() => {});
  }
}

/**
 * 4. Debounced Filter Handler
 */
function onTableauFilterChanged() {
  clearTimeout(state.debounceTimer);
  
  const isEn = state.language === 'en';
  setLoadingState(true, isEn ? 'Updating DTSEN data...' : 'Sedang menganalisis dan memproses insight...');

  state.debounceTimer = setTimeout(() => {
    triggerDataExtractionAndAnalysis();
  }, state.debounceDelayMs);
}

/**
 * 5. Extract Data & Execute Fast Hybrid Priority + Background Prefetch
 */
async function triggerDataExtractionAndAnalysis() {
  const myGenId = ++state.generationId;

  // Abort previous priority & background requests
  if (state.activeAbortController) {
    state.activeAbortController.abort();
  }
  if (state.prefetchAbortController) {
    state.prefetchAbortController.abort();
  }

  state.activeAbortController = new AbortController();
  state.prefetchAbortController = new AbortController();
  const currentSignal = state.activeAbortController.signal;

  state.isGenerating = true;
  state.isPrefetching = false;
  setLoadingState(true, 'Sedang menganalisis dan memproses insight...');

  try {
    let payload = {};

    if (state.isTableauEnvironment && state.dashboard) {
      const combinedSheetsData = [];
      let totalDataRows = 0;
      const allAppliedFilters = [];

      for (const ws of state.availableWorksheets) {
        if (window.DtsenAggregator && !window.DtsenAggregator.shouldReadWorksheet(ws.name)) {
          continue;
        }
        try {
          const summaryData = await ws.getSummaryDataAsync({ maxRows: 100 });
          const wsFilters = await ws.getFiltersAsync();

          const columns = summaryData.columns.map(c => c.fieldName);
          const rows = summaryData.data.map(r => {
            return r.map((cell, colIdx) => {
              let val = (cell.formattedValue !== undefined && cell.formattedValue !== null && cell.formattedValue !== '') 
                ? cell.formattedValue 
                : cell.value;
              
              const colName = (columns[colIdx] || '').toLowerCase();
              if (
                typeof val === 'number' || 
                (typeof val === 'string' && /^-?\d+([.,]\d+)?$/.test(val.trim()))
              ) {
                const num = typeof val === 'number' ? val : parseFloat(val.replace(',', '.'));
                if (
                  (colName.includes('persen') || colName.includes('percent') || colName.includes('rate') || colName.includes('rasio') || colName.includes('ratio')) &&
                  !String(val).includes('%')
                ) {
                  const isEn = state.language === 'en';
                  const percentValue = Math.abs(num) <= 1.0 ? (num * 100) : num;
                  const formattedPercent = percentValue.toFixed(2);
                  val = isEn ? `${formattedPercent}%` : `${formattedPercent.replace('.', ',')}%`;
                }
              }
              return val;
            });
          });

          totalDataRows += rows.length;

          wsFilters.forEach(f => {
            if (f.appliedValues && f.appliedValues.length > 0) {
              const filterValues = f.appliedValues.map(v => v.formattedValue || v.value);
              allAppliedFilters.push({
                worksheet: ws.name,
                fieldName: f.fieldName,
                appliedValues: filterValues
              });
            }
          });

          combinedSheetsData.push({
            worksheetName: ws.name,
            columns: columns,
            rows: rows
          });
        } catch (err) {
          console.warn(`[Tableau AI DTSEN] Could not read worksheet ${ws.name}:`, err);
        }
      }

      const agg = window.DtsenAggregator;
      const dedupFilters = agg ? agg.deduplicateFilters(allAppliedFilters) : allAppliedFilters;
      const compactSummary = agg
        ? agg.buildCompactSummary(combinedSheetsData, dedupFilters, state.dashboard.name || 'Executive Dashboard DTSEN')
        : null;

      payload = {
        dashboardName: state.dashboard.name || 'Executive Dashboard DTSEN',
        appliedFilters: dedupFilters,
        compactSummary: compactSummary,
        sheetsData: compactSummary ? [] : combinedSheetsData,
        language: state.language
      };

    } else {
      payload = getDemoDtsenPayload();
    }

    const agg = window.DtsenAggregator;
    const fingerprint = agg
      ? agg.computeFingerprint(payload.compactSummary || payload.sheetsData, payload.appliedFilters, state.language)
      : null;

    if (myGenId !== state.generationId) return;

    // 1. Fingerprint Dedup: if data & filters didn't change, keep current insights (0 tokens!)
    if (fingerprint && fingerprint === state.lastFingerprint && state.cachedInsights[state.activeTopic]) {
      state.isGenerating = false;
      renderInsightMarkdown(state.cachedInsights[state.activeTopic]);
      setLoadingState(false);
      return;
    }

    // 2. Browser Session Cache hit (merge partial cache instead of wiping!)
    const existingCached = fingerprint ? (readSessionCache(fingerprint) || {}) : {};
    state.lastFingerprint = fingerprint;
    state.cachedInsights = { ...existingCached };
    state.extractedPayload = payload;

    if (state.cachedInsights[state.activeTopic]) {
      state.isGenerating = false;
      renderInsightMarkdown(state.cachedInsights[state.activeTopic]);
      setLoadingState(false);
      const missingFromCache = state.allTopics.filter(t => !state.cachedInsights[t]);
      if (missingFromCache.length > 0) {
        launchBackgroundBatchPrefetch(payload, missingFromCache, fingerprint, myGenId, state.prefetchAbortController.signal);
      }
      return;
    }

    // STEP 1: Fast Priority Fetch for Active Topic (~2-3s)
    const activeResult = await fetchSingleTopic(state.activeTopic, payload, currentSignal);
    if (myGenId !== state.generationId) return;

    state.isGenerating = false;

    if (activeResult && activeResult.insight) {
      state.cachedInsights[state.activeTopic] = activeResult.insight;
      if (fingerprint) writeSessionCache(fingerprint, state.cachedInsights);
      renderInsightMarkdown(activeResult.insight);
      setLoadingState(false);
    }

    // STEP 2: Single Batch Request for all remaining topics (2x Hybrid Architecture!)
    const remainingTopics = state.allTopics.filter(t => t !== state.activeTopic && !state.cachedInsights[t]);
    if (remainingTopics.length > 0) {
      launchBackgroundBatchPrefetch(payload, remainingTopics, fingerprint, myGenId, state.prefetchAbortController.signal);
    }

  } catch (error) {
    state.isGenerating = false;
    if (error.name === 'AbortError') {
      return;
    }
    console.error('[Tableau AI DTSEN] Error generating insight:', error);
    const isEn = state.language === 'en';
    
    let userFriendlyError = error.message;
    if (
      !userFriendlyError || 
      userFriendlyError.includes('Failed to fetch') || 
      userFriendlyError.includes('NetworkError') ||
      userFriendlyError.includes('Transient server error') ||
      userFriendlyError.includes('Load failed')
    ) {
      userFriendlyError = isEn
        ? 'Insight service is busy or connection was interrupted. Please adjust filters again.'
        : 'Layanan insight sedang sibuk atau koneksi tidak stabil. Silakan geser filter kembali.';
    }

    showError(userFriendlyError);
  }
}

/**
 * Fetch Single Topic Fast (~2.5s)
 */
async function fetchSingleTopic(topicName, basePayload, signal) {
  const requestBody = {
    ...basePayload,
    targetTopic: topicName
  };

  const result = await fetchWithRetry('/api/generate-dtsen-insight', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(requestBody),
    signal: signal
  }, 2, 1200);

  return result;
}

/**
 * Silent Background Batch Prefetch for Remaining 5 Topics in 1 Request
 */
async function launchBackgroundBatchPrefetch(basePayload, remainingTopics, fingerprint, genId, abortSignal) {
  if (!remainingTopics || remainingTopics.length === 0 || abortSignal.aborted) return;

  state.isPrefetching = true;
  try {
    const res = await fetchWithRetry('/api/generate-dtsen-insight', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        ...basePayload,
        topics: remainingTopics
      }),
      signal: abortSignal
    }, 2, 1200);

    if (genId !== state.generationId) return;

    if (res && res.insights && typeof res.insights === 'object') {
      remainingTopics.forEach(topic => {
        if (res.insights[topic]) {
          state.cachedInsights[topic] = res.insights[topic];
        }
      });
      if (fingerprint) writeSessionCache(fingerprint, state.cachedInsights);
      console.log(`[Tableau AI DTSEN] Batch-prefetched ${remainingTopics.length} topics in 1 request.`);
    }
  } catch (e) {
    if (e && e.name === 'AbortError') return;
    console.warn('[Tableau AI DTSEN] Silent batch prefetch failed:', e);
  } finally {
    if (genId === state.generationId) {
      state.isPrefetching = false;
    }
  }

  // Recovery guard: if user switched to a tab whose insight is still missing, fetch it directly so it never spins forever
  if (genId === state.generationId && !abortSignal.aborted) {
    if (state.cachedInsights[state.activeTopic]) {
      renderInsightMarkdown(state.cachedInsights[state.activeTopic]);
      setLoadingState(false);
    } else {
      try {
        const singleRes = await fetchSingleTopic(state.activeTopic, basePayload, abortSignal);
        if (genId !== state.generationId) return;
        if (singleRes && singleRes.insight) {
          state.cachedInsights[state.activeTopic] = singleRes.insight;
          if (fingerprint) writeSessionCache(fingerprint, state.cachedInsights);
          renderInsightMarkdown(singleRes.insight);
          setLoadingState(false);
        } else {
          showError('Gagal memuat insight untuk topik ini.');
        }
      } catch (err) {
        if (err && err.name === 'AbortError') return;
        if (genId === state.generationId) {
          showError(err.message || 'Gagal memuat insight untuk topik ini.');
        }
      }
    }
  }
}

/**
 * Resilient Fetch with Silent Auto-Retry
 */
async function fetchWithRetry(url, options, maxRetries = 2, delayMs = 1200) {
  let attempt = 0;
  while (attempt <= maxRetries) {
    try {
      const response = await fetch(url, options);
      
      if (!response.ok && [502, 503, 504].includes(response.status) && attempt < maxRetries) {
        throw new Error(`Transient server error: ${response.status}`);
      }

      const result = await response.json();
      if (!response.ok || !result.success) {
        throw new Error(result.error || `Server error: ${response.status}`);
      }
      return result;
    } catch (err) {
      if (err.name === 'AbortError' || (options.signal && options.signal.aborted)) {
        throw err;
      }

      attempt++;
      if (attempt > maxRetries) {
        throw err;
      }

      console.warn(`[Tableau AI DTSEN] Request attempt ${attempt}/${maxRetries} failed. Retrying...`, err);
      await new Promise(resolve => setTimeout(resolve, delayMs));
    }
  }
}

/**
 * 6. Render Markdown to DOM
 */
function renderInsightMarkdown(markdownText) {
  hideAllViews();
  elements.insightView.classList.remove('hidden');

  let rendered = false;
  if (typeof marked !== 'undefined' && marked.parse) {
    try {
      elements.insightView.innerHTML = marked.parse(markdownText);
      rendered = true;
    } catch (e) {
      console.warn('[Tableau AI DTSEN] marked.parse failed, fallback to regex:', e);
    }
  }
  
  if (!rendered) {
    const html = markdownText
      .replace(/\*\*(.*?)\*\*/g, '<strong>$1</strong>')
      .replace(/\*(.*?)\*/g, '<em>$1</em>')
      .replace(/\n\n/g, '<p></p>')
      .replace(/\n/g, '<br>');
    elements.insightView.innerHTML = html;
  }
}

/**
 * 7. UI State Management
 */
function setLoadingState(isLoading, customMessage) {
  if (isLoading) {
    hideAllViews();
    elements.loadingView.classList.remove('hidden');
    
    if (elements.loadingHint) {
      elements.loadingHint.textContent = customMessage || (state.language === 'en' ? 'Analyzing and processing insight...' : 'Sedang menganalisis dan memproses insight...');
    }
  }
}

function showError(message) {
  hideAllViews();
  elements.errorView.classList.remove('hidden');
  elements.errorMessage.textContent = message;
}

function hideAllViews() {
  elements.loadingView.classList.add('hidden');
  elements.insightView.classList.add('hidden');
  elements.errorView.classList.add('hidden');
}

/**
 * Demo Mock Payload for Testing DTSEN Dashboard Outside Tableau
 */
function getDemoDtsenPayload() {
  return {
    dashboardName: 'Executive Dashboard DTSEN - Data Tahun 2025',
    totalRows: 24,
    appliedFilters: [
      { fieldName: 'Wilayah', appliedValues: ['Semua Wilayah'] }
    ],
    sheetsData: [
      {
        worksheetName: 'Key_Statistics',
        columns: ['Metrik', 'Jumlah Individu', 'Individu Penerima', 'Persen Individu', 'Jumlah Keluarga', 'Keluarga Penerima', 'Persen Keluarga'],
        rows: [
          ['Total Agregat', '10.014.402', '4.906.878', '49,00%', '3.438.683', '2.048.122', '59,56%']
        ]
      },
      {
        worksheetName: 'Distribusi_Desil',
        columns: ['Kelompok Desil', 'Total Individu', 'Penerima Program', 'Penetrasi (%)'],
        rows: [
          ['Desil 1', '445.705', '214.119', '48,04%'],
          ['Desil 2-4', '1.988.050', '1.121.638', '57,88%'],
          ['Desil 5-6', '3.048.400', '1.790.350', '58,73%'],
          ['Desil 7-10', '4.719.817', '2.042.518', '43,28%']
        ]
      },
      {
        worksheetName: 'Distribusi_Wilayah',
        columns: ['Wilayah', 'Total Penduduk', 'Penerima Program', 'Penetrasi (%)'],
        rows: [
          ['Jakarta Timur', '2.903.640', '1.323.754', '45,59%'],
          ['Jakarta Barat', '2.360.388', '1.243.090', '52,66%'],
          ['Jakarta Selatan', '2.074.390', '987.387', '47,60%'],
          ['Jakarta Utara', '1.696.736', '835.706', '49,25%'],
          ['Jakarta Pusat', '950.002', '502.303', '52,87%'],
          ['Kepulauan Seribu', '29.246', '14.638', '50,05%']
        ]
      },
      {
        worksheetName: 'Integrasi_Pola_Program',
        columns: ['Kategori', 'Jumlah Program', 'Penerima Individu', 'Pola Usia'],
        rows: [
          ['Penerima 1 Program', '1 Program', '4.331.434', 'Dominasi Usia Produktif (PDPEMDA) & Pelajar (KJP)'],
          ['Penerima 2 Program', '2 Program', '558.869', 'Irisan KJP + Bantuan Pangan'],
          ['Penerima 3 Program', '3 Program', '16.500', 'Keluarga Sangat Rentan (KJP + Pangan + KLJ)'],
          ['Penerima 4 Program', '4 Program', '75', 'Keluarga Multi-Bantuan Ekstrem']
        ]
      },
      {
        worksheetName: 'Alokasi_Anggaran_Bansos',
        columns: ['Nama Program', 'Jumlah Penerima', 'Alokasi Anggaran (Rp)'],
        rows: [
          ['KJP (Kartu Jakarta Pintar)', '776.789', 'Rp3.243.905.917.224'],
          ['PDPEMDA (Pangan Bersubsidi)', '4.305.718', 'Rp1.921.914.199.800'],
          ['KJMU (Mahasiswa Unggul)', '19.002', 'Rp305.091.000.000'],
          ['BPMS (Bantuan Masuk Sekolah)', '29.572', 'Rp88.226.055.140'],
          ['KLJ (Lansia Jakarta)', '157.127', 'Rp0'],
          ['KPDJ (Disabilitas Jakarta)', '21.400', 'Rp0']
        ]
      }
    ],
    language: state.language,
    activeTopic: state.activeTopic
  };
}

/**
 * 8. Language Detection
 */
function detectDashboardLanguage() {
  let lang = 'id';
  const url = window.location.href.toLowerCase();
  const enRegex = /(^|[^a-zA-Z])en($|[^a-zA-Z])/i;
  
  if (enRegex.test(url)) {
    lang = 'en';
  } else if (state.isTableauEnvironment && state.dashboard && state.dashboard.name) {
    const dbName = state.dashboard.name.toLowerCase();
    if (dbName.includes('english')) lang = 'en';
  }
  
  state.language = lang;
}
