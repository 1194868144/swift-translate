// Shared configuration defaults, presets, and normalization utilities.

export const APP_VERSION = '1.0.0';

export const LANGUAGES = [
  { code: 'zh-CN', label: '简体中文' },
  { code: 'zh-TW', label: '繁體中文' },
  { code: 'en', label: 'English · 英语' },
  { code: 'ja', label: '日本語 · 日语' },
  { code: 'ko', label: '한국어 · 韩语' },
  { code: 'fr', label: 'Français · 法语' },
  { code: 'de', label: 'Deutsch · 德语' },
  { code: 'es', label: 'Español · 西班牙语' },
  { code: 'ru', label: 'Русский · 俄语' },
  { code: 'pt', label: 'Português · 葡萄牙语' },
  { code: 'it', label: 'Italiano · 意大利语' },
  { code: 'ar', label: 'العربية · 阿拉伯语' }
];

export const LANG_LABEL = Object.fromEntries(LANGUAGES.map(l => [l.code, l.label]));

export const DISPLAY_MODES = [
  { id: 'bilingual', name: '双语对照', desc: '原文在上，译文紧随其后' },
  { id: 'translation', name: '仅译文', desc: '隐藏原文，只显示译文' },
  { id: 'hover', name: '悬停显示', desc: '平时隐藏译文，鼠标悬停时展示' }
];

export const STYLE_PRESETS = [
  { id: 'underline', name: '虚线下划线', desc: '译文下方虚线标注，贴近沉浸式默认' },
  { id: 'divider', name: '左侧竖线', desc: '左侧细线引导，长文不累眼' },
  { id: 'card', name: '卡片', desc: '柔和浅底圆角卡片' },
  { id: 'quote', name: '引用块', desc: '缩进加粗竖线引用' },
  { id: 'highlight', name: '高亮', desc: '淡淡背景高亮，适合扫读' },
  { id: 'faded', name: '淡色文字', desc: '降低译文对比度，突出原文' },
  { id: 'plain', name: '无样式', desc: '纯文本插入，无额外装饰' }
];

export const ENGINE_PRESETS = {
  openai: {
    id: 'openai',
    name: 'OpenAI / 兼容接口',
    protocol: 'chat',
    baseUrl: 'https://api.openai.com/v1',
    model: 'gpt-4o-mini',
    rewriteUa: false,
    userAgent: ''
  },
  deepseek: {
    id: 'deepseek',
    name: 'DeepSeek',
    protocol: 'chat',
    baseUrl: 'https://api.deepseek.com/v1',
    model: 'deepseek-chat',
    rewriteUa: false,
    userAgent: ''
  },
  relay: {
    id: 'relay',
    name: 'Responses 中转站（如星驰）',
    protocol: 'responses',
    baseUrl: '',
    model: 'gpt-4o-mini',
    rewriteUa: true,
    userAgent: 'DeepSeek-Harness/1.0'
  },
  custom: {
    id: 'custom',
    name: '自定义 / 本地 (Ollama / vLLM)',
    protocol: 'chat',
    baseUrl: 'http://127.0.0.1:11434/v1',
    model: 'qwen2.5:7b',
    rewriteUa: false,
    userAgent: ''
  }
};

export const DEFAULT_PROMPT = [
  'Translate into {{target}}. Output ONLY the translation.',
  'Keep [[t0]]...[[/t0]], [[c0]], [[v0]] placeholders, numbers, URLs, and code intact.'
].join('\n');

export function deviceLanguage() {
  const lang = String(globalThis.navigator?.language || '').toLowerCase();
  if (lang.startsWith('zh-tw') || lang.startsWith('zh-hk')) return 'zh-TW';
  if (lang.startsWith('zh')) return 'zh-CN';
  if (lang.startsWith('ja')) return 'ja';
  if (lang.startsWith('ko')) return 'ko';
  if (lang.startsWith('fr')) return 'fr';
  if (lang.startsWith('de')) return 'de';
  if (lang.startsWith('es')) return 'es';
  return 'zh-CN';
}

export const DEFAULT_SETTINGS = {
  version: APP_VERSION,
  activeEngine: 'openai',
  sourceLanguage: 'auto',
  targetLanguage: deviceLanguage(),
  displayMode: 'bilingual',
  autoTranslate: false,
  performance: {
    concurrency: 4,
    batchSize: 4,
    maxBatchChars: 2400,
    minLaunchGapMs: 120,
    maxRetries429: 3,
    adaptiveSplit: true,
    streamRender: true,
    requestTimeoutMs: 45000,
    reasoningEffort: 'minimal'
  },
  selection: {
    enabled: true,
    triggerMode: 'icon'
  },
  cache: {
    enabled: true,
    ttlHours: 72,
    maxEntries: 10000
  },
  ai: {
    prompt: DEFAULT_PROMPT,
    temperature: 0.2
  },
  engines: {
    openai: { ...ENGINE_PRESETS.openai, apiKey: '' },
    deepseek: { ...ENGINE_PRESETS.deepseek, apiKey: '' },
    relay: { ...ENGINE_PRESETS.relay, apiKey: '' },
    custom: { ...ENGINE_PRESETS.custom, apiKey: '' }
  },
  style: {
    preset: 'underline',
    fontSize: 100,
    lineHeight: 1.7,
    opacity: 92,
    accent: '#007AFF'
  },
  shortcuts: {
    toggle: 'Alt+T'
  },
  siteRules: {
    blacklist: [],
    alwaysTranslate: []
  },
  ui: {
    showFloatingButton: true,
    dockTop: 0.68
  }
};

