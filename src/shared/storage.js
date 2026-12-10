import { normalizeSettings } from './defaults.js';

const SETTINGS_KEY = 'swiftTranslateSettings';

function storageLocal() {
  try {
    return globalThis.chrome?.storage?.local;
  } catch {
    return undefined;
  }
}

export async function loadSettings() {
  const area = storageLocal();
  if (!area) return normalizeSettings(null);
  try {
    const data = await area.get(SETTINGS_KEY);
    return normalizeSettings(data?.[SETTINGS_KEY]);
  } catch {
    return normalizeSettings(null);
  }
}

export async function saveSettings(nextSettings) {
  const normalized = normalizeSettings(nextSettings);
  const area = storageLocal();
  if (area) {
    await area.set({ [SETTINGS_KEY]: normalized });
  }
  return normalized;
}

export async function patchSettings(patch) {
  const current = await loadSettings();
  const merged = normalizeSettings({ ...current, ...patch });
  return saveSettings(merged);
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
