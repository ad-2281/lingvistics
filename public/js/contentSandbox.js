// public/js/contentSandbox.js
// Safe scoping and lifecycle management for ingested lesson/homework CSS & JS.

const activeScopes = new Map();

/**
 * Strips global CSS resets, rewrites :root/html/body to scopeSelector,
 * clamps extreme z-index values, and prefixes selectors with scopeSelector
 * so injected lesson/homework styles never leak into the app shell.
 *
 * @param {string} rawCss
 * @param {string} scopeSelector - e.g. '#lesson-content-mount' or '#exercise-card-123'
 * @returns {string}
 */
export function scopeCss(rawCss, scopeSelector) {
  if (!rawCss || !scopeSelector) return '';

  // Remove CSS comments first to simplify parsing
  let css = rawCss.replace(/\/\*[\s\S]*?\*\//g, '');
  // Drop @charset and @import directives
  css = css.replace(/@(?:charset|import)\b[^;]*;/gi, '');

  return scopeCssBlock(css, scopeSelector);
}

function scopeCssBlock(css, scopeSelector) {
  let out = '';
  let i = 0;
  const len = css.length;

  while (i < len) {
    // Skip whitespace
    while (i < len && /\s/.test(css[i])) {
      out += css[i++];
    }
    if (i >= len) break;

    // Read prelude up to '{'
    const braceStart = css.indexOf('{', i);
    if (braceStart === -1) break;

    const prelude = css.slice(i, braceStart).trim();

    // Find matching closing '}'
    let depth = 1;
    let j = braceStart + 1;
    while (j < len && depth > 0) {
      if (css[j] === '{') depth++;
      else if (css[j] === '}') depth--;
      j++;
    }
    const body = css.slice(braceStart + 1, j - 1);
    i = j;

    if (!prelude) continue;

    // Leave @keyframes / @font-face / @page bodies untouched
    if (/^@(?:-\w+-)?(?:keyframes|font-face|page)\b/i.test(prelude)) {
      out += `${prelude} { ${body} }\n`;
      continue;
    }

    // Recursively scope nested conditional at-rules (@media, @supports, @container)
    if (/^@(?:media|supports|container|layer)\b/i.test(prelude)) {
      out += `${prelude} {\n${scopeCssBlock(body, scopeSelector)}\n}\n`;
      continue;
    }

    // Transform declarations: clamp extreme z-index values below app shell header (z-40)
    let cleanedBody = body.replace(/z-index\s*:\s*(\d+)(\s*!important)?/gi, (_, num, imp) => {
      const val = parseInt(num, 10);
      return `z-index: ${val > 20 ? 15 : val}${imp || ''}`;
    });

    // Transform selectors
    const selectors = splitSelectors(prelude);

    // Adjust standalone sticky offset for special-character bars to sit cleanly below app tabs bar (48px)
    if (selectors.some(s => /\.(?:char-bar|char-keyboard)\b/.test(s))) {
      cleanedBody = cleanedBody.replace(/top\s*:\s*6\dpx/gi, 'top: 56px');
    }
    const scopedSelectors = [];

    for (const rawSel of selectors) {
      const sel = rawSel.trim();
      if (!sel) continue;

      if (sel === '*') {
        // Never allow universal margin/padding resets to wipe Tailwind utilities
        const safeDecls = cleanedBody
          .split(';')
          .map(d => d.trim())
          .filter(d => d && !/^(?:margin|padding)(?:-[a-z]+)?\s*:/i.test(d))
          .join('; ');
        if (safeDecls) {
          out += `${scopeSelector} * { ${safeDecls}; }\n`;
        }
        continue;
      }

      if (sel === ':root' || sel === 'html' || sel === 'body') {
        scopedSelectors.push(scopeSelector);
      } else if (/^body(?=[.#:\s>+~[])/i.test(sel)) {
        scopedSelectors.push(scopeSelector + sel.slice(4));
      } else if (/^html\s+body\b/i.test(sel)) {
        scopedSelectors.push(scopeSelector + sel.replace(/^html\s+body/i, ''));
      } else if (sel.startsWith(scopeSelector)) {
        scopedSelectors.push(sel);
      } else {
        scopedSelectors.push(`${scopeSelector} ${sel}`);
      }
    }

    if (scopedSelectors.length > 0) {
      out += `${scopedSelectors.join(', ')} { ${cleanedBody} }\n`;
    }
  }

  return out;
}

function splitSelectors(prelude) {
  const parts = [];
  let current = '';
  let parenDepth = 0;
  let bracketDepth = 0;

  for (let i = 0; i < prelude.length; i++) {
    const ch = prelude[i];
    if (ch === '(') parenDepth++;
    else if (ch === ')') parenDepth = Math.max(0, parenDepth - 1);
    else if (ch === '[') bracketDepth++;
    else if (ch === ']') bracketDepth = Math.max(0, bracketDepth - 1);
    else if (ch === ',' && parenDepth === 0 && bracketDepth === 0) {
      parts.push(current);
      current = '';
      continue;
    }
    current += ch;
  }
  if (current) parts.push(current);
  return parts;
}

/**
 * Extracts names of top-level `function foo(...)` declarations from JS source.
 * Respects string literals, template literals, regex literals, comments, and brace depth.
 */
function extractTopLevelFunctionNames(code) {
  const names = new Set();
  const len = code.length;
  let i = 0;
  let depth = 0;
  let lastNonWs = '';

  const isRegexAllowedAfter = (prev) => {
    if (!prev) return true;
    return '=([{:;,!?&|+-*~^%'.includes(prev);
  };

  while (i < len) {
    const ch = code[i];
    const next = code[i + 1];

    // Single-line comment
    if (ch === '/' && next === '/') {
      while (i < len && code[i] !== '\n') i++;
      continue;
    }
    // Block comment
    if (ch === '/' && next === '*') {
      i += 2;
      while (i < len && !(code[i] === '*' && code[i + 1] === '/')) i++;
      i += 2;
      continue;
    }
    // Regex literal (avoid misinterpreting quotes or braces inside /.../!)
    if (ch === '/' && isRegexAllowedAfter(lastNonWs)) {
      i++;
      let inClass = false;
      while (i < len) {
        const rc = code[i];
        if (rc === '\\') {
          i += 2;
          continue;
        }
        if (rc === '[') inClass = true;
        else if (rc === ']') inClass = false;
        else if (rc === '/' && !inClass) {
          i++;
          while (i < len && /[a-z]/i.test(code[i])) i++;
          break;
        } else if (rc === '\n') {
          break;
        }
        i++;
      }
      lastNonWs = 'a';
      continue;
    }
    // Single / double quoted string
    if (ch === "'" || ch === '"') {
      const quote = ch;
      i++;
      while (i < len && code[i] !== quote) {
        if (code[i] === '\\') i++;
        i++;
      }
      i++;
      lastNonWs = 'a';
      continue;
    }
    // Template literal
    if (ch === '`') {
      i++;
      while (i < len && code[i] !== '`') {
        if (code[i] === '\\') {
          i += 2;
          continue;
        }
        if (code[i] === '$' && code[i + 1] === '{') {
          i += 2;
          let tplDepth = 1;
          while (i < len && tplDepth > 0) {
            if (code[i] === '{') tplDepth++;
            else if (code[i] === '}') tplDepth--;
            i++;
          }
          continue;
        }
        i++;
      }
      i++;
      lastNonWs = 'a';
      continue;
    }

    if (ch === '{') {
      depth++;
      lastNonWs = ch;
      i++;
      continue;
    }
    if (ch === '}') {
      depth = Math.max(0, depth - 1);
      lastNonWs = ch;
      i++;
      continue;
    }

    if (depth === 0 && (code.startsWith('function', i) || code.startsWith('async', i))) {
      const prev = i > 0 ? code[i - 1] : '\n';
      if (!/[a-zA-Z0-9_$]/.test(prev)) {
        const rest = code.slice(i);
        const match = rest.match(/^(?:async\s+)?function\s+([a-zA-Z_$][a-zA-Z0-9_$]*)\s*\(/);
        if (match) {
          names.add(match[1]);
          i += match[0].length;
          lastNonWs = '(';
          continue;
        }
      }
    }

    if (!/\s/.test(ch)) {
      lastNonWs = ch;
    }
    i++;
  }

  return Array.from(names);
}

/**
 * Cleans up timers, event listeners, and exported globals for a given scopeId.
 */
export function cleanupScopedScript(scopeId) {
  const scope = activeScopes.get(scopeId);
  if (!scope) return;

  scope.intervals.forEach(id => window.clearInterval(id));
  scope.timeouts.forEach(id => window.clearTimeout(id));
  scope.docListeners.forEach(([type, handler, opts]) => document.removeEventListener(type, handler, opts));
  scope.winListeners.forEach(([type, handler, opts]) => window.removeEventListener(type, handler, opts));
  scope.exportedNames.forEach(name => {
    try {
      delete globalThis[name];
    } catch {
      globalThis[name] = undefined;
    }
  });

  activeScopes.delete(scopeId);
}

/**
 * Cleans up all active scopes matching a prefix (e.g., 'homework-').
 */
export function cleanupScopesByPrefix(prefix) {
  for (const key of Array.from(activeScopes.keys())) {
    if (key.startsWith(prefix)) {
      cleanupScopedScript(key);
    }
  }
}

/**
 * Executes author-supplied JS inside an isolated function scope (so top-level
 * const/let declarations never collide on re-render), while:
 *  - Exposing top-level `function` declarations on `window` for inline onclick/onfocus handlers.
 *  - Pre-exporting hoisted functions so shims wrapping `window.gradeHomework` work seamlessly.
 *  - Firing `DOMContentLoaded` listeners immediately when the document is already loaded.
 *  - Tracking intervals, timeouts, and document/window listeners for clean teardown.
 */
export function executeScopedScript(rawJs, { scopeId = 'lesson', onSwitchToHomework = null } = {}) {
  cleanupScopedScript(scopeId);
  if (!rawJs || !rawJs.trim()) return;

  const scope = {
    intervals: new Set(),
    timeouts: new Set(),
    docListeners: [],
    winListeners: [],
    exportedNames: new Set()
  };
  activeScopes.set(scopeId, scope);

  const domReadyCallbacks = [];

  const trackedSetInterval = (fn, delay, ...args) => {
    const id = window.setInterval(fn, delay, ...args);
    scope.intervals.add(id);
    return id;
  };
  const trackedClearInterval = (id) => {
    scope.intervals.delete(id);
    window.clearInterval(id);
  };
  const trackedSetTimeout = (fn, delay, ...args) => {
    const id = window.setTimeout((...cbArgs) => {
      scope.timeouts.delete(id);
      if (typeof fn === 'function') fn(...cbArgs);
    }, delay, ...args);
    scope.timeouts.add(id);
    return id;
  };
  const trackedClearTimeout = (id) => {
    scope.timeouts.delete(id);
    window.clearTimeout(id);
  };

  const docProxy = new Proxy(document, {
    get(target, prop) {
      if (prop === 'addEventListener') {
        return (type, handler, opts) => {
          if (type === 'DOMContentLoaded' && document.readyState !== 'loading') {
            domReadyCallbacks.push(handler);
            return;
          }
          scope.docListeners.push([type, handler, opts]);
          target.addEventListener(type, handler, opts);
        };
      }
      if (prop === 'removeEventListener') {
        return (type, handler, opts) => target.removeEventListener(type, handler, opts);
      }
      const val = Reflect.get(target, prop, target);
      return typeof val === 'function' ? val.bind(target) : val;
    }
  });

  const winProxy = new Proxy(window, {
    get(target, prop) {
      if (prop === 'addEventListener') {
        return (type, handler, opts) => {
          if (type === 'DOMContentLoaded' && document.readyState !== 'loading') {
            domReadyCallbacks.push(handler);
            return;
          }
          scope.winListeners.push([type, handler, opts]);
          target.addEventListener(type, handler, opts);
        };
      }
      if (prop === 'removeEventListener') {
        return (type, handler, opts) => target.removeEventListener(type, handler, opts);
      }
      if (prop === 'setInterval') return trackedSetInterval;
      if (prop === 'clearInterval') return trackedClearInterval;
      if (prop === 'setTimeout') return trackedSetTimeout;
      if (prop === 'clearTimeout') return trackedClearTimeout;
      if (prop === 'scrollTo') {
        return (...args) => {
          const scrollEl = document.getElementById('main-content-scroll');
          if (scrollEl && typeof scrollEl.scrollTo === 'function') {
            scrollEl.scrollTo(...args);
          } else {
            target.scrollTo(...args);
          }
        };
      }
      const val = Reflect.get(target, prop);
      if (typeof val === 'function' && !scope.exportedNames.has(String(prop))) {
        return val.bind(target);
      }
      return val;
    },
    set(target, prop, value) {
      if (typeof prop === 'string') {
        scope.exportedNames.add(prop);
      }
      target[prop] = value;
      return true;
    }
  });

  const fnNames = extractTopLevelFunctionNames(rawJs);
  const preExports = fnNames
    .map(name => `if (typeof ${name} === 'function') { __exportFn(${JSON.stringify(name)}, ${name}); }`)
    .join('\n');

  const exportFn = (name, fn) => {
    scope.exportedNames.add(name);
    globalThis[name] = fn;
  };

  try {
    const wrapped = new Function(
      'window',
      'document',
      'setInterval',
      'clearInterval',
      'setTimeout',
      'clearTimeout',
      '__exportFn',
      `${preExports}\n${rawJs}`
    );

    wrapped(
      winProxy,
      docProxy,
      trackedSetInterval,
      trackedClearInterval,
      trackedSetTimeout,
      trackedClearTimeout,
      exportFn
    );

    // Run queued DOMContentLoaded callbacks immediately since SPA content is already mounted
    for (const cb of domReadyCallbacks) {
      try {
        cb(new Event('DOMContentLoaded'));
      } catch (err) {
        console.warn(`[contentSandbox:${scopeId}] DOMContentLoaded callback error:`, err);
      }
    }

    // Hook lesson's internal "switchMainView('homework')" button to the app's Homework tab
    if (typeof onSwitchToHomework === 'function' && typeof globalThis.switchMainView === 'function') {
      const originalSwitch = globalThis.switchMainView;
      exportFn('switchMainView', (view) => {
        if (view === 'homework') {
          onSwitchToHomework();
          return;
        }
        originalSwitch(view);
      });
    }
  } catch (err) {
    console.error(`[contentSandbox:${scopeId}] Script execution error:`, err);
  }
}

// Patterns matching HTML comments previously leaked as bare text nodes by older ingest runs
const LEAKED_COMMENT_PATTERNS = [
  /^Header$/i,
  /^TEACHER NOTE\b/i,
  /^Section \d+:/i,
  /^Morpheme Splitter\b/i,
  /^Interactive Widget:/i,
  /^Show\/Hide Solution Button\b/i,
  /^Virtual Character Helper Keyboard$/i,
  /^Question \d+:/i,
  /^BAREMUL\b/i,
  /^ETAPA \d+:/i,
  /^PASUL \d+\b/i,
  /^TASTATURĂ VIRTUALĂ\b/i,
  /^EXERCIȚIUL \d+\b/i,
  /^BUTOANE DE ACȚIUNE\b/i
];

/**
 * Removes real HTML comment nodes and bare leaked comment text nodes produced by
 * earlier ingest_content.py runs (safe until content is re-ingested).
 */
export function removeLeakedCommentNodes(rootEl) {
  if (!rootEl) return;

  // 1. Remove actual Comment nodes recursively
  const commentWalker = document.createTreeWalker(rootEl, NodeFilter.SHOW_COMMENT);
  const comments = [];
  while (commentWalker.nextNode()) {
    comments.push(commentWalker.currentNode);
  }
  comments.forEach(c => c.parentNode && c.parentNode.removeChild(c));

  // 2. Remove bare text nodes directly inside structural containers that match leaked comments
  const containers = [rootEl, ...rootEl.querySelectorAll('div, section, main')];
  for (const el of containers) {
    const hasBlockChildren = Array.from(el.children).some(c =>
      ['DIV', 'SECTION', 'MAIN', 'NAV', 'TABLE', 'HEADER', 'FOOTER', 'FORM', 'P', 'H1', 'H2', 'H3', 'H4', 'LABEL', 'BUTTON'].includes(c.tagName)
    );
    if (!hasBlockChildren) continue;

    for (const child of Array.from(el.childNodes)) {
      if (child.nodeType !== Node.TEXT_NODE) continue;
      const text = child.textContent.trim();
      if (!text) continue;
      if (LEAKED_COMMENT_PATTERNS.some(re => re.test(text))) {
        child.parentNode.removeChild(child);
      }
    }
  }
}

/**
 * Removes a dedicated <style> tag by id if present.
 */
export function clearStyleTag(id) {
  const el = document.getElementById(id);
  if (el) el.remove();
}
