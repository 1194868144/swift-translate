// Streaming AI translation engines (OpenAI Chat Completions & Responses API)
// with incremental multi-segment SSE parsing and partial-repair support.

import { DEFAULT_PROMPT, LANG_LABEL } from '../shared/defaults.js';

const RELAY_UA_RULE_ID = 101;
const DEFAULT_RELAY_UA = 'DeepSeek-Harness/1.0';

const trimSlash = value => String(value || '').replace(/\/+$/, '');
const targetLabel = code => LANG_LABEL[code] || code;

export class ApiError extends Error {
  constructor(message, { status = 0, isRateLimit = false, retryAfterMs = 0 } = {}) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.isRateLimit = isRateLimit;
    this.retryAfterMs = retryAfterMs;
  }
}

function parseRetryAfter(headers) {
  const raw = headers?.get?.('retry-after');
  if (!raw) return 0;
  const secs = Number(raw);
  if (Number.isFinite(secs) && secs > 0) return secs * 1000;
  const at = Date.parse(raw);
  return Number.isFinite(at) ? Math.max(0, at - Date.now()) : 0;
}

function formatHttpError(status, rawText, headers) {
  let detail = '';
  try {
    const parsed = JSON.parse(rawText);
    detail = parsed?.error?.message || parsed?.message || parsed?.error?.type || '';
  } catch {
    detail = String(rawText || '').slice(0, 140);
  }
  if (status === 401 || status === 403) {
    return new ApiError(`密钥无效或无权限（HTTP ${status}）${detail ? `：${detail}` : ''}`, { status });
  }
  if (status === 429) {
    return new ApiError(`请求触发限流或额度不足（HTTP 429）${detail ? `：${detail}` : ''}`, {
      status,
      isRateLimit: true,
      retryAfterMs: parseRetryAfter(headers)
    });
  }
  return new ApiError(`接口返回错误（HTTP ${status}）${detail ? `：${detail}` : ''}`, { status });
}

/**
 * Strip optional `<think>...</think>` reasoning blocks during streaming without
 * buffering normal translated output.
 */
export class ThinkStripper {
  constructor() {
    this.inThink = false;
    this.buffer = '';
    this.started = false;
  }

  push(chunk) {
    if (!chunk) return '';
    this.buffer += chunk;
    let out = '';

    while (this.buffer.length > 0) {
      if (this.inThink) {
        const closeIdx = this.buffer.search(/<\/think>/i);
        if (closeIdx === -1) {
          // Keep tail in case `</think>` spans chunks.
          if (this.buffer.length > 10) this.buffer = this.buffer.slice(-10);
          break;
        }
        this.buffer = this.buffer.slice(closeIdx + 8);
        this.inThink = false;
        continue;
      }

      if (!this.started) {
        const trimmedStart = this.buffer.replace(/^\s+/, '');
        if (!trimmedStart) break;
        if ('<think>'.startsWith(trimmedStart.toLowerCase())) {
          // Wait for complete `<think>` prefix if still ambiguous.
          if (trimmedStart.length < 7) break;
        }
        const openMatch = /^\s*<think\b[^>]*>/i.exec(this.buffer);
        if (openMatch) {
          this.buffer = this.buffer.slice(openMatch[0].length);
          this.inThink = true;
          continue;
        }
        this.started = true;
      }

      out += this.buffer;
      this.buffer = '';
    }

    return out;
  }

  flush() {
    if (this.inThink) {
      this.buffer = '';
      return '';
    }
    const rest = this.buffer;
    this.buffer = '';
    return rest;
  }
}

/**
 * Incremental parser for multi-segment batches marked with `<<<idx>>> ... <<</idx>>>`.
 * Streams per-segment deltas immediately while holding back only short partial marker prefixes.
 */
export class StreamSegmentParser {
  constructor(count, { onDelta, onDone } = {}) {
    this.count = count;
    this.onDelta = onDelta;
    this.onDone = onDone;
    this.raw = '';
    this.buffer = '';
    this.currentIdx = -1;
    this.segments = new Array(count).fill('');
    this.completed = new Array(count).fill(false);
  }

  push(chunk) {
    if (!chunk) return;
    this.raw += chunk;
    if (this.count === 1) {
      this.segments[0] += chunk;
      this.onDelta?.(0, this.segments[0]);
      return;
    }
    this.buffer += chunk;
    this.consume();
  }

