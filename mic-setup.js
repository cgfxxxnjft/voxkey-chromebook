(() => {
  'use strict';
  const btn = document.getElementById('allow-btn');
  const statusEl = document.getElementById('status');
  const openSettings = document.getElementById('open-settings');
  const closeTab = document.getElementById('close-tab');

  function setStatus(text, kind) {
    statusEl.textContent = text;
    statusEl.className = `status show ${kind || ''}`;
  }

  btn.addEventListener('click', async () => {
    btn.disabled = true;
    btn.textContent = 'Waiting for Chrome permission...';
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      for (const t of stream.getTracks()) t.stop();
      chrome.runtime.sendMessage({ type: 'UPDATE_SETTINGS', partial: { micPermissionGranted: true } });
      btn.classList.add('ok');
      btn.textContent = '✓ Microphone Enabled!';
      setStatus('All set! You can close this tab and use VoxKey AI on any website now.', 'good');
    } catch (err) {
      btn.disabled = false;
      btn.textContent = 'Try Again — Enable Microphone';
      setStatus(`Microphone was blocked (${err.name || err.message}). Click the lock/tune icon in Chrome's address bar above and set Microphone to Allow.`, 'bad');
    }
  });

  openSettings.addEventListener('click', () => chrome.runtime.openOptionsPage());
  closeTab.addEventListener('click', () => window.close());
})();
