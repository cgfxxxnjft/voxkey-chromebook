(() => {
  'use strict';
  const toggleKbBtn = document.getElementById('toggle-kb');
  const engineBadge = document.getElementById('engine-badge');
  const scratchpad = document.getElementById('scratchpad');
  const popupMicBtn = document.getElementById('popup-mic');
  const copyBtn = document.getElementById('copy-btn');
  const clearBtn = document.getElementById('clear-btn');
  const statusEl = document.getElementById('popup-status');
  const micSetupBtn = document.getElementById('mic-setup-btn');
  const optionsBtn = document.getElementById('options-btn');

  let listening = false;

  function engineName(code) {
    if (code === 'deepgram') return 'Deepgram Nova-3';
    if (code === 'groq') return 'Groq Whisper AI';
    return 'Instant Free';
  }

  function setStatus(msg, good = false) {
    statusEl.textContent = msg;
    statusEl.className = good ? 'hint good' : 'hint';
  }

  chrome.runtime.sendMessage({ type: 'GET_SETTINGS' }, (res) => {
    if (res && res.ok && res.settings) {
      const s = res.settings;
      const ai = s.hasGroqKey && s.aiProofreadEnabled ? ' + AI' : '';
      engineBadge.textContent = `${engineName(s.resolvedEngine)}${ai}`;
    }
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
      chrome.runtime.sendMessage({ type: 'STOP_VOICE' });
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
        popupMicBtn.textContent = '✨ Cleaning...';
        setStatus('AI matching your accent...');
      }
    }
    if (msg.type === 'VOICE_INTERIM' && msg.text) {
      setStatus(`Hearing: "${msg.text}"`);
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
  });
})();
