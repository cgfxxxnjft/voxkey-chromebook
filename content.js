/**
 * VoxKey AI — Content Script
 * Renders an isolated Shadow DOM on-screen keyboard + live AI voice bar + self-learning accent fixer
 * on any webpage with zero CSS leaks, zero focus stealing, and 5-tier universal text injection.
 */
(() => {
  'use strict';
  if (window.__VOXKEY_LOADED__) return;
  window.__VOXKEY_LOADED__ = true;

  const Engine = window.VoxKeyEngine;

  // ==================== STATE ====================
  let settings = { ...Engine.DEFAULT_SETTINGS, hasGroqKey: false, hasDeepgramKey: false, resolvedEngine: 'browser' };
  let isOpen = false;
  let activeTab = 'keys'; // 'keys' | 'snippets' | 'history' | 'teach'
  let keyLayer = 'abc'; // 'abc' | 'sym'
  let shiftState = 0; // 0 = off, 1 = next char caps, 2 = caps lock
  let lastShiftTap = 0;

  let voiceState = 'idle'; // 'idle' | 'listening' | 'processing'
  let voiceEngineLabel = 'browser';
  let interimText = '';
  let lastDictatedText = '';
  let lastDictatedRaw = '';
  let lastSuggestions = [];
  let statusBanner = '';
  let statusBannerTimer = null;

  // Focus & Undo tracking
  let lastEditable = null;
  let savedRange = null;
  let currentTypedWord = '';

  // Dragging state for floating mode
  let floatPos = { x: null, y: null };
  let isDragging = false;
  let dragOffset = { x: 0, y: 0 };

  // Backspace hold repeat timer
  let bsTimer = null;
  let bsInterval = null;

  // DOM references inside Shadow DOM
  let hostEl = null;
  let shadow = null;
  let ui = {};

  // ==================== SAFE MESSAGING ====================
  function sendBg(msg) {
    return new Promise((resolve) => {
      try {
        chrome.runtime.sendMessage(msg, (resp) => {
          if (chrome.runtime.lastError) {
            resolve({ ok: false, error: chrome.runtime.lastError.message });
          } else {
            resolve(resp || { ok: false });
          }
        });
      } catch (e) {
        resolve({ ok: false, error: String(e) });
      }
    });
  }

  // ==================== FOCUS & EDITABLE TRACKING ====================
  function isEditableElement(el) {
    if (!el || el.nodeType !== 1) return false;
    if (el === hostEl || (hostEl && hostEl.contains(el))) return false;
    const tag = el.tagName;
    if (tag === 'TEXTAREA') return !el.disabled && !el.readOnly;
    if (tag === 'INPUT') {
      const t = (el.type || 'text').toLowerCase();
      const allowed = ['text', 'search', 'email', 'url', 'tel', 'number', 'password'];
      return allowed.includes(t) && !el.disabled && !el.readOnly;
    }
    if (el.isContentEditable) return true;
    if (el.getAttribute && el.getAttribute('role') === 'textbox') return true;
    return false;
  }

  function findDeepEditable(event) {
    const path = event.composedPath ? event.composedPath() : [event.target];
    for (const node of path) {
      if (isEditableElement(node)) return node;
    }
    return null;
  }

  function captureSelection() {
    const sel = window.getSelection();
    if (sel && sel.rangeCount > 0 && lastEditable && lastEditable.isContentEditable) {
      const range = sel.getRangeAt(0);
      if (lastEditable.contains(range.commonAncestorContainer)) {
        savedRange = range.cloneRange();
      }
    }
  }

  document.addEventListener('focusin', (e) => {
    const ed = findDeepEditable(e);
    if (ed) {
      lastEditable = ed;
      if (isOpen) {
        currentTypedWord = getWordBeforeCursor(ed);
        captureSelection();
        updateSuggestionsBar();
      } else if (settings.autoOpenOnFocus) {
        openKeyboard();
      }
    }
  }, true);

  document.addEventListener('selectionchange', () => {
    if (!isOpen) return;
    if (document.activeElement && isEditableElement(document.activeElement)) {
      lastEditable = document.activeElement;
      captureSelection();
    }
  }, true);

  function getActiveEditable() {
    if (document.activeElement && isEditableElement(document.activeElement)) {
      lastEditable = document.activeElement;
      return document.activeElement;
    }
    if (lastEditable && lastEditable.isConnected) {
      return lastEditable;
    }
    return null;
  }

  function getContextBeforeCursor() {
    const el = getActiveEditable();
    if (!el) return '';
    // Privacy lock: NEVER read password fields for AI context!
    if (el.tagName === 'INPUT' && (el.type || '').toLowerCase() === 'password') return '';
    if (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA') {
      const pos = typeof el.selectionStart === 'number' ? el.selectionStart : el.value.length;
      return el.value.slice(Math.max(0, pos - 160), pos);
    }
    if (el.isContentEditable) {
      return (el.innerText || el.textContent || '').slice(-160);
    }
    return '';
  }

  function getCharBeforeCursor(el) {
    if (!el) return '';
    if (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA') {
      const pos = typeof el.selectionStart === 'number' ? el.selectionStart : el.value.length;
      return pos > 0 ? el.value[pos - 1] : '';
    }
    if (el.isContentEditable) {
      const txt = el.innerText || el.textContent || '';
      return txt.length > 0 ? txt[txt.length - 1] : '';
    }
    return '';
  }

  function getWordBeforeCursor(el) {
    if (!el) return '';
    let before = '';
    if (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA') {
      const pos = typeof el.selectionStart === 'number' ? el.selectionStart : el.value.length;
      before = el.value.slice(Math.max(0, pos - 40), pos);
    } else if (el.isContentEditable) {
      before = (el.innerText || el.textContent || '').slice(-40);
    }
    const m = before.match(/([a-zA-Z']+)$/);
    return m ? m[1] : '';
  }

  // ==================== 5-TIER UNIVERSAL TEXT INJECTOR ====================
  function setNativeInputValue(el, value) {
    const proto = el.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
    const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
    if (setter) {
      setter.call(el, value);
    } else {
      el.value = value;
    }
  }

  function tryGoogleDocsInsert(text) {
    if (!location.hostname.includes('docs.google.com')) return false;
    const iframe = document.querySelector('.docs-texteventtarget-iframe');
    if (!iframe || !iframe.contentDocument) return false;
    try {
      const target = iframe.contentDocument.querySelector('[contenteditable="true"]');
      if (!target) return false;
      target.focus();
      const dt = new DataTransfer();
      dt.setData('text/plain', text);
      const evt = new ClipboardEvent('paste', {
        clipboardData: dt,
        bubbles: true,
        cancelable: true
      });
      target.dispatchEvent(evt);
      return true;
    } catch (_) {
      return false;
    }
  }

  function insertTextAtTarget(text, { smartSpace = false } = {}) {
    if (!text) return false;

    // Tier 3: Google Docs special route
    if (location.hostname.includes('docs.google.com') && !getActiveEditable()) {
      const ok = tryGoogleDocsInsert(text);
      if (ok) return true;
    }

    const el = getActiveEditable();
    if (!el) {
      copyToClipboard(text);
      showStatus('Copied to clipboard — click a text box & tap Paste!', 3500);
      return false;
    }

    let payload = text;
    if (smartSpace) {
      const prev = getCharBeforeCursor(el);
      if (prev && !/[\s(\[{'"/-]/.test(prev) && !/^[,.;:!?)\]}]/.test(payload)) {
        payload = ' ' + payload;
      }
    }

    el.focus();

    // Tier 1: Standard <input> / <textarea> (React/Vue/Angular compatible)
    if (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA') {
      const start = typeof el.selectionStart === 'number' ? el.selectionStart : el.value.length;
      const end = typeof el.selectionEnd === 'number' ? el.selectionEnd : el.value.length;
      const nextVal = el.value.slice(0, start) + payload + el.value.slice(end);
      setNativeInputValue(el, nextVal);
      const newPos = start + payload.length;
      try { el.setSelectionRange(newPos, newPos); } catch (_) {}
      el.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText', data: payload }));
      currentTypedWord = getWordBeforeCursor(el);
      updateSuggestionsBar();
      return true;
    }

    // Tier 2: contenteditable (Gmail, ChatGPT, Antigravity, Notion, Discord, Reddit)
    if (el.isContentEditable) {
      const sel = window.getSelection();
      if (savedRange && el.contains(savedRange.commonAncestorContainer)) {
        sel.removeAllRanges();
        sel.addRange(savedRange);
      } else if (!sel || sel.rangeCount === 0 || !el.contains(sel.anchorNode)) {
        const range = document.createRange();
        range.selectNodeContents(el);
        range.collapse(false);
        sel.removeAllRanges();
        sel.addRange(range);
      }

      const inserted = document.execCommand('insertText', false, payload);
      if (!inserted) {
        // Fallback: direct Range text node insert + InputEvent
        const range = sel.getRangeAt(0);
        range.deleteContents();
        const node = document.createTextNode(payload);
        range.insertNode(node);
        range.setStartAfter(node);
        range.collapse(true);
        sel.removeAllRanges();
        sel.addRange(range);
        el.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText', data: payload }));
      }
      if (el.classList && el.classList.contains('ql-blank')) {
        el.classList.remove('ql-blank');
      }
      captureSelection();
      currentTypedWord = getWordBeforeCursor(el);
      updateSuggestionsBar();
      return true;
    }

    copyToClipboard(text);
    showStatus('Copied to clipboard — press Ctrl+V to paste!', 3000);
    return false;
  }

  function deleteBackChars(count = 1) {
    const el = getActiveEditable();
    if (!el) return;
    el.focus();

    if (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA') {
      const start = typeof el.selectionStart === 'number' ? el.selectionStart : el.value.length;
      const end = typeof el.selectionEnd === 'number' ? el.selectionEnd : el.value.length;
      let nextVal, newPos;
      if (end > start) {
        nextVal = el.value.slice(0, start) + el.value.slice(end);
        newPos = start;
      } else {
        const cutStart = Math.max(0, start - count);
        nextVal = el.value.slice(0, cutStart) + el.value.slice(end);
        newPos = cutStart;
      }
      setNativeInputValue(el, nextVal);
      try { el.setSelectionRange(newPos, newPos); } catch (_) {}
      el.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'deleteContentBackward' }));
      currentTypedWord = getWordBeforeCursor(el);
      updateSuggestionsBar();
      return;
    }

    if (el.isContentEditable) {
      const sel = window.getSelection();
      if (savedRange && el.contains(savedRange.commonAncestorContainer)) {
        sel.removeAllRanges();
        sel.addRange(savedRange);
      }
      for (let i = 0; i < count; i++) {
        document.execCommand('delete', false);
      }
      captureSelection();
      currentTypedWord = getWordBeforeCursor(el);
      updateSuggestionsBar();
    }
  }

  function deleteLastWord() {
    const el = getActiveEditable();
    if (!el) return;
    const before = getContextBeforeCursor();
    const m = before.match(/(\S+\s*)$/);
    deleteBackChars(m ? m[1].length : 1);
  }

  function deleteLastSentence() {
    const el = getActiveEditable();
    if (!el) return;
    const before = getContextBeforeCursor();
    const m = before.match(/([^.!?\n]+[.!?\n]*\s*)$/);
    deleteBackChars(m ? m[1].length : 1);
  }

  function replaceRecentPhrase(wrong, right) {
    const el = getActiveEditable();
    if (!el || !wrong) return false;
    el.focus();

    if (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA') {
      const pos = typeof el.selectionStart === 'number' ? el.selectionStart : el.value.length;
      const lookback = el.value.slice(Math.max(0, pos - 260), pos);
      const idx = lookback.toLowerCase().lastIndexOf(wrong.toLowerCase());
      if (idx >= 0) {
        const absStart = Math.max(0, pos - 260) + idx;
        const absEnd = absStart + wrong.length;
        const nextVal = el.value.slice(0, absStart) + right + el.value.slice(absEnd);
        setNativeInputValue(el, nextVal);
        const newPos = absStart + right.length;
        try { el.setSelectionRange(newPos, newPos); } catch (_) {}
        el.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertReplacementText', data: right }));
        return true;
      }
      return false;
    }

    if (el.isContentEditable) {
      // Find & replace inside active text node or trailing content
      const text = el.innerText || '';
      const idx = text.toLowerCase().lastIndexOf(wrong.toLowerCase());
      if (idx >= 0 && text.length - idx <= 260) {
        // Delete back from end to start of wrong phrase if at end
        const tailLen = text.length - idx;
        const afterWrong = text.slice(idx + wrong.length);
        deleteBackChars(tailLen);
        insertTextAtTarget(right + afterWrong);
        return true;
      }
    }
    return false;
  }

  function moveCaret(dir) {
    const el = getActiveEditable();
    if (!el) return;
    el.focus();
    if (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA') {
      const pos = typeof el.selectionStart === 'number' ? el.selectionStart : el.value.length;
      const next = Math.max(0, Math.min(el.value.length, pos + dir));
      try { el.setSelectionRange(next, next); } catch (_) {}
      currentTypedWord = getWordBeforeCursor(el);
      updateSuggestionsBar();
    } else if (el.isContentEditable) {
      const sel = window.getSelection();
      if (sel && sel.modify) {
        sel.modify('move', dir < 0 ? 'backward' : 'forward', 'character');
        captureSelection();
      }
    }
  }

  function triggerEnter() {
    const el = getActiveEditable();
    if (!el) return;
    el.focus();
    if (el.tagName === 'TEXTAREA') {
      insertTextAtTarget('\n');
      return;
    }
    if (el.tagName === 'INPUT') {
      el.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', keyCode: 13, which: 13, bubbles: true }));
      el.dispatchEvent(new KeyboardEvent('keyup', { key: 'Enter', code: 'Enter', keyCode: 13, which: 13, bubbles: true }));
      if (el.form && typeof el.form.requestSubmit === 'function') {
        try { el.form.requestSubmit(); } catch (_) {}
      }
      return;
    }
    if (el.isContentEditable) {
      const wantNewline = shiftState > 0;
      const evDown = new KeyboardEvent('keydown', {
        key: 'Enter',
        code: 'Enter',
        keyCode: 13,
        which: 13,
        shiftKey: wantNewline,
        bubbles: true,
        cancelable: true
      });
      const handled = !el.dispatchEvent(evDown);
      if (!handled) {
        // On Gemini web app (gemini.google.com), Enter submits unless Shift is toggled
        if (!wantNewline && location.hostname === 'gemini.google.com') {
          const sendBtn = document.querySelector('button.send-button:not([disabled]), button[aria-label*="Send"]:not([disabled])');
          if (sendBtn) {
            sendBtn.click();
            el.dispatchEvent(new KeyboardEvent('keyup', { key: 'Enter', code: 'Enter', keyCode: 13, which: 13, bubbles: true }));
            return;
          }
        }
        document.execCommand('insertLineBreak', false);
      }
      el.dispatchEvent(new KeyboardEvent('keyup', { key: 'Enter', code: 'Enter', keyCode: 13, which: 13, shiftKey: wantNewline, bubbles: true }));
    }
  }

  async function copyToClipboard(text) {
    try {
      await navigator.clipboard.writeText(text);
    } catch (_) {
      const ta = document.createElement('textarea');
      ta.value = text;
      ta.style.position = 'fixed';
      ta.style.opacity = '0';
      document.body.appendChild(ta);
      ta.select();
      try { document.execCommand('copy'); } catch (__) {}
      ta.remove();
    }
  }

  // ==================== VOICE CONTROL ====================
  async function toggleVoice() {
    if (voiceState === 'listening' || voiceState === 'processing') {
      await sendBg({ type: 'STOP_VOICE' });
      return;
    }
    const ctx = getContextBeforeCursor();
    const res = await sendBg({ type: 'START_VOICE', pageContext: ctx });
    if (res && res.ok) {
      voiceEngineLabel = res.resolvedEngine || 'browser';
      setVoiceUI('listening');
    } else if (res && res.error) {
      showStatus(res.error, 4000);
    }
  }

  function showStatus(msg, durationMs = 2600) {
    statusBanner = msg;
    renderStatusBar();
    if (statusBannerTimer) clearTimeout(statusBannerTimer);
    if (durationMs > 0) {
      statusBannerTimer = setTimeout(() => {
        statusBanner = '';
        renderStatusBar();
      }, durationMs);
    }
  }

  function setVoiceUI(state) {
    voiceState = state;
    if (!ui.micBtn) return;
    ui.micBtn.classList.toggle('listening', state === 'listening');
    ui.micBtn.classList.toggle('processing', state === 'processing');
    if (ui.pillMic) {
      ui.pillMic.classList.toggle('listening', state === 'listening');
      ui.pillMic.classList.toggle('processing', state === 'processing');
    }
    if (state === 'idle') {
      interimText = '';
      setWaveLevel(0);
    }
    renderStatusBar();
  }

  function setWaveLevel(level) {
    if (!ui.waveBars) return;
    const clamped = Math.max(0, Math.min(1, level || 0));
    const multipliers = [0.55, 0.9, 1.0, 0.78, 0.45];
    ui.waveBars.forEach((bar, i) => {
      const h = voiceState === 'listening'
        ? Math.max(4, Math.round(4 + clamped * 18 * multipliers[i]))
        : 4;
      bar.style.height = `${h}px`;
    });
  }

  function engineDisplayName(code) {
    if (code === 'deepgram') return 'Nova-3 Live';
    if (code === 'groq' || String(code).startsWith('whisper')) return 'Whisper Turbo';
    return 'Instant Free';
  }

  function renderStatusBar() {
    if (!ui.statusText) return;
    if (statusBanner) {
      ui.statusText.textContent = statusBanner;
      ui.statusText.className = 'vx-status-text banner';
      return;
    }
    if (voiceState === 'processing') {
      ui.statusText.textContent = 'AI cleaning & matching your accent...';
      ui.statusText.className = 'vx-status-text processing';
      return;
    }
    if (voiceState === 'listening') {
      if (interimText) {
        ui.statusText.textContent = interimText;
        ui.statusText.className = 'vx-status-text interim';
      } else {
        const hint = voiceEngineLabel === 'groq'
          ? 'Listening (Whisper Turbo) — pause or tap Mic to insert'
          : `Listening (${engineDisplayName(voiceEngineLabel)}) — speak naturally...`;
        ui.statusText.textContent = hint;
        ui.statusText.className = 'vx-status-text listening';
      }
      return;
    }
    const badge = engineDisplayName(settings.resolvedEngine);
    const aiTag = settings.hasGroqKey && settings.aiProofreadEnabled ? ' + AI Brain' : '';
    ui.statusText.textContent = `Ready · ${badge}${aiTag}`;
    ui.statusText.className = 'vx-status-text';
  }

  // ==================== BUILD SHADOW DOM UI (ULTRA-LAZY ZERO-LAG!) ====================
  let rootContainer = null;
  let panelBuilt = false;

  function createUI() {
    if (hostEl) return;

    hostEl = document.createElement('div');
    hostEl.id = 'voxkey-ai-shadow-host';
    hostEl.style.cssText = 'all: initial; position: fixed; z-index: 2147483647; pointer-events: none; inset: 0;';
    document.documentElement.appendChild(hostEl);

    shadow = hostEl.attachShadow({ mode: 'open' });

    const style = document.createElement('style');
    style.textContent = getStyles();
    shadow.appendChild(style);

    rootContainer = document.createElement('div');
    rootContainer.className = 'vx-root';
    rootContainer.innerHTML = `
      <!-- Subtle Floating Launcher Pill (Only 5 DOM nodes on idle tabs!) -->
      <div class="vx-launcher" id="vx-launcher" title="Open VoxKey AI Keyboard (Alt+Shift+K)">
        <button class="vx-pill-btn vx-pill-kb" id="vx-pill-open" type="button" title="Open On-Screen Keyboard">
          <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="2" y="4" width="20" height="16" rx="2"/><path d="M6 8h.01M10 8h.01M14 8h.01M18 8h.01M8 12h.01M12 12h.01M16 12h.01M7 16h10"/></svg>
        </button>
        <div class="vx-pill-sep"></div>
        <button class="vx-pill-btn vx-pill-mic" id="vx-pill-mic" type="button" title="Quick Voice Dictation (Alt+Shift+V)">
          <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 2a3 3 0 0 0-3 3v7a3 3 0 0 0 6 0V5a3 3 0 0 0-3-3Z"/><path d="M19 10v2a7 7 0 0 1-14 0v-2"/><line x1="12" x2="12" y1="19" y2="22"/></svg>
        </button>
      </div>
    `;
    shadow.appendChild(rootContainer);

    ui = {
      launcher: shadow.getElementById('vx-launcher'),
      pillOpen: shadow.getElementById('vx-pill-open'),
      pillMic: shadow.getElementById('vx-pill-mic')
    };

    ui.launcher.addEventListener('pointerdown', (e) => e.preventDefault());
    ui.pillOpen.addEventListener('click', () => openKeyboard());
    ui.pillMic.addEventListener('click', () => {
      if (!isOpen) openKeyboard();
      toggleVoice();
    });

    syncToolbarState();
  }

  function ensurePanelBuilt() {
    createUI();
    if (panelBuilt) return;
    panelBuilt = true;

    const panelWrap = document.createElement('div');
    panelWrap.innerHTML = `
      <!-- Main On-Screen Keyboard Panel (Built lazily on first open!) -->
      <div class="vx-panel hidden docked" id="vx-panel">
        <div class="vx-topbar" id="vx-drag-handle">
          <div class="vx-top-left">
            <button class="vx-mic-btn" id="vx-mic-btn" type="button" title="Start / Stop Voice Dictation (Alt+Shift+V)">
              <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.3" stroke-linecap="round" stroke-linejoin="round"><path d="M12 2a3 3 0 0 0-3 3v7a3 3 0 0 0 6 0V5a3 3 0 0 0-3-3Z"/><path d="M19 10v2a7 7 0 0 1-14 0v-2"/><line x1="12" x2="12" y1="19" y2="22"/></svg>
              <span class="vx-wave" id="vx-wave"><i></i><i></i><i></i><i></i><i></i></span>
            </button>
            <div class="vx-status-wrap">
              <div class="vx-status-text" id="vx-status-text">Ready</div>
            </div>
          </div>

          <div class="vx-top-right">
            <div class="vx-mode-group" title="AI Dictation Output Mode">
              <button class="vx-mode-btn" data-mode="exact" type="button">Exact</button>
              <button class="vx-mode-btn" data-mode="clean" type="button">Clean</button>
              <button class="vx-mode-btn" data-mode="polish" type="button">Polish</button>
            </div>
            <button class="vx-chip-toggle" id="vx-esl-btn" type="button" title="Mixed-Language ESL Rescue: say a word in your native language and get clean English">🌐 ESL</button>
            <div class="vx-nav-tabs">
              <button class="vx-tab-btn active" data-tab="keys" type="button" title="On-Screen Keyboard">Keys</button>
              <button class="vx-tab-btn" data-tab="snippets" type="button" title="1-Tap Quick Phrases">Snippets</button>
              <button class="vx-tab-btn" data-tab="history" type="button" title="Dictation Recovery Vault">Vault</button>
              <button class="vx-tab-btn" data-tab="teach" type="button" title="Teach Accent Memory">Teach</button>
            </div>
            <button class="vx-icon-btn" id="vx-dock-btn" type="button" title="Switch Docked / Floating Window">◫</button>
            <button class="vx-icon-btn" id="vx-settings-btn" type="button" title="Open Full VoxKey Settings">⚙</button>
            <button class="vx-icon-btn vx-close-btn" id="vx-close-btn" type="button" title="Minimize Keyboard">✕</button>
          </div>
        </div>

        <div class="vx-suggest-bar" id="vx-suggest-bar"></div>

        <div class="vx-body" id="vx-body">
          <div class="vx-view" id="vx-view-keys"></div>
          <div class="vx-view hidden" id="vx-view-snippets"></div>
          <div class="vx-view hidden" id="vx-view-history"></div>
          <div class="vx-view hidden" id="vx-view-teach"></div>
        </div>
      </div>
    `;
    rootContainer.appendChild(panelWrap.firstElementChild);

    Object.assign(ui, {
      panel: shadow.getElementById('vx-panel'),
      dragHandle: shadow.getElementById('vx-drag-handle'),
      micBtn: shadow.getElementById('vx-mic-btn'),
      waveBars: Array.from(shadow.querySelectorAll('#vx-wave i')),
      statusText: shadow.getElementById('vx-status-text'),
      modeBtns: Array.from(shadow.querySelectorAll('.vx-mode-btn')),
      eslBtn: shadow.getElementById('vx-esl-btn'),
      tabBtns: Array.from(shadow.querySelectorAll('.vx-tab-btn')),
      dockBtn: shadow.getElementById('vx-dock-btn'),
      settingsBtn: shadow.getElementById('vx-settings-btn'),
      closeBtn: shadow.getElementById('vx-close-btn'),
      suggestBar: shadow.getElementById('vx-suggest-bar'),
      views: {
        keys: shadow.getElementById('vx-view-keys'),
        snippets: shadow.getElementById('vx-view-snippets'),
        history: shadow.getElementById('vx-view-history'),
        teach: shadow.getElementById('vx-view-teach')
      }
    });

    ui.panel.addEventListener('pointerdown', (e) => {
      const tag = e.target && e.target.tagName;
      if (tag !== 'INPUT' && tag !== 'TEXTAREA' && tag !== 'SELECT') {
        e.preventDefault();
      }
    });

    ui.micBtn.addEventListener('click', () => toggleVoice());
    ui.closeBtn.addEventListener('click', () => closeKeyboard());
    ui.settingsBtn.addEventListener('click', () => sendBg({ type: 'OPEN_OPTIONS' }));

    ui.dockBtn.addEventListener('click', async () => {
      const nextDock = settings.dockMode === 'docked' ? 'floating' : 'docked';
      settings.dockMode = nextDock;
      applyDockMode();
      await sendBg({ type: 'UPDATE_SETTINGS', partial: { dockMode: nextDock } });
    });

    ui.eslBtn.addEventListener('click', async () => {
      const next = !settings.eslRescueEnabled;
      settings.eslRescueEnabled = next;
      syncToolbarState();
      await sendBg({ type: 'UPDATE_SETTINGS', partial: { eslRescueEnabled: next } });
      showStatus(next ? 'ESL Rescue ON — mix in native words anytime!' : 'ESL Rescue OFF (English-only focus)', 2600);
    });

    ui.modeBtns.forEach((btn) => {
      btn.addEventListener('click', async () => {
        const mode = btn.dataset.mode;
        settings.aiMode = mode;
        syncToolbarState();
        await sendBg({ type: 'UPDATE_SETTINGS', partial: { aiMode: mode } });
        showStatus(`Mode: ${mode.toUpperCase()}`, 1400);
      });
    });

    ui.tabBtns.forEach((btn) => {
      btn.addEventListener('click', () => switchTab(btn.dataset.tab));
    });

    ui.dragHandle.addEventListener('pointerdown', (e) => {
      if (settings.dockMode !== 'floating') return;
      if (e.target.closest('button')) return;
      isDragging = true;
      const rect = ui.panel.getBoundingClientRect();
      dragOffset.x = e.clientX - rect.left;
      dragOffset.y = e.clientY - rect.top;
      ui.dragHandle.setPointerCapture?.(e.pointerId);
    });
    window.addEventListener('pointermove', (e) => {
      if (!isDragging) return;
      const w = ui.panel.offsetWidth;
      const h = ui.panel.offsetHeight;
      const nx = Math.max(8, Math.min(window.innerWidth - w - 8, e.clientX - dragOffset.x));
      const ny = Math.max(8, Math.min(window.innerHeight - h - 8, e.clientY - dragOffset.y));
      floatPos = { x: nx, y: ny };
      ui.panel.style.left = `${nx}px`;
      ui.panel.style.top = `${ny}px`;
      ui.panel.style.bottom = 'auto';
      ui.panel.style.right = 'auto';
      ui.panel.style.transform = 'none';
    });
    window.addEventListener('pointerup', () => { isDragging = false; });

    renderKeys();
    renderSnippets();
    renderHistory();
    renderTeachView();
    syncToolbarState();
    applyDockMode();
    updateSuggestionsBar();
  }

  function syncToolbarState() {
    if (ui.launcher) {
      ui.launcher.classList.toggle('hidden', isOpen || !settings.showLauncherPill);
    }
    if (!panelBuilt) return;
    if (ui.modeBtns) ui.modeBtns.forEach((b) => b.classList.toggle('active', b.dataset.mode === settings.aiMode));
    if (ui.eslBtn) ui.eslBtn.classList.toggle('active', Boolean(settings.eslRescueEnabled));
    if (ui.panel) {
      ui.panel.dataset.size = settings.keySize || 'medium';
    }
    renderStatusBar();
  }

  function applyDockMode() {
    if (!ui.panel) return;
    const isFloat = settings.dockMode === 'floating';
    ui.panel.classList.toggle('floating', isFloat);
    ui.panel.classList.toggle('docked', !isFloat);
    if (isFloat) {
      if (floatPos.x !== null) {
        ui.panel.style.left = `${floatPos.x}px`;
        ui.panel.style.top = `${floatPos.y}px`;
        ui.panel.style.bottom = 'auto';
        ui.panel.style.transform = 'none';
      } else {
        ui.panel.style.left = '50%';
        ui.panel.style.top = 'auto';
        ui.panel.style.bottom = '20px';
        ui.panel.style.transform = 'translateX(-50%)';
      }
      ui.dockBtn.title = 'Dock Full-Width at Bottom';
    } else {
      ui.panel.style.left = '0';
      ui.panel.style.right = '0';
      ui.panel.style.top = 'auto';
      ui.panel.style.bottom = '0';
      ui.panel.style.transform = 'none';
      ui.dockBtn.title = 'Switch to Floating Compact Window';
    }
  }

  function openKeyboard() {
    ensurePanelBuilt();
    isOpen = true;
    ui.panel.classList.remove('hidden');
    ui.launcher.classList.add('hidden');
    const ed = getActiveEditable();
    if (ed) {
      currentTypedWord = getWordBeforeCursor(ed);
      captureSelection();
    }
    renderStatusBar();
    updateSuggestionsBar();
  }

  function closeKeyboard() {
    isOpen = false;
    if (ui.panel) ui.panel.classList.add('hidden');
    if (ui.launcher) ui.launcher.classList.toggle('hidden', !settings.showLauncherPill);
  }

  function switchTab(tab) {
    ensurePanelBuilt();
    activeTab = tab;
    ui.tabBtns.forEach((b) => b.classList.toggle('active', b.dataset.tab === tab));
    Object.entries(ui.views).forEach(([k, el]) => el.classList.toggle('hidden', k !== tab));
    if (tab === 'history') renderHistory();
    if (tab === 'snippets') renderSnippets();
    if (tab === 'teach') renderTeachView();
  }

  // ==================== SMART SUGGESTIONS & FIX BAR ====================
  function updateSuggestionsBar() {
    if (!ui.suggestBar) return;
    ui.suggestBar.innerHTML = '';

    // Mode A: Voice suggestions right after dictation!
    if (lastSuggestions.length > 0 || lastDictatedText) {
      for (const s of lastSuggestions) {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'vx-sug-chip vx-sug-fix';
        btn.textContent = s.label;
        btn.title = 'Tap to swap in your text box AND teach Accent Memory!';
        btn.addEventListener('click', async () => {
          replaceRecentPhrase(s.wrong, s.right);
          const res = await sendBg({ type: 'LEARN_CORRECTION', wrong: s.wrong, right: s.right });
          if (res && res.settings) settings = res.settings;
          lastSuggestions = [];
          showStatus(`Learned forever: "${s.wrong}" → "${s.right}"`, 3000);
          updateSuggestionsBar();
        });
        ui.suggestBar.appendChild(btn);
      }

      if (lastDictatedText) {
        const teachBtn = document.createElement('button');
        teachBtn.type = 'button';
        teachBtn.className = 'vx-sug-chip vx-sug-action';
        teachBtn.textContent = '✏️ Fix & Teach Word';
        teachBtn.addEventListener('click', () => {
          switchTab('teach');
          if (ui.teachWrongInput) {
            const words = lastDictatedText.trim().split(/\s+/);
            ui.teachWrongInput.value = words[words.length - 1] || '';
            ui.teachWrongInput.focus();
          }
        });
        ui.suggestBar.appendChild(teachBtn);

        if (settings.hasGroqKey) {
          const polishBtn = document.createElement('button');
          polishBtn.type = 'button';
          polishBtn.className = 'vx-sug-chip vx-sug-ai';
          polishBtn.textContent = '✨ Polish Last';
          polishBtn.addEventListener('click', async () => {
            showStatus('Polishing last phrase...', 0);
            const res = await sendBg({ type: 'POLISH_SELECTED_TEXT', text: lastDictatedText, mode: 'polish' });
            if (res && res.ok && res.text) {
              replaceRecentPhrase(lastDictatedText, res.text);
              lastDictatedText = res.text;
              showStatus('Polished!', 2000);
            } else {
              showStatus(res?.message || 'Could not polish right now', 2500);
            }
          });
          ui.suggestBar.appendChild(polishBtn);
        }

        const undoBtn = document.createElement('button');
        undoBtn.type = 'button';
        undoBtn.className = 'vx-sug-chip vx-sug-muted';
        undoBtn.textContent = '↶ Scratch Last';
        undoBtn.addEventListener('click', () => {
          if (lastDictatedText) {
            deleteBackChars(lastDictatedText.length + 1);
            lastDictatedText = '';
            lastSuggestions = [];
            showStatus('Removed last dictation', 1500);
            updateSuggestionsBar();
          }
        });
        ui.suggestBar.appendChild(undoBtn);
      }
      return;
    }

    // Mode B: On-screen typing word predictions
    const preds = Engine.getPredictions(currentTypedWord, settings.personalWords, settings.accentRules);
    for (const word of preds) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'vx-sug-chip';
      btn.textContent = word;
      btn.addEventListener('click', () => {
        if (currentTypedWord) {
          deleteBackChars(currentTypedWord.length);
        }
        insertTextAtTarget(word + ' ');
        currentTypedWord = '';
        updateSuggestionsBar();
      });
      ui.suggestBar.appendChild(btn);
    }

    // Quick utility pills on right side of suggestion bar
    const spacer = document.createElement('div');
    spacer.style.flex = '1';
    ui.suggestBar.appendChild(spacer);

    const pasteBtn = document.createElement('button');
    pasteBtn.type = 'button';
    pasteBtn.className = 'vx-sug-chip vx-sug-muted';
    pasteBtn.textContent = '📋 Paste';
    pasteBtn.addEventListener('click', async () => {
      try {
        const clip = await navigator.clipboard.readText();
        if (clip) insertTextAtTarget(clip);
      } catch (_) {
        showStatus('Use Ctrl+V to paste clipboard', 2000);
      }
    });
    ui.suggestBar.appendChild(pasteBtn);
  }

  // ==================== ON-SCREEN KEYBOARD RENDERER ====================
  const ABC_ROWS = [
    ['1', '2', '3', '4', '5', '6', '7', '8', '9', '0'],
    ['q', 'w', 'e', 'r', 't', 'y', 'u', 'i', 'o', 'p'],
    ['a', 's', 'd', 'f', 'g', 'h', 'j', 'k', 'l', "'"],
    ['SHIFT', 'z', 'x', 'c', 'v', 'b', 'n', 'm', 'BACKSPACE'],
    ['SYM', ',', 'LEFT', 'SPACE', 'RIGHT', '.', '?', 'ENTER']
  ];

  const SYM_ROWS = [
    ['1', '2', '3', '4', '5', '6', '7', '8', '9', '0'],
    ['@', '#', '$', '%', '&', '-', '+', '(', ')', '/'],
    ['*', '"', "'", ':', ';', '!', '?', '_', '=', '\\'],
    ['ABC', '~', '[', ']', '{', '}', '<', '>', 'BACKSPACE'],
    ['ABC', ',', 'LEFT', 'SPACE', 'RIGHT', '.', '👍', 'ENTER']
  ];

  function renderKeys() {
    const wrap = ui.views.keys;
    wrap.innerHTML = '';
    const rows = keyLayer === 'abc' ? ABC_ROWS : SYM_ROWS;

    rows.forEach((row, rIdx) => {
      const rowEl = document.createElement('div');
      rowEl.className = `vx-row vx-row-${rIdx}`;

      row.forEach((k) => {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'vx-key';

        if (k === 'SHIFT') {
          btn.classList.add('vx-key-wide', 'vx-key-fn');
          if (shiftState === 1) btn.classList.add('active');
          if (shiftState === 2) btn.classList.add('locked');
          btn.textContent = shiftState === 2 ? '⇪ CAPS' : '⇧';
          btn.addEventListener('click', () => {
            const now = Date.now();
            if (shiftState === 1 && now - lastShiftTap < 360) {
              shiftState = 2;
            } else if (shiftState > 0) {
              shiftState = 0;
            } else {
              shiftState = 1;
            }
            lastShiftTap = now;
            renderKeys();
          });
        } else if (k === 'BACKSPACE') {
          btn.classList.add('vx-key-wide', 'vx-key-fn');
          btn.textContent = '⌫';
          const clearTimers = () => {
            if (bsTimer) { clearTimeout(bsTimer); bsTimer = null; }
            if (bsInterval) { clearInterval(bsInterval); bsInterval = null; }
          };
          btn.addEventListener('pointerdown', (e) => {
            e.preventDefault();
            lastDictatedText = '';
            lastSuggestions = [];
            deleteBackChars(1);
            clearTimers();
            bsTimer = setTimeout(() => {
              bsInterval = setInterval(() => deleteBackChars(1), 65);
            }, 380);
          });
          btn.addEventListener('pointerup', clearTimers);
          btn.addEventListener('pointerleave', clearTimers);
          btn.addEventListener('pointercancel', clearTimers);
        } else if (k === 'SYM') {
          btn.classList.add('vx-key-med', 'vx-key-fn');
          btn.textContent = '?123';
          btn.addEventListener('click', () => { keyLayer = 'sym'; renderKeys(); });
        } else if (k === 'ABC') {
          btn.classList.add('vx-key-med', 'vx-key-fn');
          btn.textContent = 'ABC';
          btn.addEventListener('click', () => { keyLayer = 'abc'; renderKeys(); });
        } else if (k === 'SPACE') {
          btn.classList.add('vx-key-space');
          btn.textContent = 'Space';
          btn.addEventListener('click', () => {
            lastDictatedText = '';
            lastSuggestions = [];
            insertTextAtTarget(' ');
          });
        } else if (k === 'LEFT') {
          btn.classList.add('vx-key-fn');
          btn.textContent = '◀';
          btn.addEventListener('click', () => moveCaret(-1));
        } else if (k === 'RIGHT') {
          btn.classList.add('vx-key-fn');
          btn.textContent = '▶';
          btn.addEventListener('click', () => moveCaret(1));
        } else if (k === 'ENTER') {
          btn.classList.add('vx-key-wide', 'vx-key-enter');
          btn.textContent = '↵ Enter';
          btn.addEventListener('click', () => triggerEnter());
        } else {
          const isLetter = /^[a-z]$/.test(k);
          const char = (isLetter && shiftState > 0) ? k.toUpperCase() : k;
          btn.textContent = char;
          if (rIdx === 0) btn.classList.add('vx-key-num');
          btn.addEventListener('click', () => {
            lastDictatedText = '';
            lastSuggestions = [];
            insertTextAtTarget(char);
            if (isLetter && shiftState === 1) {
              shiftState = 0;
              renderKeys();
            }
          });
        }

        rowEl.appendChild(btn);
      });

      wrap.appendChild(rowEl);
    });
  }

  // ==================== SNIPPETS, VAULT & TEACH VIEWS ====================
  function renderSnippets() {
    const wrap = ui.views.snippets;
    wrap.innerHTML = '';
    const grid = document.createElement('div');
    grid.className = 'vx-card-grid';

    const list = settings.snippets || [];
    for (const sn of list) {
      const card = document.createElement('button');
      card.type = 'button';
      card.className = 'vx-snippet-card';
      card.innerHTML = `<div class="vx-sn-label"></div><div class="vx-sn-text"></div>`;
      card.querySelector('.vx-sn-label').textContent = sn.label;
      card.querySelector('.vx-sn-text').textContent = sn.text;
      card.addEventListener('click', () => {
        insertTextAtTarget(sn.text, { smartSpace: true });
        showStatus(`Inserted "${sn.label}"`, 1500);
      });
      grid.appendChild(card);
    }

    const manage = document.createElement('button');
    manage.type = 'button';
    manage.className = 'vx-snippet-card vx-sn-add';
    manage.innerHTML = '<div class="vx-sn-label">+ Edit Snippets</div><div class="vx-sn-text">Add or customize your 1-tap phrases in Settings</div>';
    manage.addEventListener('click', () => sendBg({ type: 'OPEN_OPTIONS' }));
    grid.appendChild(manage);

    wrap.appendChild(grid);
  }

  function renderHistory() {
    const wrap = ui.views.history;
    wrap.innerHTML = '';
    const hist = settings.history || [];
    if (hist.length === 0) {
      wrap.innerHTML = '<div class="vx-empty">Your spoken dictations will automatically appear here so you never lose a word.</div>';
      return;
    }

    const listEl = document.createElement('div');
    listEl.className = 'vx-hist-list';
    for (const item of hist.slice(0, 20)) {
      const row = document.createElement('div');
      row.className = 'vx-hist-item';
      const time = new Date(item.ts).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
      row.innerHTML = `
        <div class="vx-hist-text"></div>
        <div class="vx-hist-actions">
          <span class="vx-hist-meta">${time} · ${engineDisplayName(item.engine)}</span>
          <button type="button" class="vx-mini-btn vx-h-ins">Insert</button>
          <button type="button" class="vx-mini-btn vx-h-copy">Copy</button>
        </div>
      `;
      row.querySelector('.vx-hist-text').textContent = item.text;
      row.querySelector('.vx-h-ins').addEventListener('click', () => {
        insertTextAtTarget(item.text, { smartSpace: true });
        showStatus('Re-inserted from Vault!', 1600);
      });
      row.querySelector('.vx-h-copy').addEventListener('click', () => {
        copyToClipboard(item.text);
        showStatus('Copied to clipboard!', 1600);
      });
      listEl.appendChild(row);
    }
    wrap.appendChild(listEl);
  }

  function renderTeachView() {
    const wrap = ui.views.teach;
    wrap.innerHTML = `
      <div class="vx-teach-box">
        <div class="vx-teach-col">
          <div class="vx-teach-title">Fix a Misheard Word Forever</div>
          <div class="vx-teach-sub">Whenever the mic hears the wrong word, save it here once. VoxKey remembers it automatically!</div>
          <div class="vx-teach-row">
            <input type="text" id="vx-teach-wrong" class="vx-input" placeholder="What mic heard (e.g. axe scent)" />
            <span class="vx-arrow">→</span>
            <input type="text" id="vx-teach-right" class="vx-input" placeholder="What you meant (e.g. accent)" />
            <button type="button" id="vx-teach-save" class="vx-primary-btn">Save & Fix</button>
          </div>
        </div>
        <div class="vx-teach-col">
          <div class="vx-teach-title">Boost a Personal Word (${(settings.personalWords || []).length} saved)</div>
          <div class="vx-teach-sub">Add names, slang, or work words so the AI listens for them first.</div>
          <div class="vx-teach-row">
            <input type="text" id="vx-word-input" class="vx-input" placeholder="e.g. TradingView, CADCHF, your name..." />
            <button type="button" id="vx-word-add" class="vx-primary-btn">Add Word</button>
          </div>
        </div>
      </div>
    `;

    ui.teachWrongInput = wrap.querySelector('#vx-teach-wrong');
    const rightInput = wrap.querySelector('#vx-teach-right');
    const saveBtn = wrap.querySelector('#vx-teach-save');
    const wordInput = wrap.querySelector('#vx-word-input');
    const addWordBtn = wrap.querySelector('#vx-word-add');

    saveBtn.addEventListener('click', async () => {
      const wrong = ui.teachWrongInput.value.trim();
      const right = rightInput.value.trim();
      if (!wrong || !right) {
        showStatus('Fill in both boxes first!', 2000);
        return;
      }
      replaceRecentPhrase(wrong, right);
      const res = await sendBg({ type: 'LEARN_CORRECTION', wrong, right });
      if (res && res.settings) settings = res.settings;
      ui.teachWrongInput.value = '';
      rightInput.value = '';
      showStatus(`Learned forever: "${wrong}" → "${right}"`, 3000);
      switchTab('keys');
    });

    addWordBtn.addEventListener('click', async () => {
      const w = wordInput.value.trim();
      if (!w) return;
      const res = await sendBg({ type: 'ADD_PERSONAL_WORD', word: w });
      if (res && res.settings) settings = res.settings;
      wordInput.value = '';
      showStatus(`Added "${w}" to Personal Word Bank!`, 2500);
      renderTeachView();
    });
  }

  // ==================== INCOMING MESSAGES FROM BACKGROUND ====================
  chrome.runtime.onMessage.addListener((msg) => {
    if (!msg || !msg.type) return;

    if (msg.type === 'SETTINGS_UPDATED' && msg.settings) {
      settings = msg.settings;
      syncToolbarState();
      applyDockMode();
      if (activeTab === 'snippets') renderSnippets();
      if (activeTab === 'history') renderHistory();
      return;
    }

    if (msg.type === 'TOGGLE_KEYBOARD') {
      if (isOpen) closeKeyboard();
      else openKeyboard();
      return;
    }

    if (msg.type === 'OPEN_KEYBOARD') {
      openKeyboard();
      return;
    }

    if (msg.type === 'TOGGLE_VOICE') {
      if (!isOpen) openKeyboard();
      toggleVoice();
      return;
    }

    if (msg.type === 'VOICE_STATE') {
      if (msg.engine) voiceEngineLabel = msg.engine;
      setVoiceUI(msg.state || 'idle');
      return;
    }

    if (msg.type === 'VOICE_LEVEL') {
      setWaveLevel(msg.level || 0);
      return;
    }

    if (msg.type === 'VOICE_INTERIM') {
      interimText = msg.text || '';
      renderStatusBar();
      return;
    }

    if (msg.type === 'VOICE_ERROR') {
      showStatus(msg.message || 'Voice error', 4500);
      return;
    }

    if (msg.type === 'VOICE_COMMAND') {
      if (msg.command === 'newline') insertTextAtTarget('\n');
      else if (msg.command === 'paragraph') insertTextAtTarget('\n\n');
      else if (msg.command === 'delete_word') deleteLastWord();
      else if (msg.command === 'delete_sentence') deleteLastSentence();
      else if (msg.command === 'undo_last_dictation' && lastDictatedText) {
        deleteBackChars(lastDictatedText.length + 1);
        lastDictatedText = '';
      } else if (msg.command === 'clear_all') {
        const el = getActiveEditable();
        if (el && (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA')) {
          setNativeInputValue(el, '');
          el.dispatchEvent(new InputEvent('input', { bubbles: true }));
        }
      }
      showStatus(`Voice command: ${msg.command.replace(/_/g, ' ')}`, 1800);
      return;
    }

    if (msg.type === 'VOICE_COMMIT') {
      interimText = '';
      const text = msg.text || '';
      if (text) {
        insertTextAtTarget(text, { smartSpace: true });
        lastDictatedText = text;
        lastDictatedRaw = msg.raw || text;
        lastSuggestions = msg.suggestions || [];
        if (msg.historyEntry) {
          settings.history = [msg.historyEntry, ...(settings.history || [])].slice(0, 50);
        }
        const badge = msg.aiPolished ? '✨ AI Accent-Fixed' : `✓ ${engineDisplayName(msg.engine)}`;
        showStatus(badge, 2000);
        updateSuggestionsBar();
        if (activeTab === 'history') renderHistory();
      }
    }
  });

  // ==================== STYLES ====================
  function getStyles() {
    return `
      :host { all: initial; }
      .vx-root { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Inter, system-ui, sans-serif; -webkit-font-smoothing: antialiased; }
      * { box-sizing: border-box; user-select: none; -webkit-user-select: none; font-family: inherit; }
      input { user-select: text; -webkit-user-select: text; }
      .hidden { display: none !important; }

      .vx-launcher {
        pointer-events: auto;
        position: fixed;
        right: 18px;
        bottom: 18px;
        display: flex;
        align-items: center;
        background: rgba(15, 23, 42, 0.94);
        border: 1px solid rgba(96, 165, 250, 0.38);
        border-radius: 999px;
        padding: 4px;
        box-shadow: 0 10px 28px rgba(0,0,0,0.45);
        backdrop-filter: blur(10px);
        transition: transform 0.15s ease, box-shadow 0.15s ease;
      }
      .vx-launcher:hover { transform: translateY(-2px); box-shadow: 0 14px 32px rgba(0,0,0,0.55); }
      .vx-pill-btn {
        appearance: none; border: none; background: transparent; color: #e2e8f0;
        width: 38px; height: 38px; border-radius: 999px; display: flex; align-items: center; justify-content: center;
        cursor: pointer; transition: background 0.15s, color 0.15s;
      }
      .vx-pill-btn:hover { background: rgba(148, 163, 184, 0.18); color: #ffffff; }
      .vx-pill-mic.listening { background: #ef4444; color: #fff; animation: vx-pulse 1.2s infinite; }
      .vx-pill-mic.processing { background: #f59e0b; color: #0f172a; }
      .vx-pill-sep { width: 1px; height: 20px; background: rgba(148, 163, 184, 0.25); margin: 0 2px; }

      .vx-panel {
        pointer-events: auto;
        position: fixed;
        background: rgba(15, 23, 42, 0.97);
        color: #f1f5f9;
        border-top: 1px solid rgba(96, 165, 250, 0.35);
        box-shadow: 0 -10px 38px rgba(0, 0, 0, 0.55);
        backdrop-filter: blur(14px);
        display: flex;
        flex-direction: column;
        font-size: 14px;
      }
      .vx-panel.docked {
        left: 0; right: 0; bottom: 0; width: 100%;
        border-radius: 14px 14px 0 0;
        padding: 8px 12px 10px;
      }
      .vx-panel.floating {
        width: min(820px, calc(100vw - 24px));
        border: 1px solid rgba(96, 165, 250, 0.42);
        border-radius: 16px;
        padding: 8px 12px 10px;
        box-shadow: 0 18px 50px rgba(0, 0, 0, 0.65);
      }

      .vx-topbar {
        display: flex; align-items: center; justify-content: space-between; gap: 8px;
        padding-bottom: 6px; border-bottom: 1px solid rgba(148, 163, 184, 0.16);
        flex-wrap: wrap;
      }
      .vx-panel.floating .vx-topbar { cursor: grab; }
      .vx-panel.floating .vx-topbar:active { cursor: grabbing; }

      .vx-top-left { display: flex; align-items: center; gap: 10px; flex: 1; min-width: 200px; }
      .vx-top-right { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; }

      .vx-mic-btn {
        appearance: none; border: none; border-radius: 999px;
        background: linear-gradient(135deg, #2563eb, #4f46e5);
        color: #fff; padding: 7px 14px; height: 36px;
        display: inline-flex; align-items: center; gap: 8px;
        cursor: pointer; font-weight: 600;
        box-shadow: 0 4px 14px rgba(37, 99, 235, 0.4);
        transition: transform 0.1s, background 0.15s;
      }
      .vx-mic-btn:hover { filter: brightness(1.1); }
      .vx-mic-btn:active { transform: scale(0.96); }
      .vx-mic-btn.listening {
        background: linear-gradient(135deg, #ef4444, #dc2626);
        box-shadow: 0 0 0 3px rgba(239, 68, 68, 0.35);
      }
      .vx-mic-btn.processing {
        background: linear-gradient(135deg, #f59e0b, #d97706);
        color: #0f172a;
      }

      .vx-wave { display: inline-flex; align-items: center; gap: 2.5px; height: 22px; }
      .vx-wave i {
        display: block; width: 3px; height: 4px; border-radius: 2px;
        background: rgba(255,255,255,0.9); transition: height 0.08s ease;
      }

      .vx-status-wrap { flex: 1; min-width: 120px; overflow: hidden; }
      .vx-status-text {
        font-size: 13px; color: #94a3b8; white-space: nowrap; overflow: hidden; text-overflow: ellipsis;
      }
      .vx-status-text.listening { color: #fca5a5; font-weight: 500; }
      .vx-status-text.interim { color: #f8fafc; font-weight: 500; font-style: italic; }
      .vx-status-text.processing { color: #fbbf24; font-weight: 600; }
      .vx-status-text.banner { color: #34d399; font-weight: 600; }

      .vx-mode-group, .vx-nav-tabs {
        display: inline-flex; background: rgba(30, 41, 59, 0.9);
        border: 1px solid rgba(148, 163, 184, 0.2); border-radius: 8px; padding: 2px; gap: 2px;
      }
      .vx-mode-btn, .vx-tab-btn {
        appearance: none; border: none; background: transparent; color: #94a3b8;
        font-size: 12px; font-weight: 600; padding: 5px 9px; border-radius: 6px; cursor: pointer;
        transition: background 0.12s, color 0.12s;
      }
      .vx-mode-btn:hover, .vx-tab-btn:hover { color: #f8fafc; }
      .vx-mode-btn.active { background: #3b82f6; color: #fff; }
      .vx-tab-btn.active { background: rgba(148, 163, 184, 0.24); color: #fff; }

      .vx-chip-toggle {
        appearance: none; border: 1px solid rgba(148, 163, 184, 0.25);
        background: rgba(30, 41, 59, 0.9); color: #cbd5e1;
        font-size: 12px; font-weight: 600; padding: 5px 10px; border-radius: 8px; cursor: pointer;
      }
      .vx-chip-toggle.active {
        background: rgba(16, 185, 129, 0.22); border-color: #10b981; color: #6ee7b7;
      }

      .vx-icon-btn {
        appearance: none; border: 1px solid rgba(148, 163, 184, 0.2);
        background: rgba(30, 41, 59, 0.9); color: #cbd5e1;
        width: 30px; height: 30px; border-radius: 8px; cursor: pointer;
        display: inline-flex; align-items: center; justify-content: center; font-size: 14px;
      }
      .vx-icon-btn:hover { background: rgba(71, 85, 105, 0.8); color: #fff; }
      .vx-close-btn:hover { background: rgba(239, 68, 68, 0.35); color: #fecaca; }

      .vx-suggest-bar {
        display: flex; align-items: center; gap: 6px; padding: 6px 0;
        overflow-x: auto; min-height: 38px; scrollbar-width: none;
      }
      .vx-suggest-bar::-webkit-scrollbar { display: none; }
      .vx-sug-chip {
        appearance: none; border: 1px solid rgba(148, 163, 184, 0.22);
        background: rgba(30, 41, 59, 0.85); color: #e2e8f0;
        padding: 4px 11px; border-radius: 999px; font-size: 12.5px; font-weight: 500;
        cursor: pointer; white-space: nowrap; transition: background 0.12s;
      }
      .vx-sug-chip:hover { background: rgba(59, 130, 246, 0.32); border-color: #60a5fa; color: #fff; }
      .vx-sug-fix { background: rgba(16, 185, 129, 0.16); border-color: rgba(52, 211, 153, 0.45); color: #a7f3d0; }
      .vx-sug-ai { background: rgba(139, 92, 246, 0.22); border-color: rgba(167, 139, 250, 0.5); color: #ddd6fe; }
      .vx-sug-action { background: rgba(59, 130, 246, 0.2); border-color: rgba(96, 165, 250, 0.45); color: #bfdbfe; }
      .vx-sug-muted { background: rgba(30, 41, 59, 0.5); color: #94a3b8; }

      .vx-body { width: 100%; max-width: 1040px; margin: 0 auto; }

      .vx-row { display: flex; gap: 5px; margin-bottom: 5px; justify-content: center; }
      .vx-row:last-child { margin-bottom: 0; }
      .vx-key {
        appearance: none; border: 1px solid rgba(148, 163, 184, 0.18);
        background: #1e293b; color: #f8fafc;
        border-radius: 8px; flex: 1; height: 42px; min-width: 32px;
        font-size: 16px; font-weight: 500; cursor: pointer;
        display: flex; align-items: center; justify-content: center;
        box-shadow: 0 2px 0 rgba(0, 0, 0, 0.38);
        transition: background 0.06s, transform 0.05s;
      }
      .vx-panel[data-size="compact"] .vx-key { height: 34px; font-size: 14px; }
      .vx-panel[data-size="large"] .vx-key { height: 50px; font-size: 18px; }
      .vx-key-num { height: 34px !important; font-size: 13.5px !important; background: #172033; color: #cbd5e1; }
      .vx-key:hover { background: #334155; }
      .vx-key:active { background: #3b82f6; color: #fff; transform: translateY(1px); }
      .vx-key-fn { background: #0f172a; color: #cbd5e1; font-size: 14px; font-weight: 600; }
      .vx-key-wide { flex: 1.55; }
      .vx-key-med { flex: 1.25; }
      .vx-key-space { flex: 4.8; font-size: 13px; color: #94a3b8; }
      .vx-key-enter { background: #2563eb; color: #fff; border-color: #3b82f6; }
      .vx-key-enter:hover { background: #1d4ed8; }
      .vx-key.active { background: #3b82f6; color: #fff; }
      .vx-key.locked { background: #10b981; color: #052e16; }

      .vx-card-grid {
        display: grid; grid-template-columns: repeat(auto-fill, minmax(190px, 1fr));
        gap: 8px; max-height: 215px; overflow-y: auto; padding: 4px 2px;
      }
      .vx-snippet-card {
        appearance: none; text-align: left; border: 1px solid rgba(148, 163, 184, 0.2);
        background: #1e293b; color: #f8fafc; border-radius: 10px; padding: 10px; cursor: pointer;
      }
      .vx-snippet-card:hover { background: #334155; border-color: #60a5fa; }
      .vx-sn-label { font-weight: 700; font-size: 13px; color: #93c5fd; margin-bottom: 4px; }
      .vx-sn-text { font-size: 12px; color: #cbd5e1; display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical; overflow: hidden; }
      .vx-sn-add { border-style: dashed; background: rgba(30, 41, 59, 0.5); }

      .vx-hist-list { display: flex; flex-direction: column; gap: 6px; max-height: 215px; overflow-y: auto; padding: 2px; }
      .vx-hist-item {
        background: #1e293b; border: 1px solid rgba(148, 163, 184, 0.16);
        border-radius: 9px; padding: 8px 10px; display: flex; align-items: center; justify-content: space-between; gap: 10px;
      }
      .vx-hist-text { font-size: 13px; color: #f1f5f9; flex: 1; word-break: break-word; }
      .vx-hist-actions { display: flex; align-items: center; gap: 6px; flex-shrink: 0; }
      .vx-hist-meta { font-size: 11px; color: #94a3b8; }
      .vx-mini-btn {
        appearance: none; border: 1px solid rgba(96, 165, 250, 0.35); background: rgba(37, 99, 235, 0.22);
        color: #bfdbfe; border-radius: 6px; padding: 4px 9px; font-size: 11.5px; font-weight: 600; cursor: pointer;
      }
      .vx-mini-btn:hover { background: #2563eb; color: #fff; }
      .vx-empty { padding: 28px; text-align: center; color: #94a3b8; font-size: 13px; }

      .vx-teach-box { display: grid; grid-template-columns: 1.35fr 1fr; gap: 14px; padding: 8px 2px 12px; }
      @media (max-width: 720px) { .vx-teach-box { grid-template-columns: 1fr; } }
      .vx-teach-col { background: #1e293b; border: 1px solid rgba(148, 163, 184, 0.18); border-radius: 10px; padding: 12px; }
      .vx-teach-title { font-size: 13.5px; font-weight: 700; color: #f8fafc; margin-bottom: 3px; }
      .vx-teach-sub { font-size: 12px; color: #94a3b8; margin-bottom: 10px; }
      .vx-teach-row { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; }
      .vx-arrow { color: #60a5fa; font-weight: 700; }
      .vx-input {
        flex: 1; min-width: 110px; background: #0f172a; color: #f8fafc;
        border: 1px solid rgba(148, 163, 184, 0.3); border-radius: 7px; padding: 7px 9px; font-size: 13px; outline: none;
      }
      .vx-input:focus { border-color: #60a5fa; }
      .vx-primary-btn {
        appearance: none; border: none; background: #2563eb; color: #fff;
        border-radius: 7px; padding: 8px 13px; font-size: 12.5px; font-weight: 600; cursor: pointer; white-space: nowrap;
      }
      .vx-primary-btn:hover { background: #1d4ed8; }

      @keyframes vx-pulse {
        0% { box-shadow: 0 0 0 0 rgba(239, 68, 68, 0.65); }
        70% { box-shadow: 0 0 0 10px rgba(239, 68, 68, 0); }
        100% { box-shadow: 0 0 0 0 rgba(239, 68, 68, 0); }
      }
    `;
  }

  // ==================== INIT ====================
  (async function init() {
    const res = await sendBg({ type: 'GET_SETTINGS' });
    if (res && res.ok && res.settings) {
      settings = res.settings;
    }
    createUI();
    syncToolbarState();
  })();
})();
