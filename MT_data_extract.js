/*
  MonkeyType IndexedDB v1 — clean drop-in (no signature, no settings)
  DB: monkeytype_stats (v1)

  - Stores: tests, words (autoIncrement)
  - One record per test + filtered words (skip "not started")
  - Single-save-per-result via session/inflight guards (uses in-memory signature only; not stored in DB)
  - Robust open/wait for word history
  - Auto hook into extractWordHistory(); fallback watcher + Alt+S
*/
(function(){
  const DB_NAME = 'monkeytype_stats';
  const DB_VERSION = 1;

  // -------- IndexedDB helpers --------
  function idbOpen() {
    return new Promise((resolve, reject) => {
      const req = indexedDB.open(DB_NAME, DB_VERSION);
      req.onupgradeneeded = (e) => {
        const db = req.result;
        const oldV = e.oldVersion || 0;
        if (oldV < 1) {
          const tests = db.createObjectStore('tests', { keyPath: 'id' });
          tests.createIndex('by_utcTs', 'utcTs', { unique: false });
          tests.createIndex('by_language', 'language', { unique: false });
          tests.createIndex('by_timeLimitSec', 'timeLimitSec', { unique: false });
          tests.createIndex('by_tags', 'tags', { unique: false, multiEntry: true });

          // auto-increment words; no manual ids needed
          const words = db.createObjectStore('words', { keyPath: 'id', autoIncrement: true });
          words.createIndex('by_testId', 'testId', { unique: false });
        }
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
  }
  function txn(db, stores, mode){ return db.transaction(stores, mode||'readonly'); }

  // -------- DOM utilities --------
  const sleep = (ms) => new Promise(r => setTimeout(r, ms));
  function isVisible(el){ return !!el && !el.classList.contains('hidden') && el.style.display !== 'none'; }
  function getHistoryEl(){ return document.getElementById('resultWordsHistory'); }
  function getToggleBtn(){ return document.getElementById('showWordHistoryButton'); }
  async function robustOpenHistory(maxTries=8, delayMs=140){
    const btn = getToggleBtn(); if (!btn) return false;
    for (let i=0;i<maxTries;i++){
      const h = getHistoryEl(); if (h && isVisible(h)) return true;
      try {
        btn.dispatchEvent(new PointerEvent('pointerdown',{bubbles:true}));
        btn.dispatchEvent(new PointerEvent('pointerup',{bubbles:true}));
        btn.dispatchEvent(new MouseEvent('mousedown',{bubbles:true}));
        btn.dispatchEvent(new MouseEvent('mouseup',{bubbles:true}));
        btn.dispatchEvent(new MouseEvent('click',{bubbles:true}));
        btn.click?.();
      } catch {}
      await sleep(delayMs);
    }
    const h2 = getHistoryEl(); return !!h2 && isVisible(h2);
  }
  async function waitForWords(timeoutMs=6500){
    const start = performance.now();
    while (performance.now() - start < timeoutMs){
      const has = !!getHistoryEl()?.querySelector('.words .word');
      if (has) return true;
      await sleep(70);
    }
    return false;
  }

  // -------- metric helpers --------
  function textOf(el){ return (el && (el.textContent||'').trim()) || null; }
  function queryText(sel){ return textOf(document.querySelector(sel)); }
  function parseIntOrNull(s){ if (s==null) return null; const n = parseInt(String(s).replace(/[^0-9]/g,''),10); return Number.isFinite(n)?n:null; }
  function firstFloatOrNull(s){
    if (!s) return null;
    const m = String(s).match(/-?\d+(?:\.\d+)?/);
    return m ? parseFloat(m[0]) : null;
  }
  function getText(sel){ return (document.querySelector(sel)?.textContent || '').trim(); }
  function parseFloatOrNull(s){
    if (s == null) return null;
    const n = parseFloat(String(s).replace(/[^0-9.]/g,''));
    return Number.isFinite(n) ? n : null;
  }
  function readGroupNumber(cls) {
    const el = document.querySelector(`.group.${cls} .bottom`);
    if (!el) return null;
    const aria = el.getAttribute("aria-label") || "";
    const m = aria.match(/([0-9]+(?:\.[0-9]+)?)/);
    if (m) return parseFloat(m[1]);
    const txt = (el.textContent || "").trim();
    const n = parseFloat(txt);
    return Number.isFinite(n) ? n : null;
  }

  // --- robust time parsing ---
  function parseTimeToSeconds(str) {
    if (!str) return null;
    const s = String(str).trim();
    const mSec = s.match(/(\d+(?:\.\d+)?)\s*s\b/i);
    if (mSec) return Math.round(parseFloat(mSec[1]));
    const mClock = s.match(/\b(\d{1,2}):(\d{2})\b/);
    if (mClock) return (parseInt(mClock[1],10) * 60) + parseInt(mClock[2],10);
    const mInt = s.match(/\b\d+\b/);
    if (mInt) return parseInt(mInt[0], 10);
    return null;
  }
  function readTimeLimitSeconds() {
    const bottom = document.querySelector('.group.time .bottom');
    if (bottom) {
      const aria = bottom.getAttribute('aria-label') || '';
      const a = parseTimeToSeconds(aria);
      if (Number.isFinite(a)) return a;
      const txt = (bottom.querySelector('.text')?.textContent || bottom.textContent || '').trim();
      const b = parseTimeToSeconds(txt);
      if (Number.isFinite(b)) return b;
    }
    const tt = document.querySelector('.group.testType .bottom');
    if (tt) {
      const line = (tt.textContent || '')
        .split('\n').map(t => t.trim())
        .find(t => /^time\b/i.test(t));
      if (line) {
        const after = line.replace(/^time\s*/i, '');
        const c = parseTimeToSeconds(after);
        if (Number.isFinite(c)) return c;
      }
    }
    return null;
  }

  // -------- metrics collector --------
  function collectMetricsFromPage(){
    const get = sel => document.querySelector(sel);

    const wpm = readGroupNumber('wpm') ||
                parseFloatOrNull(getText('#result .wpm .number')) ||
                parseFloatOrNull(getText('[data-cy="result-wpm"] .number'));

    let accuracy = null;
    const accBottom = get('.group.acc .bottom');
    if (accBottom){
      accuracy = firstFloatOrNull(accBottom.getAttribute('aria-label')) ??
                 firstFloatOrNull(accBottom.textContent);
    }

    let consistency = null;
    const consBottom = get('.group.flat.consistency .bottom');
    if (consBottom){
      consistency = firstFloatOrNull(consBottom.getAttribute('aria-label')) ??
                    firstFloatOrNull(consBottom.textContent);
    }

    let rawWpm = null;
    const rawBottom = get('.group.raw .bottom');
    if (rawBottom){
      rawWpm = firstFloatOrNull(rawBottom.getAttribute('aria-label')) ??
               firstFloatOrNull(rawBottom.textContent);
    }

    let language = null;
    const languageBlock = get('.group.testType .bottom');
    if (languageBlock) {
      const lines = languageBlock.textContent
        .split('\n').map(t=>t.trim()).filter(Boolean);
      language = lines.find(t => /[A-Za-z]/.test(t) && !/^[0-9]+$/.test(t)) || null;
    }

    const timeLimitSec = readTimeLimitSeconds();

    let charSummary = null;
    const keyBlock = get('.group.key .bottom');
    if (keyBlock){
      const parts = keyBlock.textContent.trim().split('/');
      if (parts.length === 4){
        charSummary = {
          correct: +parts[0] || 0,
          incorrect: +parts[1] || 0,
          extra: +parts[2] || 0,
          missed: +parts[3] || 0,
        };
      }
    }

    const tags = Array.from(document.querySelectorAll('#result .tags .tag, .group.testType .tags .bottom div'))
      .map(el => el.textContent.trim())
      .filter(Boolean)
      .filter(t => t.toLowerCase() !== 'no tags');

    return {
      wpm: Number.isFinite(wpm) ? wpm : null,
      accuracy: Number.isFinite(accuracy) ? accuracy : null,
      consistency: Number.isFinite(consistency) ? consistency : null,
      rawWpm: Number.isFinite(rawWpm) ? rawWpm : null,
      language: language || null,
      timeLimitSec: Number.isFinite(timeLimitSec) ? timeLimitSec : null,
      charSummary,
      tags,
    };
  }

  // -------- in-memory/session dedupe signature (NOT stored in DB) --------
  function buildSignature(){
    try { if (typeof window.buildSignature === 'function') return window.buildSignature(); } catch {}
    const nodes = Array.from(document.querySelectorAll('#resultWordsHistory .words .word'));
    return nodes.slice(0,120).map(w => ((w.getAttribute('input')||'') + '|' + (w.getAttribute('burst')||''))).join('||') || '';
  }
  function getLastSig(){ try { return sessionStorage.getItem('mt_db:lastSignature') || ''; } catch { return ''; } }
  function setLastSig(sig){ try { if (sig) sessionStorage.setItem('mt_db:lastSignature', sig); } catch {} }
  function getPendingSig(){ try { return sessionStorage.getItem('mt_db:pendingSignature') || ''; } catch { return ''; } }
  function setPendingSig(sig){ try { if (sig) sessionStorage.setItem('mt_db:pendingSignature', sig); } catch {} }
  function clearPendingSig(){ try { sessionStorage.removeItem('mt_db:pendingSignature'); } catch {} }

  // -------- Public API --------
  const MT_DB = {
    open: async () => idbOpen(),

    // ---- Single save (no DB-based dedupe; session-only) ----
    saveFromCurrentPage: async (wordsData) => {
      if (!Array.isArray(wordsData) || wordsData.length === 0) {
        console.debug('[MT_DB] saveFromCurrentPage: empty words data; skipping');
        return;
      }

      const filteredWords = wordsData.filter(w => w && w.status && w.status !== 'not started');
      if (filteredWords.length === 0) {
        console.debug('[MT_DB] saveFromCurrentPage: only not-started words; skipping');
        return;
      }

      const metrics = collectMetricsFromPage();
      const utcTs = Date.now();
      const testId = (crypto && crypto.randomUUID) ? crypto.randomUUID() : ('t_' + utcTs + '_' + Math.random().toString(36).slice(2,8));

      const testRecord = {
        id: testId,
        utcTs,
        language: metrics.language,
        timeLimitSec: metrics.timeLimitSec,
        wpm: metrics.wpm,
        accuracy: metrics.accuracy,
        consistency: metrics.consistency,
        rawWpm: metrics.rawWpm,
        charSummary: metrics.charSummary || null,
        tags: metrics.tags || [],
        appVersion: 'v1',
      };

      const db = await idbOpen();
      const t = txn(db, ['tests','words'], 'readwrite');

      // Insert test
      await new Promise((resolve, reject) => {
        const r = t.objectStore('tests').add(testRecord);
        r.onsuccess = resolve; r.onerror = () => reject(r.error);
      });

      // Insert words (autoIncrement store compatible with non-auto as well)
      const wordsStore = t.objectStore('words');
      const needsId = !wordsStore.autoIncrement;
      const makeId = () =>
        (crypto && crypto.randomUUID) ? crypto.randomUUID()
                                      : ('w_' + Date.now() + '_' + Math.random().toString(36).slice(2,8));

      await Promise.all(filteredWords.map(v => new Promise((resolve, reject) => {
        const rec = {
          testId,
          burst: (typeof v.burst === 'number') ? v.burst : null,
          inputInitial: (v.input ?? null),
          inputFinal: (typeof v.final === 'string') ? v.final : null,
          status: v.status,
        };
        if (needsId) rec.id = makeId();

        const r = wordsStore.add(rec);
        r.onsuccess = resolve;
        r.onerror = (ev) => {
          const err = (ev && ev.target && ev.target.error) || r.error;
          if (err && err.name === 'DataError' && !rec.id) {
            rec.id = makeId();
            const r2 = wordsStore.add(rec);
            r2.onsuccess = resolve;
            r2.onerror = () => reject(r2.error);
          } else {
            reject(err || new Error('wordsStore.add failed'));
          }
        };
      })));

      await new Promise(res => t.oncomplete = res);
      console.log(`[MT_DB] saved test ${testRecord.id} (${filteredWords.length} words)`);

      // Notify any dashboards (optional)
      try {
        if ('BroadcastChannel' in window) {
          const bc = new BroadcastChannel('monkeytype_stats');
          bc.postMessage({ type: 'db:tests:inserted', testId: testRecord.id, utcTs });
          bc.postMessage({ type: 'db:words:inserted', testId: testRecord.id, count: filteredWords.length });
          bc.close();
        }
      } catch {}
    },

    // ---- Hook into extractor if present ----
    installAfterExtractHook: function(){
      if (typeof window.extractWordHistory !== 'function') {
        if (!window.__mt_db_warned) {
          console.debug('[MT_DB] installAfterExtractHook: extractWordHistory() not found yet. Waiting…');
          window.__mt_db_warned = true;
        }
        return false;
      }
      if (window.extractWordHistory.__mt_db_wrapped__) return true;
      const original = window.extractWordHistory;
      const wrapped = async function(){
        const words = await original.apply(this, arguments);
        try { await MT_DB.saveFromCurrentPage(words); } catch(e){ console.error('[MT_DB] auto-save failed:', e); }
        return words;
      };
      wrapped.__mt_db_wrapped__ = true;
      window.extractWordHistory = wrapped;
      console.debug('[MT_DB] after-extract auto-save hook installed');
      return true;
    },

    // ---- Auto bootstrap ----
    autoBootstrap: function(options){
      options = options || {};
      const pollMs = options.pollMs || 400;
      const maxAttempts = options.maxAttempts || 30;

      // Poll for extractor (quietly)
      let attempts = 0;
      (function tryInstall(){
        attempts++;
        if (MT_DB.installAfterExtractHook()) return;
        if (attempts < maxAttempts) setTimeout(tryInstall, pollMs);
      })();

      // In-flight save guards (once per result) — session-only
      let inflightSig = null;
      let inflightPromise = null;

      const maybeSave = async function(){
        const opened = await robustOpenHistory(); if (!opened) return;
        const ready  = await waitForWords(6500);   if (!ready)  return;

        const sig = buildSignature(); if (!sig) return;
        if (sig === getLastSig()) return;
        if (sig === getPendingSig()) return;
        if (inflightSig === sig && inflightPromise) return;

        setPendingSig(sig);
        inflightSig = sig;
        inflightPromise = (async () => {
          try {
            if (typeof window.extractWordHistory === 'function') {
              await window.extractWordHistory();   // hook calls saveFromCurrentPage()
            } else {
              // Minimal scrape (fallback)
              const nodes = Array.from(document.querySelectorAll('#resultWordsHistory .words .word'));
              if (!nodes.length) return;
              const words = nodes.map(function(w){
                const letters = Array.from(w.querySelectorAll('letter')).map(l => ({ ch: l.textContent, status: l.className.trim() }));
                const input = w.getAttribute('input') ?? null;
                const final = letters.map(l=>l.ch).join('');
                let status = 'not started';
                if (input){
                  const wordHasError = /\berror\b/.test(w.className||'');
                  const hasIncorrect = wordHasError || letters.some(l=>l.status.includes('incorrect'));
                  const hasCorrected = letters.some(l=>/(^| )corrected( |$)/.test(l.status));
                  const allTaggedCorrect = letters.length>0 && letters.every(l=>l.status.includes('correct'));
                  const exactMatch = input === final;
                  const isProperPrefix = final.startsWith(input) && input.length < final.length;
                  if (exactMatch && allTaggedCorrect) status='correct';
                  else if (hasIncorrect) status = isProperPrefix ? 'incomplete' : 'incorrect';
                  else if (isProperPrefix) status='incomplete';
                  else if (hasCorrected) status='corrected';
                  else if (exactMatch) status='correct';
                  else status='corrected';
                }
                return { burst: w.getAttribute('burst') ? Number(w.getAttribute('burst')) : null, input, final, status };
              });

              const filtered = words.filter(w => w.status && w.status !== 'not started');
              if (filtered.length) await MT_DB.saveFromCurrentPage(filtered);
            }
          } finally {
            setLastSig(sig);
            clearPendingSig();
            inflightSig = null;
            inflightPromise = null;
          }
        })();

        await inflightPromise;
      };

      // MutationObserver fallback
      const mo = new MutationObserver((muts)=>{
        for (let i=0;i<muts.length;i++){
          const m = muts[i];
          if (m.type==='childList'){
            if ([].some.call(m.addedNodes, n => n.id==='resultWordsHistory' || (n.querySelector && n.querySelector('#resultWordsHistory')))) { maybeSave(); break; }
            if ([].some.call(m.addedNodes, n => n.querySelector && n.querySelector('.words .word'))) { maybeSave(); break; }
          }
          if (m.type==='attributes' && (m.target.id==='resultWordsHistory' || (m.target.closest && m.target.closest('#resultWordsHistory')))) { maybeSave(); break; }
        }
      });
      try { mo.observe(document.body, {subtree:true, childList:true, attributes:true, attributeFilter:['class','style']}); } catch {}

      // Hotkey: Alt+S to force
      window.addEventListener('keydown', (e)=>{ if (e.altKey && (e.key==='s'||e.key==='S')) maybeSave(); }, true);

      console.log('[MT_DB] autoBootstrap active (hook + fallback watcher). Alt+S to force save.');
      return { stop(){ mo.disconnect(); } };
    },

    // -------- Queries for dashboards --------
    getTestsByDateRange: async (utcStart, utcEnd) => {
      const db = await idbOpen();
      return new Promise((resolve, reject) => {
        const out = [];
        const t = txn(db, ['tests'], 'readonly');
        const idx = t.objectStore('tests').index('by_utcTs');
        const range = (utcStart!=null && utcEnd!=null)
          ? IDBKeyRange.bound(utcStart, utcEnd)
          : (utcStart!=null ? IDBKeyRange.lowerBound(utcStart) : (utcEnd!=null ? IDBKeyRange.upperBound(utcEnd) : null));
        const req = range ? idx.openCursor(range) : idx.openCursor();
        req.onsuccess = () => { const cur = req.result; if (cur){ out.push(cur.value); cur.continue(); } else resolve(out); };
        req.onerror = () => reject(req.error);
      });
    },

    getWordsForTest: async (testId) => {
      const db = await idbOpen();
      return new Promise((resolve, reject) => {
        const out = [];
        const t = txn(db, ['words'], 'readonly');
        const idx = t.objectStore('words').index('by_testId');
        const req = idx.openCursor(IDBKeyRange.only(testId));
        req.onsuccess = () => { const cur = req.result; if (cur){ out.push(cur.value); cur.continue(); } else resolve(out); };
        req.onerror = () => reject(req.error);
      });
    },
  };

  // Expose + bootstrap
  window.MT_DB = MT_DB;
  try { MT_DB.autoBootstrap(); } catch {}

})();
