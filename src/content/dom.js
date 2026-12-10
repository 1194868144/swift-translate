(() => {
  'use strict';

  const MARK = 'data-swift-translate';
  const SKIP_SELECTOR =
    'script,style,noscript,textarea,input,select,option,button,pre,svg,canvas,math,[contenteditable="true"],[data-swift-translate]';
  const BLOCK_SELECTOR = 'p,li,h1,h2,h3,h4,h5,h6,blockquote,figcaption,td,th,dd,dt';
  const ATOMIC_INLINE_TAGS = new Set(['CODE', 'KBD', 'VAR', 'SAMP']);
  const VOID_INLINE_TAGS = new Set(['BR', 'WBR', 'IMG']);
  const WRAP_INLINE_TAGS = new Set([
    'A', 'STRONG', 'B', 'EM', 'I', 'U', 'S', 'MARK', 'SMALL', 'SUP', 'SUB', 'SPAN', 'ABBR', 'TIME', 'CITE', 'Q'
  ]);

  const cleanText = text => String(text || '').replace(/\s+/g, ' ').trim();

  /** Filter out pure numbers, URLs, handles, timestamps, and tiny punctuation tokens. */
  function isTranslatableText(raw) {
    const text = cleanText(raw);
    if (text.length < 2) return false;
    // Must contain at least two letter characters (Latin, CJK, Cyrillic, Kana, Hangul, Arabic, etc.)
    const letters = text.match(/\p{L}/gu);
    if (!letters || letters.length < 2) return false;
    // Skip bare URLs or email addresses
    if (/^(https?:\/\/\S+|www\.\S+|[\w.+-]+@[\w-]+\.[\w.-]+)$/i.test(text)) return false;
    // Skip pure @mentions or #tags without prose
    if (/^([@#][\w.-]+\s*)+$/.test(text)) return false;
    return true;
  }

  function contentRoots(host = '') {
    const siteMap = {
      'github.com': ['article.markdown-body', '.js-comment-body', '.markdown-body'],
      'reddit.com': ['[data-testid="post-content"]', 'shreddit-post', 'shreddit-comment', '[data-testid="comment"]'],
      'news.ycombinator.com': ['.titleline', '.commtext'],
      'medium.com': ['article'],
      'substack.com': ['article', '.post-content']
    };
    const domain = Object.keys(siteMap).find(d => host === d || host.endsWith(`.${d}`));
    const selectors = domain ? siteMap[domain] : ['article', 'main', '[role="main"]'];
    const roots = [];
    for (const sel of selectors) {
      for (const node of document.querySelectorAll(sel)) {
        if (!roots.some(existing => existing.contains(node))) roots.push(node);
      }
    }
    return roots.length ? roots : [document.body].filter(Boolean);
  }

  function isBlockCandidate(el) {
    if (!el || el.nodeType !== 1) return false;
    if (el.closest(SKIP_SELECTOR)) return false;
    if (el.hasAttribute(MARK) || el.querySelector(`[${MARK}]`)) return false;
    if (el.nextElementSibling?.hasAttribute?.(MARK)) return false;
    if (el.querySelector('p,li,blockquote,h1,h2,h3,h4,h5,h6')) return false;
    if (typeof el.getClientRects === 'function' && !el.getClientRects().length && el.offsetParent === null) {
      return false;
    }
    return isTranslatableText(el.innerText || el.textContent);
  }

  function collectTranslatableBlocks(root) {
    if (!root) return [];
    const self = root.nodeType === 1 && root.matches?.(BLOCK_SELECTOR) ? [root] : [];
    const semantic = [...self, ...root.querySelectorAll(BLOCK_SELECTOR)].filter(isBlockCandidate);

    // Fallback for SPA div/span card layouts not wrapped in semantic tags.
    const soup = [...root.querySelectorAll('div,span')].filter(el => {
      if (el.children.length > 3) return false;
      if (el.closest(SKIP_SELECTOR) || el.closest(BLOCK_SELECTOR)) return false;
      if (el.firstElementChild && el.querySelector(BLOCK_SELECTOR)) return false;
      return isTranslatableText(el.textContent) && cleanText(el.textContent).length >= 20;
    });
    const soupSet = new Set(soup);
    const leafSoup = soup.filter(el => !Array.from(el.children).some(child => soupSet.has(child)));
    return semantic.concat(leafSoup);
  }

  /**
   * Serialize an element's content into a single translation string with
   * inline placeholders (`[[t0]]...[[/t0]]`, `[[c0]]`, `[[v0]]`).
   * Keeps the entire paragraph intact for better LLM accuracy and zero fragment retries.
   */
  function serializeElement(el) {
    const tagMap = new Map();
    let seq = 0;

    function walk(node) {
      if (!node) return '';
      if (node.nodeType === 3) {
        return String(node.nodeValue || '').replace(/\s+/g, ' ');
      }
      if (node.nodeType !== 1) return '';

      const tag = node.tagName?.toUpperCase() || '';
      if (node.hasAttribute?.(MARK)) return '';

      if (VOID_INLINE_TAGS.has(tag)) {
        const id = `v${seq++}`;
        tagMap.set(id, { kind: 'void', node: node.cloneNode(false) });
        return `[[${id}]]`;
      }

      if (ATOMIC_INLINE_TAGS.has(tag)) {
        const id = `c${seq++}`;
        tagMap.set(id, { kind: 'atomic', node: node.cloneNode(true) });
        return `[[${id}]]`;
      }

      const inner = Array.from(node.childNodes).map(walk).join('');
      if (!inner) return '';

      if (WRAP_INLINE_TAGS.has(tag)) {
        // Plain unstyled <span> without special attributes doesn't need a placeholder wrapper.
        const hasUsefulAttrs = tag !== 'SPAN' || node.attributes.length > 0;
        if (!hasUsefulAttrs) return inner;
        const id = `t${seq++}`;
        tagMap.set(id, { kind: 'wrap', node: node.cloneNode(false) });
        return `[[${id}]]${inner}[[/${id}]]`;
      }

      return inner;
    }

    const serialized = cleanText(walk(el));
    return { text: serialized, tagMap };
  }

  /**
   * Reconstruct a DocumentFragment from translated text + tagMap.
   * Gracefully handles minor LLM whitespace drift or unclosed tags.
   */
  function restoreTranslation(translatedText, tagMap, doc = globalThis.document) {
    const frag = doc.createDocumentFragment();
    const input = String(translatedText || '');
    if (!tagMap || !tagMap.size) {
      frag.appendChild(doc.createTextNode(input));
      return frag;
    }

    const TOKEN_RE = /\[\[\s*(\/?)\s*([tcv]\d+)\s*\]\]/gi;
    const stack = [{ container: frag, id: null }];
    let cursor = 0;
    let match;

    const appendText = text => {
      if (!text) return;
      stack[stack.length - 1].container.appendChild(doc.createTextNode(text));
    };

    while ((match = TOKEN_RE.exec(input)) !== null) {
      if (match.index > cursor) {
        appendText(input.slice(cursor, match.index));
      }
      cursor = match.index + match[0].length;

      const isClose = match[1] === '/';
      const id = match[2].toLowerCase();
      const entry = tagMap.get(id);

      if (!entry) {
        // Unknown token: omit raw marker instead of leaking `[[...]]`.
        continue;
      }

      if (entry.kind === 'void' || entry.kind === 'atomic') {
        if (!isClose) {
          stack[stack.length - 1].container.appendChild(entry.node.cloneNode(true));
        }
        continue;
      }

      if (entry.kind === 'wrap') {
        if (!isClose) {
          const clone = entry.node.cloneNode(false);
          stack[stack.length - 1].container.appendChild(clone);
          stack.push({ container: clone, id });
        } else {
          // Pop back to matching wrapper id if present in stack.
          for (let i = stack.length - 1; i >= 1; i -= 1) {
            if (stack[i].id === id) {
              stack.length = i;
              break;
            }
          }
        }
      }
    }

    if (cursor < input.length) {
      appendText(input.slice(cursor));
    }
    return frag;
  }

  /** Clean placeholder tokens during live SSE streaming preview so raw `[[t0]]` tags don't flash. */
  function renderStreamingPreview(partialText, tagMap) {
    return String(partialText || '')
      .replace(/\[\[\s*\/?\s*([tcv]\d+)\s*\]\]/gi, (_, rawId) => {
        const id = rawId.toLowerCase();
        const entry = tagMap?.get?.(id);
        if (entry?.kind === 'atomic') return entry.node.textContent || '';
        return '';
      })
      .replace(/\[\[[^\]]*$/, '');
  }

  const api = {
    MARK,
    SKIP_SELECTOR,
    BLOCK_SELECTOR,
    cleanText,
    isTranslatableText,
    contentRoots,
    isBlockCandidate,
    collectTranslatableBlocks,
    serializeElement,
    restoreTranslation,
    renderStreamingPreview
  };

  globalThis.__SwiftDom = api;
  if (typeof module !== 'undefined' && module.exports) {
    module.exports = api;
  }
})();
