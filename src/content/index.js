(() => {
  'use strict';

  const Dom = globalThis.__SwiftDom;
  if (!Dom) return;

  const SETTINGS_KEY = 'swiftTranslateSettings';
  const LAZY_MARGIN_PX = 240;
  const LAZY_ROOT_MARGIN = `${LAZY_MARGIN_PX}px 0px`;

  const DEFAULTS = {
    activeEngine: 'openai',
    sourceLanguage: 'auto',
    targetLanguage: 'zh-CN',
    displayMode: 'bilingual',
    autoTranslate: false,
    performance: {
      concurrency: 4,
      batchSize: 4,
      maxBatchChars: 2400,
      adaptiveSplit: true,
      streamRender: true
    },
    style: {
      preset: 'underline',
      fontSize: 100,
      lineHeight: 1.7,
      opacity: 92,
      accent: '#007AFF'
    },
    shortcuts: { toggle: 'Alt+T' },
    siteRules: { blacklist: [], alwaysTranslate: [] },
    ui: { showFloatingButton: true, dockTop: 0.68 }
  };

  let settings = structuredClone(DEFAULTS);
  let active = false;
  let port = null;
  let io = null;
  let mo = null;
  let flushTimer = null;
  let batchTimer = null;
  let lastIoAt = 0;
  let seqId = 1;
  let activeRequests = 0;

  const pendingElements = new Set();
  let translatedSet = new WeakSet();
  const stagedQueue = []; // { id, el, node, text, tagMap }
  const itemsById = new Map(); // id -> { el, node, tagMap, rafPending, latestPreview }
  const originalHtml = new Map(); // el -> html (for translation-only mode)

  // ------------------------------------------------------------------ utilities

  function applyStyleVars() {
    const root = document.documentElement;
    if (!root) return;
    const s = settings.style || DEFAULTS.style;
    root.style.setProperty('--st-fs', `${(s.fontSize || 100) / 100}em`);
    root.style.setProperty('--st-lh', String(s.lineHeight || 1.7));
    root.style.setProperty('--st-op', String((s.opacity ?? 92) / 100));
    root.style.setProperty('--st-accent', s.accent || '#007AFF');
  }

  async function loadSettings() {
    try {
      const stored = await chrome.storage.local.get(SETTINGS_KEY);
      const raw = stored?.[SETTINGS_KEY];
      if (raw && typeof raw === 'object') {
        settings = {
          ...DEFAULTS,
          ...raw,
          performance: { ...DEFAULTS.performance, ...(raw.performance || {}) },
          style: { ...DEFAULTS.style, ...(raw.style || {}) },
          shortcuts: { ...DEFAULTS.shortcuts, ...(raw.shortcuts || {}) },
          siteRules: { ...DEFAULTS.siteRules, ...(raw.siteRules || {}) },
          ui: { ...DEFAULTS.ui, ...(raw.ui || {}) }
        };
      }
      applyStyleVars();
    } catch {
      /* ignore invalidated context */
    }
  }

  function hostMatches(list) {
    const host = (location.hostname || '').toLowerCase();
    return (list || []).some(rule => host === rule || host.endsWith(`.${rule}`));
  }

  // ------------------------------------------------------------------ Port messaging

  function ensurePort() {
    if (port) return port;
    port = chrome.runtime.connect({ name: 'swift-translate-stream' });
    port.onMessage.addListener(handlePortMessage);
    port.onDisconnect.addListener(() => {
      port = null;
      activeRequests = 0;
    });
    return port;
  }

  function closePort() {
    if (!port) return;
    try {
      port.postMessage({ type: 'cancel-all' });
      port.disconnect();
    } catch {
      /* ignore */
    }
    port = null;
    activeRequests = 0;
  }

  function handlePortMessage(msg) {
    if (!active || !msg) return;
    if (msg.type === 'delta') {
      const item = itemsById.get(msg.id);
      if (!item || !item.node.isConnected) return;
      item.latestPreview = msg.text;
      if (!item.rafPending) {
        item.rafPending = true;
        requestAnimationFrame(() => {
          item.rafPending = false;
          if (!active || !item.node.isConnected) return;
          item.node.classList.remove('st-pending');
          item.node.classList.add('st-streaming');
          item.node.textContent = Dom.renderStreamingPreview(item.latestPreview, item.tagMap);
        });
      }
      return;
    }

    if (msg.type === 'done') {
      const item = itemsById.get(msg.id);
      itemsById.delete(msg.id);
      if (!item || !item.node.isConnected) return;
      item.node.classList.remove('st-pending', 'st-streaming', 'st-error');
      const frag = Dom.restoreTranslation(msg.text, item.tagMap, document);
      item.node.replaceChildren(frag);
      return;
    }

    if (msg.type === 'error-item') {
      const item = itemsById.get(msg.id);
      itemsById.delete(msg.id);
      if (!item || !item.node.isConnected) return;
      item.node.classList.remove('st-pending', 'st-streaming');
      item.node.classList.add('st-error');
      const errMsg = msg.error || '未知错误';
      const hint = /429|tpm|限流/i.test(errMsg) ? '（建议在设置中降低并发或加大发车间隔）' : '';
      item.node.textContent = `翻译失败：${errMsg}${hint}`;
      return;
    }

    if (msg.type === 'batch-complete') {
      activeRequests = Math.max(0, activeRequests - 1);
      schedulePump();
    }
  }

  // ------------------------------------------------------------------ DOM mounting & micro-batching

  function mountPlaceholder(el) {
    const node = document.createElement('div');
    const preset = settings.style?.preset || 'underline';
    node.className = `st-translation st-preset-${preset} st-pending`;
    node.setAttribute(Dom.MARK, '1');
    node.textContent = '翻译中…';

    if (settings.displayMode === 'translation') {
      originalHtml.set(el, el.innerHTML);
      el.replaceChildren(node);
      el.classList.add('st-swapped');
    } else if (['LI', 'TD', 'TH', 'DD', 'DT', 'BLOCKQUOTE'].includes(el.tagName)) {
      el.append(node);
    } else {
      el.insertAdjacentElement('afterend', node);
    }

    if (settings.displayMode === 'hover') {
      node.classList.add('st-hover-hidden');
      const show = () => node.classList.add('st-hover-visible');
      const hide = () => node.classList.remove('st-hover-visible');
      el.addEventListener('mouseenter', show);
      el.addEventListener('mouseleave', hide);
      node.addEventListener('mouseenter', show);
      node.addEventListener('mouseleave', hide);
    }
    return node;
  }

  function enqueueElement(el) {
    if (!active || translatedSet.has(el)) return;
    const { text, tagMap } = Dom.serializeElement(el);
    if (!Dom.isTranslatableText(text)) return;

    const node = mountPlaceholder(el);
    const id = `b_${seqId++}`;
    translatedSet.add(el);
    const entry = { id, el, node, text, tagMap, rafPending: false, latestPreview: '' };
    itemsById.set(id, entry);
    stagedQueue.push(entry);
    schedulePump();
  }

  /**
   * Micro-window batching: waits one microtask/frame tick (16ms) so all visible blocks
   * collected in the same IO/scroll sweep are sorted and batched together instead of
   * burning concurrency slots on 1-paragraph micro-requests.
   */
  function schedulePump() {
    if (!active || batchTimer) return;
    batchTimer = setTimeout(() => {
      batchTimer = null;
      pumpQueue();
    }, 16);
  }

  function prioritizeQueue() {
    if (stagedQueue.length < 2) return;
    const rects = new Map();
    for (const item of stagedQueue) {
      let top = 1e9;
      try {
        const r = item.el.getBoundingClientRect();
        top = r.bottom < 0 ? 1e8 + Math.abs(r.top) : Math.max(0, r.top);
      } catch {
        /* detached */
      }
      rects.set(item, top);
    }
    stagedQueue.sort((a, b) => rects.get(a) - rects.get(b));
  }

  function pumpQueue() {
    if (!active || !stagedQueue.length) return;
    prioritizeQueue();

    const maxConcurrency = Math.max(1, settings.performance?.concurrency || 4);
    const configuredBatch = Math.max(1, settings.performance?.batchSize || 4);
    const maxChars = Math.max(400, settings.performance?.maxBatchChars || 2400);
    const adaptive = settings.performance?.adaptiveSplit !== false;

    const p = ensurePort();

    while (activeRequests < maxConcurrency && stagedQueue.length > 0) {
      const availableSlots = Math.max(1, maxConcurrency - activeRequests);
      // Keep at least 2 blocks per batch when >= 2 are queued so we don't repeat system prompt TPM N times.
      const minChunk = stagedQueue.length >= 2 ? Math.min(2, configuredBatch) : 1;
      const effectiveBatchSize = adaptive && stagedQueue.length <= availableSlots * configuredBatch
        ? Math.min(configuredBatch, Math.max(minChunk, Math.ceil(stagedQueue.length / availableSlots)))
        : configuredBatch;

      const batch = [];
      let charSum = 0;
      while (stagedQueue.length > 0) {
        const next = stagedQueue[0];
        const nextLen = next.text.length;
        if (batch.length > 0 && (batch.length >= effectiveBatchSize || charSum + nextLen > maxChars)) {
          break;
        }
        stagedQueue.shift();
        batch.push(next);
        charSum += nextLen;
      }

      if (!batch.length) break;
      activeRequests += 1;
      const requestId = `req_${seqId++}`;
      // Higher priority for viewport items near top.
      let priority = 100;
      try {
        const top = batch[0].el.getBoundingClientRect().top;
        priority = Math.max(0, Math.round(5000 - Math.max(0, top)));
      } catch {
        /* ignore */
      }

      p.postMessage({
        type: 'translate-batch',
        requestId,
        ids: batch.map(b => b.id),
        texts: batch.map(b => b.text),
        source: settings.sourceLanguage || 'auto',
        target: settings.targetLanguage || 'zh-CN',
        priority
      });
    }
  }

  // ------------------------------------------------------------------ viewport & DOM observation

  function ensureIo() {
    if (io || typeof IntersectionObserver === 'undefined') return io;
    io = new IntersectionObserver(
      entries => {
        if (!active) return;
        lastIoAt = Date.now();
        for (const entry of entries) {
          if (!entry.isIntersecting) continue;
          const el = entry.target;
          io.unobserve(el);
          if (pendingElements.delete(el)) enqueueElement(el);
        }
      },
      { rootMargin: LAZY_ROOT_MARGIN, threshold: 0 }
    );
    return io;
  }

  function flushVisibleFallback() {
    if (!active || !pendingElements.size) return;
    const vh = window.innerHeight || 900;
    for (const el of [...pendingElements]) {
      if (!el.isConnected) {
        pendingElements.delete(el);
        continue;
      }
      const rect = el.getBoundingClientRect();
      if (!rect.width && !rect.height) continue;
      if (rect.bottom >= -LAZY_MARGIN_PX && rect.top <= vh + LAZY_MARGIN_PX) {
        pendingElements.delete(el);
        io?.unobserve(el);
        enqueueElement(el);
      }
    }
  }

  function scheduleFlush() {
    if (Date.now() - lastIoAt < 400 || flushTimer) return;
    flushTimer = setTimeout(() => {
      flushTimer = null;
      flushVisibleFallback();
    }, 32);
  }

  function scanRoot(root = document) {
    if (!active) return;
    const blocks = root === document
      ? Dom.contentRoots(location.hostname).flatMap(r => Dom.collectTranslatableBlocks(r))
      : Dom.collectTranslatableBlocks(root);

    const observer = ensureIo();
    for (const el of blocks) {
      if (translatedSet.has(el) || pendingElements.has(el)) continue;
      pendingElements.add(el);
      observer?.observe(el);
    }
    scheduleFlush();
  }

  function startMutationObserver() {
    if (mo || typeof MutationObserver === 'undefined') return;
    mo = new MutationObserver(records => {
      if (!active) return;
      for (const rec of records) {
        for (const added of rec.addedNodes) {
          if (added.nodeType !== 1) continue;
          if (added.hasAttribute?.(Dom.MARK) || added.closest?.(`[${Dom.MARK}]`)) continue;
          scanRoot(added);
        }
      }
    });
    if (document.body) {
      mo.observe(document.body, { childList: true, subtree: true });
    }
  }

  // ------------------------------------------------------------------ lifecycle & floating dock

  function enableTranslation() {
    if (active) return;
    active = true;
    applyStyleVars();
    ensurePort();
    scanRoot(document);
    startMutationObserver();
    updateDockState();
  }

  function disableTranslation() {
    active = false;
    stagedQueue.length = 0;
    pendingElements.clear();
    itemsById.clear();
    clearTimeout(batchTimer);
    batchTimer = null;
    clearTimeout(flushTimer);
    flushTimer = null;
    io?.disconnect();
    io = null;
    mo?.disconnect();
    mo = null;
    closePort();

    for (const [el, html] of originalHtml.entries()) {
      if (el.isConnected) {
        el.innerHTML = html;
        el.classList.remove('st-swapped');
      }
    }
    originalHtml.clear();

    document.querySelectorAll(`[${Dom.MARK}]`).forEach(n => n.remove());
    translatedSet = new WeakSet();
    updateDockState();
  }

  function toggleTranslation() {
    if (active) disableTranslation();
    else enableTranslation();
    return active;
  }

  let dockEl = null;
  function mountDock() {
    if (dockEl || !settings.ui?.showFloatingButton || !document.body) return;
    dockEl = document.createElement('button');
    dockEl.type = 'button';
    dockEl.className = 'st-dock-btn';
    dockEl.setAttribute(Dom.MARK, 'dock');
    dockEl.title = 'SwiftTranslate 沉浸式翻译 (Alt+T)';
    dockEl.style.top = `${Math.round((settings.ui?.dockTop ?? 0.68) * 100)}%`;
    dockEl.addEventListener('click', () => toggleTranslation());
    document.body.appendChild(dockEl);
    updateDockState();
  }

  function updateDockState() {
    if (!dockEl) return;
    dockEl.classList.toggle('st-dock-active', active);
    dockEl.textContent = active ? '译 ✓' : '译';
  }

  // ------------------------------------------------------------------ init & events

  window.addEventListener('scroll', scheduleFlush, { passive: true, capture: true });
  window.addEventListener('resize', scheduleFlush, { passive: true });
  window.addEventListener('pagehide', () => closePort());

  document.addEventListener('keydown', e => {
    if (e.altKey && !e.ctrlKey && !e.metaKey && !e.shiftKey && e.key.toLowerCase() === 't') {
      const tag = document.activeElement?.tagName;
      if (tag === 'INPUT' || tag === 'TEXTAREA' || document.activeElement?.isContentEditable) return;
      e.preventDefault();
      toggleTranslation();
    }
  });

  chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
    if (msg?.type === 'toggle-translation') {
      const isNowActive = toggleTranslation();
      sendResponse({ active: isNowActive });
      return false;
    }
    if (msg?.type === 'get-page-state') {
      sendResponse({ active });
      return false;
    }
    return false;
  });

  chrome.storage?.onChanged?.addListener((changes, area) => {
    if (area === 'local' && changes[SETTINGS_KEY]) {
      loadSettings().then(() => {
        if (dockEl) dockEl.style.display = settings.ui?.showFloatingButton ? '' : 'none';
      });
    }
  });

  loadSettings().then(() => {
    mountDock();
    if (!hostMatches(settings.siteRules?.blacklist)) {
      if (settings.autoTranslate || hostMatches(settings.siteRules?.alwaysTranslate)) {
        enableTranslation();
      }
    }
  });
})();
