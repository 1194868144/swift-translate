import { LANGUAGES } from '../shared/defaults.js';
import { loadSettings, patchSettings } from '../shared/storage.js';

const toggleBtn = document.getElementById('toggleBtn');
const statusBadge = document.getElementById('statusBadge');
const activeEngineEl = document.getElementById('activeEngine');
const targetLanguageEl = document.getElementById('targetLanguage');
const displayModeEl = document.getElementById('displayMode');
const openOptionsBtn = document.getElementById('openOptionsBtn');

for (const lang of LANGUAGES) {
  const opt = document.createElement('option');
  opt.value = lang.code;
  opt.textContent = lang.label;
  targetLanguageEl.appendChild(opt);
}

async function getActiveTab() {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  return tab || null;
}

function renderToggle(isActive) {
  toggleBtn.textContent = isActive ? '还原原文' : '开启翻译';
  toggleBtn.classList.toggle('is-active', Boolean(isActive));
}

async function init() {
  const settings = await loadSettings();
  activeEngineEl.value = settings.activeEngine;
  targetLanguageEl.value = settings.targetLanguage;
  displayModeEl.value = settings.displayMode;
  statusBadge.textContent = `并发 ${settings.performance.concurrency} · ${settings.performance.streamRender ? '流式' : '整批'}`;

  const tab = await getActiveTab();
  if (tab?.id) {
    try {
      const state = await chrome.tabs.sendMessage(tab.id, { type: 'get-page-state' });
      renderToggle(Boolean(state?.active));
    } catch {
      renderToggle(false);
    }
  }
}

toggleBtn.addEventListener('click', async () => {
  const tab = await getActiveTab();
  if (!tab?.id) return;
  try {
    const res = await chrome.tabs.sendMessage(tab.id, { type: 'toggle-translation' });
    renderToggle(Boolean(res?.active));
  } catch {
    statusBadge.textContent = '当前页面不支持注入（请刷新后重试）';
  }
});

activeEngineEl.addEventListener('change', async () => {
  await patchSettings({ activeEngine: activeEngineEl.value });
});

targetLanguageEl.addEventListener('change', async () => {
  await patchSettings({ targetLanguage: targetLanguageEl.value });
});

displayModeEl.addEventListener('change', async () => {
  await patchSettings({ displayMode: displayModeEl.value });
});

openOptionsBtn.addEventListener('click', () => {
  chrome.runtime.openOptionsPage();
});

init();
