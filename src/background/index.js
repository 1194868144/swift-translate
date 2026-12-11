import { loadSettings, onSettingsChanged } from '../shared/storage.js';
import { makeCacheKey, readCache, writeCache, clearCache, cacheStats } from './cache.js';
import { AdaptiveScheduler } from './scheduler.js';
import { translateBatchStream, lookupSelectionStream, testEngineConnection, detectModels, syncRelayUaRule } from './engines.js';

let settingsCache = null;
let settingsLoadPromise = null;
const scheduler = new AdaptiveScheduler({ maxConcurrency: 4, minLaunchGapMs: 120 });

async function getSettings() {
  if (settingsCache) return settingsCache;
  if (!settingsLoadPromise) {
    settingsLoadPromise = loadSettings()
      .then(loaded => {
        settingsCache = loaded;
        scheduler.setMaxConcurrency(loaded.performance.concurrency);
        scheduler.setMinLaunchGap(loaded.performance.minLaunchGapMs);
        return loaded;
      })
      .finally(() => {
        settingsLoadPromise = null;
      });
  }
  return settingsLoadPromise;
}

onSettingsChanged(next => {
  settingsCache = next;
  scheduler.setMaxConcurrency(next.performance.concurrency);
  scheduler.setMinLaunchGap(next.performance.minLaunchGapMs);
  syncRelayUaRule(next).catch(() => {});
});

function buildPromptSalt(settings) {
  return `${settings.ai?.prompt || ''}\0${settings.ai?.temperature ?? 0.2}`;
}

async function handleStreamBatch(port, msg, portAbort, controllers) {
  const { requestId, ids = [], texts = [], source, target, priority = 0 } = msg;
  if (!requestId || !texts.length || ids.length !== texts.length) return;

  const settings = await getSettings();
  const engineId = settings.activeEngine;
  const engine = settings.engines[engineId];
  const to = target || settings.targetLanguage;
  const from = source || settings.sourceLanguage || 'auto';

  const ttlMs = (settings.cache?.ttlHours || 72) * 3600 * 1000;
  const salt = buildPromptSalt(settings);
  const keys = texts.map(text =>
    makeCacheKey({
      engineId,
      model: engine?.model || '',
      target: to,
      source: from,
      salt,
      text
    })
  );

  const hits = settings.cache?.enabled ? await readCache(keys, ttlMs) : new Map();
  const missIndices = [];
  const missTexts = [];

  for (let i = 0; i < texts.length; i += 1) {
    const cached = hits.get(keys[i]);
    if (cached !== undefined) {
      safePost(port, { type: 'done', requestId, id: ids[i], text: cached, cached: true });
    } else {
      missIndices.push(i);
      missTexts.push(texts[i]);
    }
  }

  if (!missTexts.length) {
    safePost(port, { type: 'batch-complete', requestId });
    return;
  }

  const batchAbort = new AbortController();
  controllers.set(requestId, batchAbort);
  const onPortAbort = () => batchAbort.abort();
  if (portAbort.signal.aborted) {
    batchAbort.abort();
    return;
  }
  portAbort.signal.addEventListener('abort', onPortAbort, { once: true });

  const streamRender = Boolean(settings.performance?.streamRender);
  const cachedWrites = [];

  try {
    const outputs = await translateBatchStream({
      engine,
      texts: missTexts,
      source: from,
      target: to,
      settings,
      scheduler,
      signal: batchAbort.signal,
      priority,
      onDelta: (subIdx, partialText) => {
        if (!streamRender) return;
        const origIdx = missIndices[subIdx];
        safePost(port, { type: 'delta', requestId, id: ids[origIdx], text: partialText });
      },
      onDone: (subIdx, finalText) => {
        const origIdx = missIndices[subIdx];
        safePost(port, { type: 'done', requestId, id: ids[origIdx], text: finalText, cached: false });
        if (settings.cache?.enabled && finalText) {
          cachedWrites.push([keys[origIdx], finalText]);
        }
      }
    });

    // Ensure any segment finalized only at stream end gets emitted once.
    for (let subIdx = 0; subIdx < missTexts.length; subIdx += 1) {
      const origIdx = missIndices[subIdx];
      const text = outputs[subIdx];
      if (!text) {
        safePost(port, { type: 'error-item', requestId, id: ids[origIdx], error: '译文为空' });
      }
    }

    if (cachedWrites.length && settings.cache?.enabled) {
      writeCache(cachedWrites, settings.cache.maxEntries).catch(() => {});
    }
    safePost(port, { type: 'batch-complete', requestId });
  } catch (error) {
    if (error?.name === 'AbortError' || batchAbort.signal.aborted) return;
    const msgText = error?.message || '翻译请求失败';
    for (const origIdx of missIndices) {
      safePost(port, { type: 'error-item', requestId, id: ids[origIdx], error: msgText });
    }
    safePost(port, { type: 'batch-complete', requestId, error: msgText });
  } finally {
    controllers.delete(requestId);
    portAbort.signal.removeEventListener('abort', onPortAbort);
  }
}

