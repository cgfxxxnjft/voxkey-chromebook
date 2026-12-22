(() => {
  'use strict';
  const $ = (id) => document.getElementById(id);
  let settings = { ...window.VoxKeyEngine.DEFAULT_SETTINGS };

  const toastEl = $('toast');
  let toastTimer = null;
  function showToast(msg = 'Saved!') {
    toastEl.textContent = msg;
    toastEl.classList.add('show');
    if (toastTimer) clearTimeout(toastTimer);
    toastTimer = setTimeout(() => toastEl.classList.remove('show'), 2200);
  }

  function sendBg(msg) {
    return new Promise((resolve) => {
      chrome.runtime.sendMessage(msg, (r) => resolve(r || { ok: false }));
    });
  }

  function renderAll() {
    $('groq-key').value = settings.groqApiKey || '';
    $('dg-key').value = settings.deepgramApiKey || '';
    $('engine-select').value = settings.engine || 'auto';
    $('mode-select').value = settings.aiMode || 'clean';
    $('native-lang').value = settings.nativeLanguage || '';
    const rawSec = String(settings.autoStopSilenceSec ?? 1.1);
    $('silence-sec').value = ['1.1', '1.8', '2.8', '0'].includes(rawSec) ? rawSec : '1.1';
    $('ai-proofread').checked = Boolean(settings.aiProofreadEnabled);
    $('esl-rescue').checked = Boolean(settings.eslRescueEnabled);
    $('voice-cmds').checked = Boolean(settings.voiceCommandsEnabled);
    $('dock-mode').value = settings.dockMode || 'docked';
    $('key-size').value = settings.keySize || 'medium';
    $('auto-lift').checked = settings.autoLiftPage !== false;
    $('show-pill').checked = Boolean(settings.showLauncherPill);
    $('auto-open').checked = Boolean(settings.autoOpenOnFocus);

    renderWords();
    renderRules();
    renderSnippets();
  }

  function renderWords() {
    const wrap = $('words-chips');
    wrap.innerHTML = '';
    for (const word of (settings.personalWords || [])) {
      const chip = document.createElement('span');
      chip.className = 'chip';
      const txt = document.createElement('span');
      txt.textContent = word;
      const del = document.createElement('button');
      del.type = 'button';
      del.textContent = '×';
      del.title = 'Remove word';
      del.addEventListener('click', async () => {
        settings.personalWords = settings.personalWords.filter(w => w !== word);
        await savePartial({ personalWords: settings.personalWords });
        renderWords();
      });
      chip.append(txt, del);
      wrap.appendChild(chip);
    }
  }

  function renderRules() {
    const wrap = $('rules-list');
    wrap.innerHTML = '';
    const rules = settings.accentRules || [];
    if (rules.length === 0) {
      wrap.innerHTML = '<div style="color:#64748b;font-size:13px;">No custom accent rules yet — add one above or tap "Fix & Teach" on the keyboard anytime!</div>';
      return;
    }
    rules.forEach((r, idx) => {
      const row = document.createElement('div');
      row.className = 'rule-item';
      const pair = document.createElement('div');
      pair.className = 'rule-pair';
      pair.innerHTML = `<span class="rule-wrong"></span> → <strong></strong>`;
      pair.querySelector('.rule-wrong').textContent = r.wrong;
      pair.querySelector('strong').textContent = r.right;

      const del = document.createElement('button');
      del.type = 'button';
      del.className = 'btn danger';
      del.textContent = 'Remove';
      del.addEventListener('click', async () => {
        settings.accentRules.splice(idx, 1);
        await savePartial({ accentRules: settings.accentRules });
        renderRules();
      });
      row.append(pair, del);
      wrap.appendChild(row);
    });
  }

  function renderSnippets() {
    const wrap = $('snippets-list');
    wrap.innerHTML = '';
    const list = settings.snippets || [];
    list.forEach((sn, idx) => {
      const row = document.createElement('div');
      row.className = 'rule-item';
      const left = document.createElement('div');
      left.innerHTML = `<strong style="color:#93c5fd;"></strong> — <span style="color:#cbd5e1;"></span>`;
      left.querySelector('strong').textContent = sn.label;
      left.querySelector('span').textContent = sn.text;

      const del = document.createElement('button');
      del.type = 'button';
      del.className = 'btn danger';
      del.textContent = 'Remove';
      del.addEventListener('click', async () => {
        settings.snippets.splice(idx, 1);
        await savePartial({ snippets: settings.snippets });
        renderSnippets();
      });
      row.append(left, del);
      wrap.appendChild(row);
    });
  }

  async function savePartial(partial) {
    const res = await sendBg({ type: 'UPDATE_SETTINGS', partial, includeSecrets: true });
    if (res && res.ok && res.settings) {
      settings = res.settings;
      showToast('Saved!');
    }
  }

  async function collectAndSaveAll() {
    await savePartial({
      groqApiKey: $('groq-key').value.trim(),
      deepgramApiKey: $('dg-key').value.trim(),
      engine: $('engine-select').value,
      aiMode: $('mode-select').value,
      nativeLanguage: $('native-lang').value.trim(),
      autoStopSilenceSec: Number($('silence-sec').value),
      aiProofreadEnabled: $('ai-proofread').checked,
      eslRescueEnabled: $('esl-rescue').checked,
      voiceCommandsEnabled: $('voice-cmds').checked,
      dockMode: $('dock-mode').value,
      keySize: $('key-size').value,
      showLauncherPill: $('show-pill').checked,
      autoOpenOnFocus: $('auto-open').checked
    });
  }

  $('save-all-btn').addEventListener('click', collectAndSaveAll);
  $('mic-test-btn').addEventListener('click', () => sendBg({ type: 'OPEN_MIC_SETUP' }));

  $('test-groq').addEventListener('click', async () => {
    const key = $('groq-key').value.trim();
    const msgEl = $('groq-msg');
    msgEl.textContent = 'Testing Groq key...';
    msgEl.className = 'msg';
    const res = await sendBg({ type: 'TEST_API_KEY', provider: 'groq', key });
    msgEl.textContent = res.message || '';
    msgEl.className = `msg ${res.ok ? 'ok' : 'err'}`;
    if (res.ok) {
      await savePartial({ groqApiKey: key });
    }
  });

  $('test-dg').addEventListener('click', async () => {
    const key = $('dg-key').value.trim();
    const msgEl = $('dg-msg');
    msgEl.textContent = 'Testing Deepgram key...';
    msgEl.className = 'msg';
    const res = await sendBg({ type: 'TEST_API_KEY', provider: 'deepgram', key });
    msgEl.textContent = res.message || '';
    msgEl.className = `msg ${res.ok ? 'ok' : 'err'}`;
    if (res.ok) {
      await savePartial({ deepgramApiKey: key });
    }
  });

  $('add-word-btn').addEventListener('click', async () => {
    const val = $('new-word').value.trim();
    if (!val) return;
    if (!settings.personalWords.some(w => w.toLowerCase() === val.toLowerCase())) {
      settings.personalWords.unshift(val);
      await savePartial({ personalWords: settings.personalWords });
      renderWords();
    }
    $('new-word').value = '';
  });

  $('add-rule-btn').addEventListener('click', async () => {
    const wrong = $('rule-wrong').value.trim();
    const right = $('rule-right').value.trim();
    if (!wrong || !right) return;
    const idx = settings.accentRules.findIndex(r => r.wrong.toLowerCase() === wrong.toLowerCase());
    if (idx >= 0) settings.accentRules[idx] = { wrong, right, count: (settings.accentRules[idx].count || 1) + 1 };
    else settings.accentRules.unshift({ wrong, right, count: 1 });
    await savePartial({ accentRules: settings.accentRules });
    $('rule-wrong').value = '';
    $('rule-right').value = '';
    renderRules();
  });

  $('add-sn-btn').addEventListener('click', async () => {
    const label = $('sn-label').value.trim();
    const text = $('sn-text').value.trim();
    if (!label || !text) return;
    settings.snippets.push({ label, text });
    await savePartial({ snippets: settings.snippets });
    $('sn-label').value = '';
    $('sn-text').value = '';
    renderSnippets();
  });

  // Auto-save on toggle/dropdown change so user never forgets to click Save!
  ['engine-select', 'mode-select', 'silence-sec', 'ai-proofread', 'esl-rescue', 'voice-cmds', 'dock-mode', 'key-size', 'auto-lift', 'show-pill', 'auto-open']
    .forEach((id) => $(id).addEventListener('change', collectAndSaveAll));

  $('sync-brain-btn').addEventListener('click', async () => {
    const msgEl = $('update-msg');
    const dlLink = $('update-dl-link');
    msgEl.textContent = 'Syncing AI Brain & checking for updates...';
    msgEl.className = 'msg';
    const res = await sendBg({ type: 'SYNC_BRAIN_CONFIG' });
    msgEl.textContent = res.message || 'Done.';
    msgEl.className = `msg ${res.ok ? 'ok' : 'err'}`;
    if (res.hasUpdate && res.downloadUrl) {
      dlLink.href = res.downloadUrl;
      dlLink.style.display = 'inline-block';
    }
  });

  $('export-btn').addEventListener('click', () => {
    const backup = {
      exportedAt: new Date().toISOString(),
      personalWords: settings.personalWords || [],
      accentRules: settings.accentRules || [],
      snippets: settings.snippets || [],
      nativeLanguage: settings.nativeLanguage || '',
      aiMode: settings.aiMode || 'clean',
      eslRescueEnabled: Boolean(settings.eslRescueEnabled)
    };
    const blob = new Blob([JSON.stringify(backup, null, 2)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = 'voxkey-accent-memory-backup.json';
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
    showToast('Backup downloaded!');
  });

  $('import-btn').addEventListener('click', () => $('import-file').click());
  $('import-file').addEventListener('change', async (e) => {
    const file = e.target.files && e.target.files[0];
    if (!file) return;
    try {
      const data = JSON.parse(await file.text());
      await savePartial({
        personalWords: Array.isArray(data.personalWords) ? data.personalWords : settings.personalWords,
        accentRules: Array.isArray(data.accentRules) ? data.accentRules : settings.accentRules,
        snippets: Array.isArray(data.snippets) ? data.snippets : settings.snippets,
        nativeLanguage: typeof data.nativeLanguage === 'string' ? data.nativeLanguage : settings.nativeLanguage
      });
      renderAll();
      showToast('Accent Memory restored!');
    } catch (_) {
      showToast('Invalid backup file');
    }
    e.target.value = '';
  });

  (async () => {
    const res = await sendBg({ type: 'GET_SETTINGS', includeSecrets: true });
    if (res && res.ok && res.settings) settings = res.settings;
    if (res && res.version && $('ext-ver')) $('ext-ver').textContent = `v${res.version}`;
    renderAll();
  })();
})();
