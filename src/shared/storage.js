import { deepMerge, normalizeSettings } from './defaults.js';

const SETTINGS_KEY = 'swiftTranslateSettings';
const BACKUP_SCHEMA = 'swift-translate-settings';

let writeQueue = Promise.resolve();

function storageLocal() {
  try {
    return globalThis.chrome?.storage?.local;
  } catch {
    return undefined;
  }
}

function enqueueWrite(task) {
  const next = writeQueue.then(task, task);
  writeQueue = next.catch(() => {});
  return next;
}

async function readRawSettingsOrThrow() {
  const area = storageLocal();
  if (!area) throw new Error('chrome.storage.local 不可用');
  const data = await area.get(SETTINGS_KEY);
  return data?.[SETTINGS_KEY];
}

export async function loadSettings() {
  try {
    const raw = await readRawSettingsOrThrow();
    return normalizeSettings(raw);
  } catch {
    return normalizeSettings(null);
  }
}

export async function saveSettings(nextSettings) {
  return enqueueWrite(async () => {
    const area = storageLocal();
    if (!area) throw new Error('chrome.storage.local 不可用');
    const normalized = normalizeSettings(nextSettings);
    await area.set({ [SETTINGS_KEY]: normalized });
    return normalized;
  });
}

export async function patchSettings(patchOrUpdater) {
  return enqueueWrite(async () => {
    const area = storageLocal();
    if (!area) throw new Error('chrome.storage.local 不可用');
    // Read inside the serialized write queue and throw on read failure
    // so transient storage errors never overwrite saved API keys with defaults.
    const raw = await readRawSettingsOrThrow();
    const current = normalizeSettings(raw);
    const next = typeof patchOrUpdater === 'function'
      ? patchOrUpdater(structuredClone(current))
      : deepMerge(current, patchOrUpdater);
    const normalized = normalizeSettings(next);
    await area.set({ [SETTINGS_KEY]: normalized });
    return normalized;
  });
}

export function sanitizeSettingsForExport(settings, { includeApiKeys = false } = {}) {
  const copy = normalizeSettings(settings);
  if (!includeApiKeys) {
    for (const engine of Object.values(copy.engines)) {
      engine.apiKey = '';
    }
  }
  return {
    schema: BACKUP_SCHEMA,
    exportedAt: new Date().toISOString(),
    includesApiKeys: Boolean(includeApiKeys),
    settings: copy
  };
}

export function parseImportedSettings(jsonText, currentSettings = null) {
  let parsed;
  try {
    parsed = JSON.parse(String(jsonText || ''));
  } catch {
    throw new Error('备份文件不是有效的 JSON 格式');
  }

  const payload = parsed && typeof parsed === 'object' && !Array.isArray(parsed) && parsed.schema === BACKUP_SCHEMA
    ? parsed.settings
    : parsed;

  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    throw new Error('备份文件结构无效');
  }

  const expectedKeys = ['engines', 'activeEngine', 'performance', 'targetLanguage', 'displayMode', 'style', 'ai', 'siteRules', 'selection', 'cache', 'ui'];
  if (!expectedKeys.some(key => key in payload)) {
    throw new Error('备份文件中未找到插件配置字段');
  }

  const normalized = normalizeSettings(payload);
  if (currentSettings?.engines) {
    for (const [id, engine] of Object.entries(normalized.engines)) {
      const existingKey = String(currentSettings.engines[id]?.apiKey || '').trim();
      if (!engine.apiKey && existingKey) {
        engine.apiKey = existingKey;
      }
    }
  }
  return normalized;
}

export function onSettingsChanged(callback) {
  const listener = (changes, areaName) => {
    if (areaName === 'local' && changes[SETTINGS_KEY]) {
      callback(normalizeSettings(changes[SETTINGS_KEY].newValue));
    }
  };
  globalThis.chrome?.storage?.onChanged?.addListener?.(listener);
  return () => globalThis.chrome?.storage?.onChanged?.removeListener?.(listener);
}