async function handleLookupSelection(port, msg, portAbort, controllers) {
  const { requestId, text = '', contextText = '', isWordLookup = false, target } = msg;
  if (!requestId || !text.trim()) return;

  const settings = await getSettings();
  const engineId = settings.activeEngine;
  const engine = settings.engines[engineId];
  const to = target || settings.targetLanguage;
  const ttlMs = (settings.cache?.ttlHours || 72) * 3600 * 1000;
  const salt = `${buildPromptSalt(settings)}\0lookup:${isWordLookup ? '1' : '0'}\0${contextText}`;
  const key = makeCacheKey({
    engineId,
    model: engine?.model || '',
    target: to,
    source: 'auto',
    salt,
    text
  });

  if (settings.cache?.enabled) {
    const hits = await readCache([key], ttlMs);
    const cached = hits.get(key);
    if (cached !== undefined) {
      safePost(port, { type: 'done', requestId, text: cached, cached: true });
      return;
    }
  }

  const abortCtrl = new AbortController();
  controllers.set(requestId, abortCtrl);
  const onPortAbort = () => abortCtrl.abort();
  if (portAbort.signal.aborted) {
    abortCtrl.abort();
    return;
  }
  portAbort.signal.addEventListener('abort', onPortAbort, { once: true });

  try {
    const output = await lookupSelectionStream({
      engine,
      text,
      contextText,
      target: to,
      isWordLookup,
      settings,
      scheduler,
      signal: abortCtrl.signal,
      onDelta: partial => safePost(port, { type: 'delta', requestId, text: partial }),
      onDone: finalText => safePost(port, { type: 'done', requestId, text: finalText, cached: false })
    });
    if (output && settings.cache?.enabled) {
      writeCache([[key, output]], settings.cache.maxEntries).catch(() => {});
    }
  } catch (error) {
    if (error?.name === 'AbortError' || abortCtrl.signal.aborted) return;
    safePost(port, { type: 'error-item', requestId, error: error?.message || '划词取义失败' });
  } finally {
    controllers.delete(requestId);
    portAbort.signal.removeEventListener('abort', onPortAbort);
  }
}

function safePost(port, payload) {
  try {
    port.postMessage(payload);
  } catch {
    /* port already closed */
  }
}

chrome.runtime.onConnect.addListener(port => {
  if (port.name !== 'swift-translate-stream') return;
  const portAbort = new AbortController();
  const controllers = new Map();

  port.onMessage.addListener(msg => {
    if (msg?.type === 'translate-batch') {
      handleStreamBatch(port, msg, portAbort, controllers);
    } else if (msg?.type === 'lookup-selection') {
      handleLookupSelection(port, msg, portAbort, controllers);
    } else if (msg?.type === 'cancel-batch' && msg.requestId) {
      controllers.get(msg.requestId)?.abort();
      controllers.delete(msg.requestId);
    } else if (msg?.type === 'cancel-all') {
      for (const ctrl of controllers.values()) ctrl.abort();
      controllers.clear();
    }
  });

  port.onDisconnect.addListener(() => {
    portAbort.abort();
    for (const ctrl of controllers.values()) ctrl.abort();
    controllers.clear();
  });
});

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  const fail = err => sendResponse({ error: err?.message || String(err) });

  if (message?.type === 'test-engine') {
    (async () => {
      const settings = await getSettings();
      const draft = message.engineConfig || settings.engines[message.engineId || settings.activeEngine];
      const text = await testEngineConnection({
        engine: draft,
        target: settings.targetLanguage,
        settings
      });
      sendResponse({ text });
    })().catch(fail);
    return true;
  }

  if (message?.type === 'detect-models') {
    (async () => {
      const settings = await getSettings();
      const draft = message.engineConfig || settings.engines[message.engineId || settings.activeEngine];
      const models = await detectModels({ engine: draft });
      sendResponse({ models });
    })().catch(fail);
    return true;
  }

  if (message?.type === 'cache-stats') {
    cacheStats().then(stats => sendResponse(stats)).catch(fail);
    return true;
  }

  if (message?.type === 'clear-cache') {
    clearCache().then(() => sendResponse({ ok: true })).catch(fail);
    return true;
  }

  if (message?.type === 'open-options') {
    chrome.runtime.openOptionsPage();
    sendResponse({ ok: true });
    return false;
  }

  return false;
});

chrome.runtime.onStartup?.addListener?.(() => {
  getSettings().then(s => syncRelayUaRule(s)).catch(() => {});
});

chrome.runtime.onInstalled.addListener(() => {
  getSettings().then(s => syncRelayUaRule(s)).catch(() => {});
  try {
    chrome.contextMenus.create({
      id: 'st-toggle-page',
      title: '切换 SwiftTranslate 双语翻译',
      contexts: ['page']
    });
    chrome.contextMenus.create({
      id: 'st-lookup-selection',
      title: '划词取义 / 翻译选中文本',
      contexts: ['selection']
    });
  } catch {
    /* ignore duplicate menu id */
  }
});

chrome.contextMenus?.onClicked?.addListener((info, tab) => {
  if (!tab?.id) return;
  if (info.menuItemId === 'st-toggle-page') {
    chrome.tabs.sendMessage(tab.id, { type: 'toggle-translation' }).catch(() => {});
  } else if (info.menuItemId === 'st-lookup-selection') {
    chrome.tabs.sendMessage(tab.id, { type: 'lookup-selection' }).catch(() => {});
  }
});

chrome.commands?.onCommand?.addListener(async command => {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (!tab?.id) return;
  if (command === 'toggle-translation') {
    chrome.tabs.sendMessage(tab.id, { type: 'toggle-translation' }).catch(() => {});
  } else if (command === 'lookup-selection') {
    chrome.tabs.sendMessage(tab.id, { type: 'lookup-selection' }).catch(() => {});
  }
});