  consume() {
    const TAG_RE = /<<<\s*(\/?)\s*(\d+)\s*>>>/;
    while (this.buffer.length > 0) {
      const match = TAG_RE.exec(this.buffer);
      if (!match) {
        // Hold back trailing `<` sequence that could become `<<<0>>>` or `<<</0>>>`.
        const safeCut = this.safePrefixLength(this.buffer);
        if (safeCut > 0 && this.currentIdx >= 0 && this.currentIdx < this.count) {
          const piece = this.buffer.slice(0, safeCut);
          this.buffer = this.buffer.slice(safeCut);
          this.appendToCurrent(piece);
        } else if (safeCut > 0 && this.currentIdx === -1) {
          // Ignore stray preamble before first <<<0>>> tag.
          this.buffer = this.buffer.slice(safeCut);
        }
        break;
      }

      const before = this.buffer.slice(0, match.index);
      if (before && this.currentIdx >= 0 && this.currentIdx < this.count) {
        this.appendToCurrent(before);
      }
      this.buffer = this.buffer.slice(match.index + match[0].length);

      const isClose = match[1] === '/';
      const idx = Number(match[2]);
      if (!Number.isInteger(idx) || idx < 0 || idx >= this.count) continue;

      if (isClose) {
        if (this.currentIdx === idx) {
          this.finishSegment(idx);
          this.currentIdx = -1;
        }
      } else {
        if (this.currentIdx !== -1 && this.currentIdx !== idx) {
          this.finishSegment(this.currentIdx);
        }
        this.currentIdx = idx;
        // Trim one leading newline immediately following `<<<idx>>>`.
        if (this.buffer.startsWith('\r\n')) this.buffer = this.buffer.slice(2);
        else if (this.buffer.startsWith('\n')) this.buffer = this.buffer.slice(1);
      }
    }
  }

  safePrefixLength(text) {
    const match = /<{1,3}\s*\/?\s*\d*\s*>{0,2}$/.exec(text);
    return match ? match.index : text.length;
  }

  appendToCurrent(piece) {
    const idx = this.currentIdx;
    this.segments[idx] += piece;
    const cleaned = this.segments[idx].replace(/^\n+/, '');
    if (cleaned) this.onDelta?.(idx, cleaned);
  }

  finishSegment(idx) {
    if (this.completed[idx]) return;
    const cleaned = this.segments[idx].trim();
    this.segments[idx] = cleaned;
    if (cleaned) {
      this.completed[idx] = true;
      this.onDone?.(idx, cleaned);
    }
  }

  finish() {
    if (this.count === 1) {
      const cleaned = cleanSingleOutput(this.segments[0]);
      this.segments[0] = cleaned;
      if (cleaned) {
        this.completed[0] = true;
        this.onDone?.(0, cleaned);
      }
      return this.segments;
    }
    if (this.buffer && this.currentIdx >= 0 && this.currentIdx < this.count) {
      this.appendToCurrent(this.buffer);
    }
    this.buffer = '';
    if (this.currentIdx >= 0 && this.currentIdx < this.count) {
      this.finishSegment(this.currentIdx);
      this.currentIdx = -1;
    }
    for (let i = 0; i < this.count; i += 1) {
      this.segments[i] = this.segments[i].trim();
    }
    return this.segments;
  }
}

export function cleanSingleOutput(raw) {
  return String(raw || '')
    .replace(/^\s*<think\b[^>]*>[\s\S]*?<\/think>\s*/i, '')
    .replace(/^\s*<<<\s*0\s*>>>\s*/, '')
    .replace(/\s*<<<\s*\/\s*0\s*>>>\s*$/, '')
    .trim();
}

export function buildMessages({ texts, source, target, promptTemplate }) {
  const basePrompt = String(promptTemplate || '').trim() || DEFAULT_PROMPT;
  const systemContent = basePrompt
    .replaceAll('{{target}}', targetLabel(target))
    .replaceAll('{{source}}', source && source !== 'auto' ? targetLabel(source) : 'auto-detected language');

  if (texts.length === 1) {
    return {
      system: systemContent,
      user: texts[0]
    };
  }

  const batchInstruction =
    `Translate each of the following ${texts.length} blocks separately. ` +
    `Wrap each translated block in exact tags <<<index>>> and <<</index>>> (from 0 to ${texts.length - 1}). ` +
    `Do not merge or skip any block.`;
  const body = texts.map((text, idx) => `<<<${idx}>>>\n${text}\n<<</${idx}>>>`).join('\n\n');
  return {
    system: `${systemContent}\n\n${batchInstruction}`,
    user: body
  };
}

