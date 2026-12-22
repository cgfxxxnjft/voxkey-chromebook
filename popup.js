(() => {
  'use strict';
  const toggleKbBtn = document.getElementById('toggle-kb');
  const engineBadge = document.getElementById('engine-badge');
  const quickKeyCard = document.getElementById('quick-key-card');
  const qkInput = document.getElementById('qk-input');
  const qkSave = document.getElementById('qk-save');
  const qkMsg = document.getElementById('qk-msg');
  const scratchpad = document.getElementById('scratchpad');
  const popupMicBtn = document.getElementById('popup-mic');
  const copyBtn = document.getElementById('copy-btn');
  const clearBtn = document.getElementById('clear-btn');
  const statusEl = document.getElementById('popup-status');
  const micSetupBtn = document.getElementById('mic-setup-btn');
  const optionsBtn = document.getElementById('options-btn');

  let listening = false;

  function engineName(code) {
    if (code === 'deepgram') return 'Nova-3 Live';
    if (code === 'groq') return 'Whisper AI';
    return 'Browser Mic';
  }

  function setStatus(msg, good = false) {
    statusEl.textContent = msg;
    statusEl.className = good ? 'hint good' : 'hint';
  }

  function refreshBadge(s) {
    if (!s) return;
    const ai = s.hasGroqKey && s.aiProofreadEnabled ? ' + AI' : '';
    engineBadge.textContent = `${engineName(s.resolvedEngine)}${ai}`;
    engineBadge.className = s.hasGroqKey || s.hasDeepgramKey ? 'badge pro' : 'badge';
    if (!s.hasGroqKey) {
      quickKeyCard.classList.remove('hidden');
    } else {
      quickKeyCard.classList.add('hidden');
    }
  }

  chrome.runtime.sendMessage({ type: 'GET_SETTINGS' }, (res) => {
    if (res && res.ok && res.settings) refreshBadge(res.settings);
  });

  qkSave.addEventListener('click', () => {
    const key = qkInput.value.trim();
    if (!key) {
      qkMsg.textContent = 'Paste your gsk_... key first.';
      qkMsg.className = 'qk-msg err';
      return;
    }
    qkSave.disabled = true;
    qkMsg.textContent = 'Verifying Groq key...';
    qkMsg.className = 'qk-msg';
    chrome.runtime.sendMessage({ type: 'TEST_API_KEY', provider: 'groq', key }, (res) => {
      if (res && res.ok) {
        chrome.runtime.sendMessage({ type: 'UPDATE_SETTINGS', partial: { groqApiKey: key } }, (saved) => {
          qkMsg.textContent = '✓ Whisper AI + Accent Brain Activated!';
          qkMsg.className = 'qk-msg ok';
          setStatus('Whisper AI activated permanently!', true);
          if (saved && saved.settings) {
            setTimeout(() => refreshBadge(saved.settings), 900);
          }
        });
      } else {
        qkSave.disabled = false;
        qkMsg.textContent = (res && res.message) || 'Key verification failed.';
        qkMsg.className = 'qk-msg err';
      }
    });
  });

  toggleKbBtn.addEventListener('click', async () => {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    if (!tab || !tab.id || !/^https?:/.test(tab.url || '')) {
      setStatus('On-screen keyboard works on regular websites. Use the Scratchpad below on Chrome system pages!');
      return;
    }
    chrome.tabs.sendMessage(tab.id, { type: 'TOGGLE_KEYBOARD' }, async () => {
      if (chrome.runtime.lastError) {
        try {
          await chrome.scripting.executeScript({
            target: { tabId: tab.id },
            files: ['shared/accent-engine.js', 'content.js']
          });
          setTimeout(() => {
            chrome.tabs.sendMessage(tab.id, { type: 'OPEN_KEYBOARD' }, () => window.close());
          }, 120);
        } catch (_) {
          setStatus('Refresh this tab once so VoxKey can attach to it!');
        }
      } else {
        window.close();
      }
    });
  });

  popupMicBtn.addEventListener('click', () => {
    if (listening) {
      chrome.runtime.sendMessage({ type: 'STOP_VOICE', discard: false });
      listening = false;
      popupMicBtn.className = 'btn mic';
      popupMicBtn.textContent = '🎤 Start Voice';
      return;
    }
    listening = true;
    popupMicBtn.className = 'btn mic listening';
    popupMicBtn.textContent = '⏹ Stop Voice';
    setStatus('Listening... speak now!');
    chrome.runtime.sendMessage({
      type: 'START_VOICE',
      fromPopup: true,
      pageContext: scratchpad.value.slice(-140)
    }, (res) => {
      if (chrome.runtime.lastError || !res || !res.ok) {
        listening = false;
        popupMicBtn.className = 'btn mic';
        popupMicBtn.textContent = '🎤 Start Voice';
      }
    });
  });

  copyBtn.addEventListener('click', async () => {
    if (!scratchpad.value.trim()) return;
    await navigator.clipboard.writeText(scratchpad.value);
    setStatus('Copied! Press Ctrl+V anywhere.', true);
  });

  clearBtn.addEventListener('click', () => {
    scratchpad.value = '';
    setStatus('Cleared.');
  });

  micSetupBtn.addEventListener('click', () => {
    chrome.runtime.sendMessage({ type: 'OPEN_MIC_SETUP' });
  });

  optionsBtn.addEventListener('click', () => {
    chrome.runtime.openOptionsPage();
  });

  chrome.runtime.onMessage.addListener((msg) => {
    if (!msg || msg.target !== 'popup') return;
    if (msg.type === 'VOICE_STATE') {
      if (msg.state === 'idle') {
        listening = false;
        popupMicBtn.className = 'btn mic';
        popupMicBtn.textContent = '🎤 Start Voice';
      } else if (msg.state === 'processing') {
        popupMicBtn.className = 'btn mic processing';
        popupMicBtn.textContent = '⚡ Dropping...';
        setStatus('Dropping your clean words...');
      }
    }
    if (msg.type === 'VOICE_INTERIM' && msg.text) {
      const tail = msg.text.length > 72 ? '…' + msg.text.slice(-71).trimStart() : msg.text;
      setStatus(`🔴 ${tail}`);
    }
    if (msg.type === 'VOICE_ERROR') {
      setStatus(msg.message || 'Voice error');
    }
    if (msg.type === 'VOICE_COMMIT' && msg.text) {
      const sep = scratchpad.value && !/\s$/.test(scratchpad.value) ? ' ' : '';
      scratchpad.value += sep + msg.text;
      navigator.clipboard.writeText(scratchpad.value).catch(() => {});
      setStatus('Typed & auto-copied to clipboard!', true);
    }
    if (msg.type === 'VOICE_UPGRADE' && msg.textChanged && msg.originalText && msg.upgradedText) {
      const idx = scratchpad.value.lastIndexOf(msg.originalText);
      if (idx >= 0) {
        scratchpad.value =
          scratchpad.value.slice(0, idx) +
          msg.upgradedText +
          scratchpad.value.slice(idx + msg.originalText.length);
        navigator.clipboard.writeText(scratchpad.value).catch(() => {});
        setStatus('✨ AI Accent-Fixed & re-copied!', true);
      }
    }
  });
})();
