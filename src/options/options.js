import {
  LANGUAGES,
  DISPLAY_MODES,
  STYLE_PRESETS,
  ENGINE_PRESETS,
  toList
} from '../shared/defaults.js';
import {
  loadSettings,
  patchSettings,
  saveSettings,
  onSettingsChanged,
  sanitizeSettingsForExport,
  parseImportedSettings
} from '../shared/storage.js';

let settings = null;
let editingEngineId = 'openai';
let saveTimer = null;
let inFlightSave = Promise.resolve();
const pendingOps = [];

const el = id => document.getElementById(id);

function setSaveState(text, state = '') {
  const node = el('saveState');
  node.textContent = text;
  node.className = state === 'error'
    ? 'save-state is-error'
    : state === 'saving'
      ? 'save-state is-saving'
      : 'save-state';
}

function setFeedback(text, kind = '') {
  const node = el('engineFeedback');
  node.textContent = text;
  node.className = `feedback ${kind}`.trim();
}

function setBackupFeedback(text, kind = '') {
  const node = el('backupFeedback');
  if (!node) return;
  node.textContent = text;
  node.className = `feedback ${kind}`.trim();
}

function isEngineConfigured(cfg) {
  return Boolean(String(cfg?.apiKey || '').trim());
}

function isLocalEngine(cfg) {
  return /^https?:\/\/(127\.0\.0\.1|localhost)(:\d+)?\b/i.test(String(cfg?.baseUrl || '').trim());
}

function pickInitialEditingEngine(cfg) {
  const active = cfg.engines[cfg.activeEngine];
  if (isEngineConfigured(active) || (cfg.activeEngine === 'custom' && isLocalEngine(active))) {
    return cfg.activeEngine;
  }
  const firstConfigured = Object.keys(ENGINE_PRESETS).find(id => isEngineConfigured(cfg.engines[id]));
  return firstConfigured || cfg.activeEngine;
}

function showActiveEngineHintIfNeeded() {
  const activeCfg = settings.engines[settings.activeEngine];
  if (isEngineConfigured(activeCfg) || (settings.activeEngine === 'custom' && isLocalEngine(activeCfg))) {
    return;
  }
  const configuredOthers = Object.keys(ENGINE_PRESETS).filter(id => isEngineConfigured(settings.engines[id]));
  if (!configuredOthers.length) return;
  const activeName = ENGINE_PRESETS[settings.activeEngine].name;
  const names = configuredOthers.map(id => ENGINE_PRESETS[id].name).join('、');
  setFeedback(
    `提示：当前默认引擎「${activeName}」未填写 API Key，但「${names}」已保存 Key；如需使用请切到对应标签并点击「设为当前默认引擎」。`,
    'warn'
  );
}

function populateSelects() {
  for (const lang of LANGUAGES) {
    const opt = document.createElement('option');
    opt.value = lang.code;
    opt.textContent = lang.label;
    el('targetLanguage').appendChild(opt);
  }
  for (const mode of DISPLAY_MODES) {
    const opt = document.createElement('option');
    opt.value = mode.id;
    opt.textContent = `${mode.name} — ${mode.desc}`;
    el('displayMode').appendChild(opt);
  }
  for (const preset of STYLE_PRESETS) {
    const opt = document.createElement('option');
    opt.value = preset.id;
    opt.textContent = `${preset.name} — ${preset.desc}`;
    el('stylePreset').appendChild(opt);
  }
}

function renderTabs() {
  const wrap = el('engineTabs');
  wrap.innerHTML = '';
  for (const id of Object.keys(ENGINE_PRESETS)) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'tab-btn';
    if (id === editingEngineId) btn.classList.add('is-selected');
    if (id === settings.activeEngine) btn.classList.add('is-active-engine');
    if (isEngineConfigured(settings.engines[id])) btn.classList.add('is-configured');
    btn.textContent = ENGINE_PRESETS[id].name;
    btn.addEventListener('click', () => {
      editingEngineId = id;
      renderTabs();
      renderEngineForm();
      el('modelChips').innerHTML = '';
      setFeedback('');
      showActiveEngineHintIfNeeded();
    });
    wrap.appendChild(btn);
  }
}

function renderEngineForm() {
  const cfg = settings.engines[editingEngineId];
  el('engProtocol').value = cfg.protocol;
  el('engBaseUrl').value = cfg.baseUrl;
  el('engApiKey').value = cfg.apiKey;
  el('engModel').value = cfg.model;
  el('engRewriteUa').checked = Boolean(cfg.rewriteUa);
  el('engUserAgent').value = cfg.userAgent || '';
  el('engUserAgent').disabled = !cfg.rewriteUa;
}