/**
 * Parse an SSE HTTP Response body, forwarding text deltas per chunk.
 */
export async function readSseResponse(response, protocol, onTextDelta) {
  if (!response.body) {
    throw new ApiError('接口未返回流式响应体');
  }
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  const stripper = new ThinkStripper();
  let buffer = '';
  let emitted = false;

  const handlePayload = jsonText => {
    if (!jsonText || jsonText === '[DONE]') return;
    let event;
    try {
      event = JSON.parse(jsonText);
    } catch {
      return;
    }

    if (event?.error) {
      const msg = event.error?.message || event.message || '流式接口返回错误';
      throw new ApiError(msg);
    }
    if (event?.type === 'response.failed') {
      const msg = event.response?.error?.message || 'Responses API 返回失败';
      throw new ApiError(msg);
    }

    let delta = '';
    if (protocol === 'responses') {
      if (event?.type === 'response.output_text.delta' && typeof event.delta === 'string') {
        delta = event.delta;
      }
    } else {
      const choiceDelta = event?.choices?.[0]?.delta?.content;
      if (typeof choiceDelta === 'string') {
        delta = choiceDelta;
      } else if (typeof event?.choices?.[0]?.message?.content === 'string' && !emitted) {
        // Fallback if a proxy returns a non-stream JSON object on stream:true.
        delta = event.choices[0].message.content;
      }
    }

    if (delta) {
      const cleanDelta = stripper.push(delta);
      if (cleanDelta) {
        emitted = true;
        onTextDelta(cleanDelta);
      }
    }
  };

  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true }).replace(/\r\n/g, '\n');

    let sep;
    while ((sep = buffer.indexOf('\n\n')) !== -1) {
      const frame = buffer.slice(0, sep);
      buffer = buffer.slice(sep + 2);
      const dataLines = frame
        .split('\n')
        .filter(line => line.startsWith('data:'))
        .map(line => line.slice(5).trimStart());
      if (dataLines.length) {
        handlePayload(dataLines.join('\n').trim());
      }
    }
  }

  buffer += decoder.decode().replace(/\r\n/g, '\n');
  if (buffer.trim()) {
    const trimmed = buffer.trim();
    if (trimmed.startsWith('{')) {
      handlePayload(trimmed);
    } else {
      const dataLines = trimmed
        .split('\n')
        .filter(line => line.startsWith('data:'))
        .map(line => line.slice(5).trimStart());
      if (dataLines.length) {
        handlePayload(dataLines.join('\n').trim());
      }
    }
  }

  const tail = stripper.flush();
  if (tail) {
    emitted = true;
    onTextDelta(tail);
  }
  if (!emitted) {
    throw new ApiError('模型未返回任何译文内容');
  }
}

export function buildLookupMessages({ text, contextText = '', target, isWordLookup = false, promptTemplate }) {
  if (!isWordLookup) {
    return buildMessages({ texts: [text], source: 'auto', target, promptTemplate });
  }
  const system = [
    `You are a concise bilingual dictionary. Explain the selected word or phrase in ${targetLabel(target)}.`,
    'Output plain text using these compact sections:',
    '读音/词性：...',
    '语境释义：...',
    '常见义项：...（最多3条）',
    '搭配/例句：1句简短双语例句',
    'Keep the whole answer crisp and under 120 words.'
  ].join('\n');
  const user = contextText
    ? `Selected: "${text}"\nContext: "${contextText}"`
    : `Selected: "${text}"`;
  return { system, user };
}

