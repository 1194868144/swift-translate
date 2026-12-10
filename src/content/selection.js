(() => {
  'use strict';

  const MARK = 'data-swift-translate';
  const SETTINGS_KEY = 'swiftTranslateSettings';

  function cleanSelectionText(raw) {
    return String(raw || '').replace(/\s+/g, ' ').trim();
  }

  /**
   * Decide whether selected text should trigger dictionary-style word lookup
   * (with surrounding context) or full sentence/paragraph translation.
   */
  function classifySelection(raw) {
    const text = cleanSelectionText(raw);
    if (!text || text.length > 1500) return { valid: false, text: '', isWordLookup: false };
    const hasLetters = /\p{L}/u.test(text);
    if (!hasLetters) return { valid: false, text: '', isWordLookup: false };

    const words = text.split(/\s+/).filter(Boolean);
    const hasSentencePunct = /[.!?。！？\n]/.test(text);
    const isWordLookup = text.length <= 40 && words.length <= 3 && !hasSentencePunct;
    return { valid: true, text, isWordLookup };
  }

  /** Extract a compact surrounding sentence/window for contextual word lookup. */
  function extractContextWindow(selectedText, containerText, maxLen = 240) {
    const sel = cleanSelectionText(selectedText);
    const full = cleanSelectionText(containerText);
    if (!full || full.length <= sel.length + 4) return '';
    if (full.length <= maxLen) return full;

    const idx = full.indexOf(sel);
    if (idx === -1) return full.slice(0, maxLen);
    const half = Math.floor((maxLen - sel.length) / 2);
    const start = Math.max(0, idx - half);
    const end = Math.min(full.length, start + maxLen);
    const prefix = start > 0 ? '…' : '';
    const suffix = end < full.length ? '…' : '';
    return `${prefix}${full.slice(start, end)}${suffix}`;
  }

  const helperApi = { cleanSelectionText, classifySelection, extractContextWindow };
  globalThis.__SwiftSelection = helperApi;
  if (typeof module !== 'undefined' && module.exports) {
    module.exports = helperApi;
    return;
  }

  // Browser runtime UI below
  if (typeof document === 'undefined' || !globalThis.chrome?.runtime) return;

  let selectionCfg = { enabled: true, triggerMode: 'icon' };
  let targetLanguage = 'zh-CN';
  let triggerBtn = null;
  let cardEl = null;
  let lookupPort = null;
  let activeLookupId = null;
  let lastSelection = null; // { text, isWordLookup, contextText, rect }

  async function refreshSettings() {
    try {
      const stored = await chrome.storage.local.get(SETTINGS_KEY);
      const raw = stored?.[SETTINGS_KEY];
      if (raw?.selection) {
        selectionCfg = {
          enabled: raw.selection.enabled !== false,
          triggerMode: ['icon', 'auto', 'shortcut'].includes(raw.selection.triggerMode)
            ? raw.selection.triggerMode
            : 'icon'
        };
      }
      if (raw?.targetLanguage) targetLanguage = raw.targetLanguage;
    } catch {
      /* ignore invalidated context */
    }
  }

  function ensureLookupPort() {
    if (lookupPort) return lookupPort;
    lookupPort = chrome.runtime.connect({ name: 'swift-translate-stream' });
    lookupPort.onMessage.addListener(msg => {
      if (!msg || msg.requestId !== activeLookupId || !cardEl) return;
      const body = cardEl.querySelector('.st-lookup-body');
      if (!body) return;

      if (msg.type === 'delta') {
        body.classList.remove('st-lookup-loading', 'st-error');
        body.textContent = msg.text;
      } else if (msg.type === 'done') {
        body.classList.remove('st-lookup-loading', 'st-error');
        body.textContent = msg.text;
      } else if (msg.type === 'error-item') {
        body.classList.remove('st-lookup-loading');
        body.classList.add('st-error');
        body.textContent = `取义失败：${msg.error || '未知错误'}`;
      }
    });
    lookupPort.onDisconnect.addListener(() => {
      lookupPort = null;
    });
    return lookupPort;
  }

  function cancelActiveLookup() {
    if (activeLookupId && lookupPort) {
      try {
        lookupPort.postMessage({ type: 'cancel-batch', requestId: activeLookupId });
      } catch {
        /* ignore */
      }
    }
    activeLookupId = null;
  }

  function hideTrigger() {
    if (triggerBtn) triggerBtn.style.display = 'none';
  }

  function closeCard() {
    cancelActiveLookup();
    if (cardEl) {
      cardEl.remove();
      cardEl = null;
    }
  }

  function clampPosition(left, top, width, height) {
    const pad = 10;
    const maxLeft = Math.max(pad, window.innerWidth - width - pad);
    const maxTop = Math.max(pad, window.innerHeight - height - pad);
    return {
      left: Math.min(maxLeft, Math.max(pad, left)),
      top: Math.min(maxTop, Math.max(pad, top))
    };
  }

  function showTriggerAt(rect) {
    if (!document.body) return;
    if (!triggerBtn) {
      triggerBtn = document.createElement('button');
      triggerBtn.type = 'button';
      triggerBtn.className = 'st-sel-trigger';
      triggerBtn.setAttribute(MARK, 'selection-trigger');
      triggerBtn.textContent = '译';
      triggerBtn.title = '划词取义 / 翻译 (Alt+Shift+T)';
      triggerBtn.addEventListener('mousedown', e => {
        e.preventDefault();
        e.stopPropagation();
      });
      triggerBtn.addEventListener('click', e => {
        e.preventDefault();
        e.stopPropagation();
        hideTrigger();
        if (lastSelection) openLookupCard(lastSelection);
      });
      document.body.appendChild(triggerBtn);
    }
    const pos = clampPosition(rect.right + 6, rect.bottom + 6, 30, 30);
    triggerBtn.style.left = `${pos.left}px`;
    triggerBtn.style.top = `${pos.top}px`;
    triggerBtn.style.display = 'inline-flex';
  }

  function openLookupCard(selInfo) {
    closeCard();
    if (!document.body || !selInfo?.text) return;

    const card = document.createElement('div');
    card.className = 'st-lookup-card';
    card.setAttribute(MARK, 'lookup-card');

    const header = document.createElement('div');
    header.className = 'st-lookup-header';

    const titleWrap = document.createElement('div');
    titleWrap.className = 'st-lookup-title-wrap';
    const badge = document.createElement('span');
    badge.className = 'st-lookup-badge';
    badge.textContent = selInfo.isWordLookup ? '语境取义' : '划词翻译';
    const wordPreview = document.createElement('span');
    wordPreview.className = 'st-lookup-source';
    wordPreview.textContent = selInfo.text.length > 48 ? `${selInfo.text.slice(0, 48)}…` : selInfo.text;
    titleWrap.append(badge, wordPreview);

    const actions = document.createElement('div');
    actions.className = 'st-lookup-actions';
    const copyBtn = document.createElement('button');
    copyBtn.type = 'button';
    copyBtn.className = 'st-lookup-icon-btn';
    copyBtn.textContent = '复制';
    copyBtn.addEventListener('click', () => {
      const content = body.textContent || '';
      if (!content) return;
      navigator.clipboard?.writeText(content).then(() => {
        copyBtn.textContent = '已复制';
        setTimeout(() => { copyBtn.textContent = '复制'; }, 1200);
      }).catch(() => {});
    });

    const closeBtn = document.createElement('button');
    closeBtn.type = 'button';
    closeBtn.className = 'st-lookup-icon-btn';
    closeBtn.textContent = '✕';
    closeBtn.addEventListener('click', () => closeCard());

    actions.append(copyBtn, closeBtn);
    header.append(titleWrap, actions);

    const body = document.createElement('div');
    body.className = 'st-lookup-body st-lookup-loading';
    body.textContent = selInfo.isWordLookup ? '正在检索语境词义…' : '正在流式翻译…';

    card.append(header, body);
    document.body.appendChild(card);
    cardEl = card;

    const rect = selInfo.rect || { left: window.innerWidth / 2 - 170, bottom: window.innerHeight / 3 };
    const pos = clampPosition(rect.left, rect.bottom + 10, 360, 220);
    card.style.left = `${pos.left}px`;
    card.style.top = `${pos.top}px`;

    const requestId = `lookup_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
    activeLookupId = requestId;
    const p = ensureLookupPort();
    p.postMessage({
      type: 'lookup-selection',
      requestId,
      text: selInfo.text,
      contextText: selInfo.contextText,
      isWordLookup: selInfo.isWordLookup,
      target: targetLanguage
    });
  }

  function readCurrentSelection() {
    const sel = window.getSelection();
    if (!sel || sel.rangeCount === 0 || sel.isCollapsed) return null;
    const anchorNode = sel.anchorNode;
    const el = anchorNode?.nodeType === 1 ? anchorNode : anchorNode?.parentElement;
    if (el?.closest?.(`[${MARK}]`)) return null;

    const info = classifySelection(sel.toString());
    if (!info.valid) return null;

    const range = sel.getRangeAt(0);
    const rect = range.getBoundingClientRect();
    if (!rect || (!rect.width && !rect.height)) return null;

    let contextText = '';
    if (info.isWordLookup) {
      const container = el?.closest?.('p,li,blockquote,td,th,dd,dt,h1,h2,h3,h4,h5,h6,div');
      contextText = extractContextWindow(info.text, container?.innerText || container?.textContent || '');
    }

    return { ...info, contextText, rect };
  }

  function handleSelectionEvent() {
    if (!selectionCfg.enabled) return;
    const info = readCurrentSelection();
    if (!info) {
      lastSelection = null;
      hideTrigger();
      return;
    }
    lastSelection = info;
    if (selectionCfg.triggerMode === 'auto') {
      hideTrigger();
      openLookupCard(info);
    } else if (selectionCfg.triggerMode === 'icon') {
      showTriggerAt(info.rect);
    }
  }

  document.addEventListener('mouseup', e => {
    const target = e.target;
    if (target?.closest?.(`[${MARK}]`)) return;
    setTimeout(handleSelectionEvent, 15);
  });

  document.addEventListener('mousedown', e => {
    const target = e.target;
    if (target?.closest?.(`[${MARK}="lookup-card"]`) || target?.closest?.(`[${MARK}="selection-trigger"]`)) {
      return;
    }
    hideTrigger();
    if (cardEl) closeCard();
  });

  document.addEventListener('keydown', e => {
    if (e.key === 'Escape') {
      hideTrigger();
      closeCard();
      return;
    }
    if (e.altKey && e.shiftKey && !e.ctrlKey && !e.metaKey && e.key.toLowerCase() === 't') {
      const info = readCurrentSelection();
      if (info) {
        e.preventDefault();
        hideTrigger();
        openLookupCard(info);
      }
    }
  });

  chrome.runtime.onMessage.addListener(msg => {
    if (msg?.type === 'lookup-selection') {
      const info = readCurrentSelection();
      if (info) {
        hideTrigger();
        openLookupCard(info);
      }
    }
  });

  chrome.storage?.onChanged?.addListener((changes, area) => {
    if (area === 'local' && changes[SETTINGS_KEY]) refreshSettings();
  });

  refreshSettings();
})();