export function clamp(value, min, max) {
  const num = Number(value);
  if (!Number.isFinite(num)) return min;
  return Math.min(max, Math.max(min, num));
}

const isPlainObject = value => !!value && typeof value === 'object' && !Array.isArray(value);

export function deepMerge(base, patch) {
  if (!isPlainObject(patch)) return structuredClone(base);
  const out = structuredClone(base);
  for (const [key, val] of Object.entries(patch)) {
    if (isPlainObject(val) && isPlainObject(out[key])) {
      out[key] = deepMerge(out[key], val);
    } else if (val !== undefined) {
      out[key] = val;
    }
  }
  return out;
}

export function toList(value) {
  const source = Array.isArray(value) ? value : String(value || '').split(/[\n,]/);
  return [...new Set(source.map(s => String(s).trim().toLowerCase()).filter(Boolean))];
}

export function normalizeSettings(raw) {
  const merged = deepMerge(DEFAULT_SETTINGS, raw || {});
  merged.version = APP_VERSION;

  if (!ENGINE_PRESETS[merged.activeEngine]) {
    merged.activeEngine = DEFAULT_SETTINGS.activeEngine;
  }
  if (!DISPLAY_MODES.some(m => m.id === merged.displayMode)) {
    merged.displayMode = 'bilingual';
  }
  if (!STYLE_PRESETS.some(p => p.id === merged.style.preset)) {
    merged.style.preset = 'underline';
  }

  merged.performance.concurrency = Math.round(clamp(merged.performance.concurrency ?? 4, 1, 20));
  merged.performance.batchSize = Math.round(clamp(merged.performance.batchSize ?? 4, 1, 12));
  merged.performance.maxBatchChars = Math.round(clamp(merged.performance.maxBatchChars ?? 2400, 400, 8000));
  merged.performance.minLaunchGapMs = Math.round(clamp(merged.performance.minLaunchGapMs ?? 120, 0, 2000));
  merged.performance.maxRetries429 = Math.round(clamp(merged.performance.maxRetries429 ?? 3, 0, 5));
  merged.performance.adaptiveSplit = Boolean(merged.performance.adaptiveSplit);
  merged.performance.streamRender = Boolean(merged.performance.streamRender);
  merged.performance.requestTimeoutMs = Math.round(clamp(merged.performance.requestTimeoutMs ?? 45000, 10000, 120000));
  if (!['none', 'minimal', 'low', 'medium'].includes(merged.performance.reasoningEffort)) {
    merged.performance.reasoningEffort = 'minimal';
  }

  merged.selection = {
    enabled: merged.selection?.enabled !== false,
    triggerMode: ['icon', 'auto', 'shortcut'].includes(merged.selection?.triggerMode)
      ? merged.selection.triggerMode
      : 'icon'
  };

  merged.cache.enabled = Boolean(merged.cache.enabled);
  merged.cache.ttlHours = Math.round(clamp(merged.cache.ttlHours ?? 72, 1, 720));
  merged.cache.maxEntries = Math.round(clamp(merged.cache.maxEntries ?? 10000, 500, 50000));

  merged.ai.temperature = clamp(merged.ai.temperature ?? 0.2, 0, 1.5);
  merged.style.fontSize = Math.round(clamp(merged.style.fontSize ?? 100, 70, 160));
  merged.style.lineHeight = clamp(merged.style.lineHeight ?? 1.7, 1.2, 2.4);
  merged.style.opacity = Math.round(clamp(merged.style.opacity ?? 92, 40, 100));

  merged.siteRules.blacklist = toList(merged.siteRules.blacklist);
  merged.siteRules.alwaysTranslate = toList(merged.siteRules.alwaysTranslate);

  for (const id of Object.keys(ENGINE_PRESETS)) {
    const preset = ENGINE_PRESETS[id];
    const current = merged.engines[id] || {};
    merged.engines[id] = {
      id,
      name: preset.name,
      protocol: ['chat', 'responses'].includes(current.protocol) ? current.protocol : preset.protocol,
      baseUrl: String(current.baseUrl ?? preset.baseUrl).trim(),
      apiKey: String(current.apiKey ?? '').trim(),
      model: String(current.model ?? preset.model).trim(),
      rewriteUa: Boolean(current.rewriteUa ?? preset.rewriteUa),
      userAgent: String(current.userAgent ?? preset.userAgent).trim()
    };
  }

  return merged;
}