async function callSingleStream({ engine, texts, source, target, settings, signal, onDelta, onDone, customMessages = null }) {
  const base = trimSlash(engine.baseUrl);
  if (!base) throw new ApiError('请先填写接口地址（Base URL）');
  const apiKey = String(engine.apiKey || '').trim();
  const isLocal = /^https?:\/\/(127\.0\.0\.1|localhost)(:\d+)?\b/i.test(base);
  if (!apiKey && !isLocal) throw new ApiError('请先填写 API Key');

  const protocol = engine.protocol === 'responses' ? 'responses' : 'chat';
  const endpoint = protocol === 'responses' ? `${base}/responses` : `${base}/chat/completions`;
  const { system, user } = customMessages || buildMessages({
    texts,
    source,
    target,
    promptTemplate: settings.ai?.prompt
  });

  const payload = protocol === 'responses'
    ? {
        model: engine.model || 'gpt-4o-mini',
        instructions: system,
        input: [{ role: 'user', content: user }],
        stream: true
      }
    : {
        model: engine.model || 'gpt-4o-mini',
        temperature: Number(settings.ai?.temperature ?? 0.2),
        stream: true,
        messages: [
          { role: 'system', content: system },
          { role: 'user', content: user }
        ]
      };

  if (protocol === 'responses' && settings.performance?.reasoningEffort && settings.performance.reasoningEffort !== 'none') {
    payload.reasoning = { effort: settings.performance.reasoningEffort };
  }

  const headers = { 'Content-Type': 'application/json' };
  if (apiKey) headers.Authorization = `Bearer ${apiKey}`;

  const timeoutMs = settings.performance?.requestTimeoutMs || 45000;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new DOMException('Timeout', 'TimeoutError')), timeoutMs);
  const onParentAbort = () => controller.abort(signal.reason);
  if (signal) {
    if (signal.aborted) {
      clearTimeout(timer);
      throw new DOMException('Aborted', 'AbortError');
    }
    signal.addEventListener('abort', onParentAbort, { once: true });
  }

  try {
    let response;
    try {
      response = await fetch(endpoint, {
        method: 'POST',
        headers,
        body: JSON.stringify(payload),
        signal: controller.signal
      });
    } catch (error) {
      if (error?.name === 'AbortError' || controller.signal.aborted) {
        if (controller.signal.reason?.name === 'TimeoutError') {
          throw new ApiError('翻译请求超时，请检查网络或适当调大超时时间');
        }
        throw error;
      }
      throw new ApiError('无法连接翻译服务，请检查接口地址、本地服务或跨域设置');
    }

    if (!response.ok) {
      const raw = await response.text().catch(() => '');
      throw formatHttpError(response.status, raw, response.headers);
    }

    const parser = new StreamSegmentParser(texts.length, { onDelta, onDone });
    await readSseResponse(response, protocol, delta => parser.push(delta));
    return parser.finish();
  } finally {
    clearTimeout(timer);
    if (signal) signal.removeEventListener('abort', onParentAbort);
  }
}

async function scheduleWithRetry(scheduler, fn, { priority = 0, signal = null, maxRetries = 3 } = {}) {
  let attempt = 0;
  for (;;) {
    try {
      return await scheduler.schedule(fn, { priority, signal });
    } catch (error) {
      if (signal?.aborted || error?.name === 'AbortError') throw error;
      const is429 = Boolean(error?.isRateLimit || error?.status === 429);
      if (!is429 || attempt >= maxRetries) throw error;
      attempt += 1;
      // Re-queue slightly higher priority so partially waiting batches finish cleanly after cooldown.
      priority += 5;
    }
  }
}

/**
 * Translate a batch with SSE streaming, 429 cooldown retries, and partial-failure repair.
 * Unlike legacy implementations, valid segments are never discarded when one slot misses.
 */
export async function translateBatchStream({
  engine,
  texts,
  source,
  target,
  settings,
  scheduler,
  signal,
  priority = 0,
  onDelta,
  onDone
}) {
  if (!texts.length) return [];
  const maxRetries = Math.max(0, Math.min(5, Number(settings.performance?.maxRetries429 ?? 3)));

  const results = await scheduleWithRetry(
    scheduler,
    () => callSingleStream({ engine, texts, source, target, settings, signal, onDelta, onDone }),
    { priority, signal, maxRetries }
  );

  if (texts.length === 1) return results;

  // Repair only missing/empty slots concurrently instead of discarding the whole batch.
  const missing = [];
  for (let i = 0; i < texts.length; i += 1) {
    if (!String(results[i] || '').trim()) missing.push(i);
  }
  if (!missing.length) return results;

  await Promise.all(
    missing.map(idx =>
      scheduleWithRetry(
        scheduler,
        () =>
          callSingleStream({
            engine,
            texts: [texts[idx]],
            source,
            target,
            settings,
            signal,
            onDelta: (_subIdx, val) => onDelta?.(idx, val),
            onDone: (_subIdx, val) => {
              results[idx] = val;
              onDone?.(idx, val);
            }
          }),
        { priority: priority + 10, signal, maxRetries }
      )
    )
  );

  return results;
}