function renderAll({ skipActiveInput = false } = {}) {
  const activeEl = skipActiveInput ? document.activeElement : null;
  const setIfIdle = (id, assign) => {
    const node = el(id);
    if (!node || node === activeEl) return;
    assign(node);
  };

  renderTabs();
  if (!activeEl || !['engProtocol', 'engBaseUrl', 'engApiKey', 'engModel', 'engRewriteUa', 'engUserAgent'].includes(activeEl.id)) {
    renderEngineForm();
  }
  setIfIdle('perfConcurrency', n => { n.value = settings.performance.concurrency; });
  el('concurrencyVal').textContent = settings.performance.concurrency;
  setIfIdle('perfBatchSize', n => { n.value = settings.performance.batchSize; });
  el('batchSizeVal').textContent = settings.performance.batchSize;
  setIfIdle('perfMaxChars', n => { n.value = settings.performance.maxBatchChars; });
  el('maxCharsVal').textContent = settings.performance.maxBatchChars;
  setIfIdle('perfMinGap', n => { n.value = settings.performance.minLaunchGapMs; });
  el('minGapVal').textContent = settings.performance.minLaunchGapMs;
  setIfIdle('perfRetries429', n => { n.value = String(settings.performance.maxRetries429); });
  setIfIdle('perfReasoning', n => { n.value = settings.performance.reasoningEffort; });
  setIfIdle('perfAdaptive', n => { n.checked = settings.performance.adaptiveSplit; });
  setIfIdle('perfStream', n => { n.checked = settings.performance.streamRender; });

  setIfIdle('targetLanguage', n => { n.value = settings.targetLanguage; });
  setIfIdle('displayMode', n => { n.value = settings.displayMode; });
  setIfIdle('stylePreset', n => { n.value = settings.style.preset; });
  setIfIdle('aiTemp', n => { n.value = settings.ai.temperature; });
  el('tempVal').textContent = settings.ai.temperature;
  setIfIdle('aiPrompt', n => { n.value = settings.ai.prompt; });

  setIfIdle('cacheEnabled', n => { n.checked = settings.cache.enabled; });
  setIfIdle('showFloatingButton', n => { n.checked = settings.ui.showFloatingButton; });
  setIfIdle('autoTranslate', n => { n.checked = settings.autoTranslate; });
  setIfIdle('selectionEnabled', n => { n.checked = settings.selection.enabled; });
  setIfIdle('selectionTriggerMode', n => { n.value = settings.selection.triggerMode; });
  setIfIdle('blacklist', n => { n.value = (settings.siteRules.blacklist || []).join('\n'); });
  setIfIdle('alwaysTranslate', n => { n.value = (settings.siteRules.alwaysTranslate || []).join('\n'); });
}

function flushSave() {
  clearTimeout(saveTimer);
  saveTimer = null;
  if (!pendingOps.length) return inFlightSave;

  const ops = pendingOps.splice(0);
  setSaveState('保存中…', 'saving');
  const run = inFlightSave.catch(() => {}).then(async () => {
    try {
      const saved = await patchSettings(current => {
        for (const op of ops) op(current);
        return current;
      });
      settings = saved;
      renderTabs();
      if (!pendingOps.length) setSaveState('已保存');
      return saved;
    } catch (error) {
      pendingOps.unshift(...ops);
      setSaveState(`保存失败：${error?.message || '写入本地存储失败'}`, 'error');
      throw error;
    }
  });
  inFlightSave = run.catch(() => {});
  return run;
}

function commitChange(mutator, { immediate = false } = {}) {
  mutator(settings);
  pendingOps.push(mutator);
  setSaveState('保存中…', 'saving');
  if (immediate) return flushSave();
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => {
    flushSave().catch(() => {});
  }, 120);
  return inFlightSave;
}

function collectEngineDraft() {
  return {
    ...settings.engines[editingEngineId],
    protocol: el('engProtocol').value,
    baseUrl: el('engBaseUrl').value.trim(),
    apiKey: el('engApiKey').value.trim(),
    model: el('engModel').value.trim(),
    rewriteUa: el('engRewriteUa').checked,
    userAgent: el('engUserAgent').value.trim()
  };
}

