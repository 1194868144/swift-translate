import {
  LANGUAGES,
  DISPLAY_MODES,
  STYLE_PRESETS,
  ENGINE_PRESETS,
  toList
} from '../shared/defaults.js';
import { loadSettings, saveSettings } from '../shared/storage.js';

let settings = null;
let editingEngineId = 'openai';

const el = id => document.getElementById(id);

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
    btn.textContent = ENGINE_PRESETS[id].name;
    btn.addEventListener('click', () => {
      editingEngineId = id;
      renderTabs();
      renderEngineForm();
      el('modelChips').innerHTML = '';
      setFeedback('');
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

function renderAll() {
  renderTabs();
  renderEngineForm();
  el('perfConcurrency').value = settings.performance.concurrency;
  el('concurrencyVal').textContent = settings.performance.concurrency;
  el('perfBatchSize').value = settings.performance.batchSize;
  el('batchSizeVal').textContent = settings.performance.batchSize;
  el('perfMaxChars').value = settings.performance.maxBatchChars;
  el('maxCharsVal').textContent = settings.performance.maxBatchChars;
  el('perfMinGap').value = settings.performance.minLaunchGapMs;
  el('minGapVal').textContent = settings.performance.minLaunchGapMs;
  el('perfRetries429').value = String(settings.performance.maxRetries429);
  el('perfReasoning').value = settings.performance.reasoningEffort;
  el('perfAdaptive').checked = settings.performance.adaptiveSplit;
  el('perfStream').checked = settings.performance.streamRender;

  el('targetLanguage').value = settings.targetLanguage;
  el('displayMode').value = settings.displayMode;
  el('stylePreset').value = settings.style.preset;
  el('aiTemp').value = settings.ai.temperature;
  el('tempVal').textContent = settings.ai.temperature;
  el('aiPrompt').value = settings.ai.prompt;

  el('cacheEnabled').checked = settings.cache.enabled;
  el('showFloatingButton').checked = settings.ui.showFloatingButton;
  el('autoTranslate').checked = settings.autoTranslate;
  el('selectionEnabled').checked = settings.selection.enabled;
  el('selectionTriggerMode').value = settings.selection.triggerMode;
  el('blacklist').value = (settings.siteRules.blacklist || []).join('\n');
  el('alwaysTranslate').value = (settings.siteRules.alwaysTranslate || []).join('\n');
}

let saveTimer = null;
async function persist() {
  el('saveState').textContent = '保存中…';
  clearTimeout(saveTimer);
  saveTimer = setTimeout(async () => {
    settings = await saveSettings(settings);
    el('saveState').textContent = '已保存';
  }, 120);
}

function setFeedback(text, kind = '') {
  const node = el('engineFeedback');
  node.textContent = text;
  node.className = `feedback ${kind}`.trim();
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
  const updateEngine = () => {
    settings.engines[editingEngineId] = collectEngineDraft();
    el('engUserAgent').disabled = !settings.engines[editingEngineId].rewriteUa;
    persist();
  };
  ['engProtocol', 'engBaseUrl', 'engApiKey', 'engModel', 'engRewriteUa', 'engUserAgent'].forEach(id => {
    el(id).addEventListener('input', updateEngine);
    el(id).addEventListener('change', updateEngine);
  });

  el('useEngineBtn').addEventListener('click', () => {
    settings.activeEngine = editingEngineId;
    renderTabs();
    persist();
    setFeedback(`已切换默认引擎为「${ENGINE_PRESETS[editingEngineId].name}」`, 'ok');
  });

  el('testEngineBtn').addEventListener('click', async () => {
    const draft = collectEngineDraft();
    settings.engines[editingEngineId] = draft;
    await saveSettings(settings);
    setFeedback('正在测试连接与流式返回…');
    const res = await chrome.runtime.sendMessage({
      type: 'test-engine',
      engineId: editingEngineId,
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
        updateEngine();
      });
      chips.appendChild(chip);
    }
  });

  el('perfConcurrency').addEventListener('input', e => {
    settings.performance.concurrency = Number(e.target.value);
    el('concurrencyVal').textContent = e.target.value;
    persist();
  });
  el('perfBatchSize').addEventListener('input', e => {
    settings.performance.batchSize = Number(e.target.value);
    el('batchSizeVal').textContent = e.target.value;
    persist();
  });
  el('perfMaxChars').addEventListener('input', e => {
    settings.performance.maxBatchChars = Number(e.target.value);
    el('maxCharsVal').textContent = e.target.value;
    persist();
  });
  el('perfMinGap').addEventListener('input', e => {
    settings.performance.minLaunchGapMs = Number(e.target.value);
    el('minGapVal').textContent = e.target.value;
    persist();
  });
  el('perfRetries429').addEventListener('change', e => {
    settings.performance.maxRetries429 = Number(e.target.value);
    persist();
  });
  el('perfReasoning').addEventListener('change', e => {
    settings.performance.reasoningEffort = e.target.value;
    persist();
  });
  el('perfAdaptive').addEventListener('change', e => {
    settings.performance.adaptiveSplit = e.target.checked;
    persist();
  });
  el('perfStream').addEventListener('change', e => {
    settings.performance.streamRender = e.target.checked;
    persist();
  });

  el('targetLanguage').addEventListener('change', e => {
    settings.targetLanguage = e.target.value;
    persist();
  });
  el('displayMode').addEventListener('change', e => {
    settings.displayMode = e.target.value;
    persist();
  });
  el('stylePreset').addEventListener('change', e => {
    settings.style.preset = e.target.value;
    persist();
  });
  el('aiTemp').addEventListener('input', e => {
    settings.ai.temperature = Number(e.target.value);
    el('tempVal').textContent = e.target.value;
    persist();
  });
  el('aiPrompt').addEventListener('input', e => {
    settings.ai.prompt = e.target.value;
    persist();
  });

  el('cacheEnabled').addEventListener('change', e => {
    settings.cache.enabled = e.target.checked;
    persist();
  });
  el('showFloatingButton').addEventListener('change', e => {
    settings.ui.showFloatingButton = e.target.checked;
    persist();
  });
  el('autoTranslate').addEventListener('change', e => {
    settings.autoTranslate = e.target.checked;
    persist();
  });
  el('selectionEnabled').addEventListener('change', e => {
    settings.selection.enabled = e.target.checked;
    persist();
  });
  el('selectionTriggerMode').addEventListener('change', e => {
    settings.selection.triggerMode = e.target.value;
    persist();
  });
  el('blacklist').addEventListener('input', e => {
    settings.siteRules.blacklist = toList(e.target.value);
    persist();
  });
  el('alwaysTranslate').addEventListener('input', e => {
    settings.siteRules.alwaysTranslate = toList(e.target.value);
    persist();
  });

  el('clearCacheBtn').addEventListener('click', async () => {
    await chrome.runtime.sendMessage({ type: 'clear-cache' });
    await refreshCacheStats();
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
  editingEngineId = settings.activeEngine;
  renderAll();
  bindEvents();
  refreshCacheStats();
}

init();