/**
 * Stream a selection lookup (dictionary word lookup with context, or sentence translation).
 */
export async function lookupSelectionStream({
  engine,
  text,
  contextText = '',
  target,
  isWordLookup = false,
  settings,
  scheduler,
  signal,
  onDelta,
  onDone
}) {
  const maxRetries = Math.max(0, Math.min(5, Number(settings.performance?.maxRetries429 ?? 3)));
  const customMessages = buildLookupMessages({
    text,
    contextText,
    target,
    isWordLookup,
    promptTemplate: settings.ai?.prompt
  });
  const results = await scheduleWithRetry(
    scheduler,
    () =>
      callSingleStream({
        engine,
        texts: [text],
        source: 'auto',
        target,
        settings,
        signal,
        customMessages,
        onDelta: (_idx, val) => onDelta?.(val),
        onDone: (_idx, val) => onDone?.(val)
      }),
    { priority: 9000, signal, maxRetries }
  );
  return results[0] || '';
}

export async function testEngineConnection({ engine, target = 'zh-CN', settings }) {
  const results = await callSingleStream({
    engine,
    texts: ['Hello, world!'],
    source: 'auto',
    target,
    settings: {
      ...settings,
      ai: {
        prompt: `Translate into ${targetLabel(target)}. Output only the translation.`,
        temperature: settings.ai?.temperature ?? 0.2
      },
      performance: {
        ...(settings.performance || {}),
        requestTimeoutMs: 20000
      }
    }
  });
  return results[0] || '';
}

export async function detectModels({ engine }) {
  const base = trimSlash(engine.baseUrl);
  if (!base) throw new ApiError('请先填写接口地址');
  const apiKey = String(engine.apiKey || '').trim();
  const headers = {};
  if (apiKey) headers.Authorization = `Bearer ${apiKey}`;

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 15000);
  try {
    const res = await fetch(`${base}/models`, { headers, signal: controller.signal });
    if (!res.ok) {
      const raw = await res.text().catch(() => '');
      throw formatHttpError(res.status, raw, res.headers);
    }
    const data = await res.json();
    const list = Array.isArray(data?.data) ? data.data : Array.isArray(data?.models) ? data.models : Array.isArray(data) ? data : [];
    const models = [...new Set(list.map(row => (typeof row === 'string' ? row : row?.id || row?.name || '')).filter(Boolean))];
    if (!models.length) throw new ApiError('该接口未返回可用模型列表');
    return models;
  } catch (error) {
    if (error instanceof ApiError) throw error;
    if (error?.name === 'AbortError') throw new ApiError('获取模型列表超时');
    throw new ApiError('无法连接模型接口，请检查地址与网络');
  } finally {
    clearTimeout(timer);
  }
}

/** Sync declarativeNetRequest User-Agent rule for relay APIs that require a CLI/client UA. */
export async function syncRelayUaRule(settings) {
  const dnr = globalThis.chrome?.declarativeNetRequest;
  if (typeof dnr?.updateDynamicRules !== 'function' || !globalThis.chrome?.runtime?.id) return false;

  const engine = settings?.engines?.[settings?.activeEngine];
  const shouldEnable = Boolean(engine?.rewriteUa && engine?.baseUrl);
  if (!shouldEnable) {
    await dnr.updateDynamicRules({ removeRuleIds: [RELAY_UA_RULE_ID], addRules: [] }).catch(() => {});
    return true;
  }

  let host = '';
  try {
    host = new URL(engine.baseUrl).hostname;
  } catch {
    return false;
  }
  if (!host) return false;

  const ua = String(engine.userAgent || DEFAULT_RELAY_UA).trim() || DEFAULT_RELAY_UA;
  try {
    await dnr.updateDynamicRules({
      removeRuleIds: [RELAY_UA_RULE_ID],
      addRules: [
        {
          id: RELAY_UA_RULE_ID,
          priority: 1,
          action: {
            type: 'modifyHeaders',
            requestHeaders: [{ header: 'User-Agent', operation: 'set', value: ua }]
          },
          condition: {
            urlFilter: `||${host}/`,
            resourceTypes: ['xmlhttprequest'],
            initiatorDomains: [globalThis.chrome.runtime.id]
          }
        }
      ]
    });
    return true;
  } catch {
    return false;
  }
}