function bindEvents() {
  const updateEngine = (immediate = false) => {
    const targetId = editingEngineId;
    const draft = collectEngineDraft();
    el('engUserAgent').disabled = !draft.rewriteUa;
    commitChange(s => {
      s.engines[targetId] = { ...s.engines[targetId], ...draft };
    }, { immediate });
    renderTabs();
  };
  ['engBaseUrl', 'engApiKey', 'engModel', 'engUserAgent'].forEach(id => {
    el(id).addEventListener('input', () => updateEngine(false));
    el(id).addEventListener('change', () => updateEngine(true));
  });
  ['engProtocol', 'engRewriteUa'].forEach(id => {
    el(id).addEventListener('change', () => updateEngine(true));
  });

  el('useEngineBtn').addEventListener('click', async () => {
    const targetId = editingEngineId;
    const draft = collectEngineDraft();
    try {
      await commitChange(s => {
        s.engines[targetId] = { ...s.engines[targetId], ...draft };
        s.activeEngine = targetId;
      }, { immediate: true });
      renderTabs();
      setFeedback(`已切换默认引擎为「${ENGINE_PRESETS[targetId].name}」`, 'ok');
    } catch (err) {
      setFeedback(`切换失败：${err?.message || '无法保存设置'}`, 'err');
    }
  });

  el('testEngineBtn').addEventListener('click', async () => {
    const targetId = editingEngineId;
    const draft = collectEngineDraft();
    try {
      await commitChange(s => {
        s.engines[targetId] = { ...s.engines[targetId], ...draft };
      }, { immediate: true });
    } catch (err) {
      setFeedback(`保存配置失败：${err?.message || '写入异常'}`, 'err');
      return;
    }
    setFeedback('正在测试连接与流式返回…');
    const res = await chrome.runtime.sendMessage({
      type: 'test-engine',
      engineId: targetId,
      engineConfig: draft
    });
    if (res?.error) setFeedback(`测试失败：${res.error}`, 'err');
    else setFeedback(`连接成功！示例译文：${res.text}`, 'ok');
  });

  el('detectModelsBtn').addEventListener('click', async () => {
    const draft = collectEngineDraft();
    setFeedback('正在拉取模型列表…');
    const res = await chrome.runtime.sendMessage({
      type: 'detect-models',
      engineId: editingEngineId,
      engineConfig: draft
    });
    const chips = el('modelChips');
    chips.innerHTML = '';
    if (res?.error) {
      setFeedback(`拉取失败：${res.error}`, 'err');
      return;
    }
    setFeedback(`发现 ${res.models.length} 个模型，点击即可选用`, 'ok');
    for (const model of res.models.slice(0, 24)) {
      const chip = document.createElement('button');
      chip.type = 'button';
      chip.className = 'chip';
      chip.textContent = model;
      chip.addEventListener('click', () => {
        el('engModel').value = model;
        updateEngine(true);
      });
      chips.appendChild(chip);
    }
  });

  el('perfConcurrency').addEventListener('input', e => {
    const val = Number(e.target.value);
    el('concurrencyVal').textContent = e.target.value;
    commitChange(s => { s.performance.concurrency = val; });
  });
  el('perfBatchSize').addEventListener('input', e => {
    const val = Number(e.target.value);
    el('batchSizeVal').textContent = e.target.value;
    commitChange(s => { s.performance.batchSize = val; });
  });
  el('perfMaxChars').addEventListener('input', e => {
    const val = Number(e.target.value);
    el('maxCharsVal').textContent = e.target.value;
    commitChange(s => { s.performance.maxBatchChars = val; });
  });
  el('perfMinGap').addEventListener('input', e => {
    const val = Number(e.target.value);
    el('minGapVal').textContent = e.target.value;
    commitChange(s => { s.performance.minLaunchGapMs = val; });
  });
  el('perfRetries429').addEventListener('change', e => {
    const val = Number(e.target.value);
    commitChange(s => { s.performance.maxRetries429 = val; }, { immediate: true });
  });
  el('perfReasoning').addEventListener('change', e => {
    const val = e.target.value;
    commitChange(s => { s.performance.reasoningEffort = val; }, { immediate: true });
  });
  el('perfAdaptive').addEventListener('change', e => {
    const val = e.target.checked;
    commitChange(s => { s.performance.adaptiveSplit = val; }, { immediate: true });
  });
  el('perfStream').addEventListener('change', e => {
    const val = e.target.checked;
    commitChange(s => { s.performance.streamRender = val; }, { immediate: true });
  });

  el('targetLanguage').addEventListener('change', e => {
    const val = e.target.value;
    commitChange(s => { s.targetLanguage = val; }, { immediate: true });
  });
  el('displayMode').addEventListener('change', e => {
    const val = e.target.value;
    commitChange(s => { s.displayMode = val; }, { immediate: true });
  });
  el('stylePreset').addEventListener('change', e => {
    const val = e.target.value;
    commitChange(s => { s.style.preset = val; }, { immediate: true });
  });
  el('aiTemp').addEventListener('input', e => {
    const val = Number(e.target.value);
    el('tempVal').textContent = e.target.value;
    commitChange(s => { s.ai.temperature = val; });
  });
  el('aiPrompt').addEventListener('input', e => {
    const val = e.target.value;
    commitChange(s => { s.ai.prompt = val; });
  });

  el('cacheEnabled').addEventListener('change', e => {
    const val = e.target.checked;
    commitChange(s => { s.cache.enabled = val; }, { immediate: true });
  });
  el('showFloatingButton').addEventListener('change', e => {
    const val = e.target.checked;
    commitChange(s => { s.ui.showFloatingButton = val; }, { immediate: true });
  });
  el('autoTranslate').addEventListener('change', e => {
    const val = e.target.checked;
    commitChange(s => { s.autoTranslate = val; }, { immediate: true });
  });
  el('selectionEnabled').addEventListener('change', e => {
    const val = e.target.checked;
    commitChange(s => { s.selection.enabled = val; }, { immediate: true });
  });
  el('selectionTriggerMode').addEventListener('change', e => {
    const val = e.target.value;
    commitChange(s => { s.selection.triggerMode = val; }, { immediate: true });
  });
  el('blacklist').addEventListener('input', e => {
    const list = toList(e.target.value);
    commitChange(s => { s.siteRules.blacklist = list; });
  });
  el('alwaysTranslate').addEventListener('input', e => {
    const list = toList(e.target.value);
    commitChange(s => { s.siteRules.alwaysTranslate = list; });
  });

  el('clearCacheBtn').addEventListener('click', async () => {
    await chrome.runtime.sendMessage({ type: 'clear-cache' });
    await refreshCacheStats();
  });

  el('exportConfigBtn')?.addEventListener('click', async () => {
    try {
      await flushSave();
      const includeApiKeys = Boolean(el('exportIncludeKeys')?.checked);
      const bundle = sanitizeSettingsForExport(settings, { includeApiKeys });
      const blob = new Blob([JSON.stringify(bundle, null, 2)], { type: 'application/json' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      const stamp = new Date().toISOString().slice(0, 10);
      a.href = url;
      a.download = `swift-translate-backup-${stamp}.json`;
      a.click();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
      setBackupFeedback(
        includeApiKeys
          ? '已导出完整配置（含 API Key），请勿分享给他人或上传公开仓库。'
          : '已导出脱敏配置（已自动移除 API Key）。',
        includeApiKeys ? 'warn' : 'ok'
      );
    } catch (err) {
      setBackupFeedback(`导出失败：${err?.message || '未知错误'}`, 'err');
    }
  });

  el('importConfigBtn')?.addEventListener('click', () => {
    el('importConfigFile')?.click();
  });

  el('importConfigFile')?.addEventListener('change', async e => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;
    try {
      const text = await file.text();
      await flushSave();
      const imported = parseImportedSettings(text, settings);
      settings = await saveSettings(imported);
      editingEngineId = pickInitialEditingEngine(settings);
      renderAll();
      setSaveState('已保存');
      setBackupFeedback('配置导入成功，已写入本地存储。', 'ok');
      showActiveEngineHintIfNeeded();
    } catch (err) {
      setBackupFeedback(`导入失败：${err?.message || '文件解析失败'}`, 'err');
    }
  });

  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden' && pendingOps.length) {
      flushSave().catch(() => {});
    }
  });
  window.addEventListener('pagehide', () => {
    if (pendingOps.length) {
      flushSave().catch(() => {});
    }
  });
}

async function refreshCacheStats() {
  const stats = await chrome.runtime.sendMessage({ type: 'cache-stats' }).catch(() => null);
  el('cacheStatsText').textContent = stats
    ? `当前缓存：${stats.persistentCount} 条（后端：${stats.backend}）`
    : '无法读取缓存统计';
}

async function init() {
  populateSelects();
  settings = await loadSettings();
  editingEngineId = pickInitialEditingEngine(settings);
  renderAll();
  showActiveEngineHintIfNeeded();
  bindEvents();
  refreshCacheStats();

  onSettingsChanged(next => {
    if (pendingOps.length) return;
    settings = next;
    renderAll({ skipActiveInput: true });
  });
}

init();
