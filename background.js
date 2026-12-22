/**
 * VoxKey AI — Background Service Worker (Manifest V3)
 * Coordinates:
 *  - Offscreen audio engine lifecycle
 *  - Groq Whisper Large v3 Turbo / v3 speech transcription (with auto-fallback)
 *  - Groq AI Context Proofreader (Exact / Clean / Polish + ESL Mixed-Language Rescue)
 *  - Self-Learning Personal Accent Memory + Dictation History Vault
 *  - Keyboard shortcuts & Tab/Popup routing
 */
import './shared/accent-engine.js';

const Engine = globalThis.VoxKeyEngine;

let activeSession = {
  targetType: null, // 'tab' | 'popup'
  tabId: null,
  pageContext: '',
  isListening: false,
  resolvedEngine: 'browser'
};

// ==================== STORAGE HELPERS ====================
async function getSettings() {
  const stored = await chrome.storage.local.get('voxkey_settings');
  return { ...Engine.DEFAULT_SETTINGS, ...(stored.voxkey_settings || {}) };
}

async function saveSettings(partial) {
  const current = await getSettings();
  const next = { ...current, ...partial };
  await chrome.storage.local.set({ voxkey_settings: next });
  broadcastSettings(next);
  return next;
}

function broadcastSettings(settings) {
  // Never leak raw API keys to content scripts; only pass boolean flags + safe settings!
  const safeSettings = sanitizeForContent(settings);
  chrome.tabs.query({}, (tabs) => {
    for (const tab of tabs) {
      if (tab.id) {
        chrome.tabs.sendMessage(tab.id, { type: 'SETTINGS_UPDATED', settings: safeSettings }).catch(() => {});
      }
    }
  });
}

function sanitizeForContent(settings) {
  const copy = { ...settings };
  copy.hasGroqKey = Boolean(settings.groqApiKey && settings.groqApiKey.trim());
  copy.hasDeepgramKey = Boolean(settings.deepgramApiKey && settings.deepgramApiKey.trim());
  copy.resolvedEngine = resolveEngine(settings);
  delete copy.groqApiKey;
  delete copy.deepgramApiKey;
  return copy;
}

function resolveEngine(settings) {
  const hasGroq = Boolean(settings.groqApiKey && settings.groqApiKey.trim());
  const hasDg = Boolean(settings.deepgramApiKey && settings.deepgramApiKey.trim());
  const pref = settings.engine || 'auto';

  if (pref === 'deepgram' && hasDg) return 'deepgram';
  if (pref === 'groq' && hasGroq) return 'groq';
  if (pref === 'browser') return 'browser';

  // Auto mode priority: Deepgram Nova-3 live -> Groq Whisper Turbo -> Browser Built-in
  if (hasDg) return 'deepgram';
  if (hasGroq) return 'groq';
  return 'browser';
}

// ==================== OFFSCREEN LIFECYCLE (ZERO IDLE RAM!) ====================
const BRAIN_CONFIG_URL = 'https://raw.githubusercontent.com/cgfxxxnjft/voxkey-chromebook/main/brain-config.json';
const DEFAULT_BRAIN_CONFIG = {
  configVersion: 1,
  latestExtensionVersion: chrome.runtime.getManifest().version,
  downloadUrl: 'https://github.com/cgfxxxnjft/voxkey-chromebook/archive/refs/heads/main.zip',
  groqWhisperModels: ['whisper-large-v3-turbo', 'whisper-large-v3'],
  groqChatModels: [
    { id: 'qwen/qwen3.8-27b', extra: { reasoning_effort: 'none', max_completion_tokens: 450 } },
    { id: 'openai/gpt-oss-120b', extra: { reasoning_effort: 'low', include_reasoning: false, max_completion_tokens: 1400 } },
    { id: 'openai/gpt-oss-20b', extra: { reasoning_effort: 'low', include_reasoning: false, max_completion_tokens: 1400 } }
  ],
  deepgramModel: 'nova-3'
};

let offscreenCloseTimer = null;

function cancelOffscreenClose() {
  if (offscreenCloseTimer) {
    clearTimeout(offscreenCloseTimer);
    offscreenCloseTimer = null;
  }
}

function scheduleOffscreenClose(delayMs = 12000) {
  cancelOffscreenClose();
  offscreenCloseTimer = setTimeout(async () => {
    if (activeSession.isListening) return;
    try {
      await chrome.offscreen.closeDocument();
    } catch (_) {}
  }, delayMs);
}

async function getBrainConfig() {
  const stored = await chrome.storage.local.get('voxkey_brain_config');
  return { ...DEFAULT_BRAIN_CONFIG, ...(stored.voxkey_brain_config || {}) };
}

async function syncRemoteBrainConfig() {
  const currentVersion = chrome.runtime.getManifest().version;
  try {
    const res = await fetch(`${BRAIN_CONFIG_URL}?t=${Date.now()}`, { cache: 'no-store' });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const remote = await res.json();
    const merged = { ...DEFAULT_BRAIN_CONFIG, ...remote, syncedAt: Date.now() };
    await chrome.storage.local.set({ voxkey_brain_config: merged });
    const hasUpdate = isNewerVersion(remote.latestExtensionVersion, currentVersion);
    return {
      ok: true,
      currentVersion,
      latestVersion: remote.latestExtensionVersion || currentVersion,
      hasUpdate,
      downloadUrl: merged.downloadUrl,
      configVersion: merged.configVersion,
      message: hasUpdate
        ? `AI Brain synced! New extension update v${remote.latestExtensionVersion} is ready to download.`
        : `AI Brain synced (v${merged.configVersion})! You are on the latest VoxKey v${currentVersion}.`
    };
  } catch (err) {
    return {
      ok: false,
      currentVersion,
      message: `Could not reach update server (${err.message || err}). Your local AI Brain still works normally!`
    };
  }
}

function isNewerVersion(remoteVer, localVer) {
  const a = String(remoteVer || '0').split('.').map(Number);
  const b = String(localVer || '0').split('.').map(Number);
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    const diff = (a[i] || 0) - (b[i] || 0);
    if (diff > 0) return true;
    if (diff < 0) return false;
  }
  return false;
}

async function ensureOffscreen() {
  cancelOffscreenClose();
  const url = chrome.runtime.getURL('offscreen.html');
  if (chrome.runtime.getContexts) {
    const existing = await chrome.runtime.getContexts({
      contextTypes: ['OFFSCREEN_DOCUMENT'],
      documentUrls: [url]
    });
    if (existing.length > 0) return;
  }
  try {
    await chrome.offscreen.createDocument({
      url: 'offscreen.html',
      reasons: ['USER_MEDIA'],
      justification: 'Capture microphone audio cleanly across tabs for VoxKey AI voice dictation.'
    });
  } catch (err) {
    if (!String(err.message || err).includes('single offscreen')) {
      throw err;
    }
  }
}

async function routeToTarget(payload) {
  if (activeSession.targetType === 'tab' && activeSession.tabId != null) {
    chrome.tabs.sendMessage(activeSession.tabId, payload).catch(() => {});
  } else if (activeSession.targetType === 'popup') {
    chrome.runtime.sendMessage({ target: 'popup', ...payload }).catch(() => {});
  }
}

// ==================== GROQ WHISPER TRANSCRIPTION ====================
function base64ToUint8(base64) {
  const bin = atob(base64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

async function transcribeWithGroq(wavBase64, settings, _pageContext) {
  const apiKey = (settings.groqApiKey || '').trim();
  if (!apiKey) throw new Error('Groq API key is missing.');

  const wavBytes = base64ToUint8(wavBase64);
  const brainCfg = await getBrainConfig();
  const models = Array.isArray(brainCfg.groqWhisperModels) && brainCfg.groqWhisperModels.length
    ? brainCfg.groqWhisperModels
    : DEFAULT_BRAIN_CONFIG.groqWhisperModels;

  // CRITICAL: Do NOT inject "Vocabulary: ..." or "Previous text: ..." labels into Whisper's prompt!
  // Whisper treats `prompt` as spoken transcript text and will hallucinate words like "Vocabulary..."
  // during quiet pauses. Our Context AI Brain handles Personal Word Bank & context cleanly afterward.
  let lastErr = null;
  for (const model of models) {
    const form = new FormData();
    form.append('file', new Blob([wavBytes], { type: 'audio/wav' }), 'speech.wav');
    form.append('model', model);
    form.append('temperature', '0');
    form.append('response_format', 'verbose_json');
    if (!settings.eslRescueEnabled) {
      form.append('language', 'en');
    }

    const res = await fetch('https://api.groq.com/openai/v1/audio/transcriptions', {
      method: 'POST',
      headers: { Authorization: `Bearer ${apiKey}` },
      body: form
    });

    if (res.status === 429) {
      lastErr = new Error(`Groq ${model} rate limit reached — switching fallback model...`);
      continue;
    }
    if (!res.ok) {
      const errText = await res.text().catch(() => '');
      throw new Error(`Groq Whisper error (${res.status}): ${errText.slice(0, 160)}`);
    }

    const data = await res.json();
    const cleanedText = extractCleanWhisperText(data);
    if (!cleanedText) {
      return { text: '', model };
    }
    return { text: cleanedText, model };
  }

  throw lastErr || new Error('Groq Whisper rate limit reached. Try again in a moment or switch to Browser Mic.');
}

function extractCleanWhisperText(data) {
  const junk = new Set([
    'thank you', 'thanks', 'thank you for watching', 'thanks for watching',
    'subtitles by', 'amaraorg', 'subscribe', 'you', 'bye', 'mbc'
  ]);

  const segments = data && Array.isArray(data.segments) ? data.segments : [];
  let text = '';

  if (segments.length > 0) {
    const goodSegments = segments.filter((s) => {
      const noSpeech = typeof s.no_speech_prob === 'number' ? s.no_speech_prob : 0;
      const avgLogProb = typeof s.avg_logprob === 'number' ? s.avg_logprob : 0;
      const compRatio = typeof s.compression_ratio === 'number' ? s.compression_ratio : 1;
      if (noSpeech > 0.65) return false;
      if (avgLogProb < -1.15 && noSpeech > 0.35) return false;
      if (compRatio > 2.4) return false;
      return true;
    });
    text = goodSegments.map(s => String(s.text || '').trim()).filter(Boolean).join(' ').trim();
  } else {
    text = String((data && data.text) || '').trim();
  }

  if (!text) return '';
  const norm = text.toLowerCase().replace(/[.!?,]/g, '').trim();
  if (junk.has(norm)) return '';
  return text;
}

// ==================== GROQ CONTEXT-AWARE AI PROOFREADER + UNSURE WORD DETECTOR ====================
async function proofreadWithGroq(rawText, settings, pageContext) {
  const apiKey = (settings.groqApiKey || '').trim();
  if (!apiKey || !rawText || rawText.trim().length < 2) return { text: rawText, uncertain: [] };

  const mode = settings.aiMode || 'clean';
  const eslRescue = Boolean(settings.eslRescueEnabled);
  const nativeLang = (settings.nativeLanguage || '').trim();

  const vocab = (settings.personalWords || []).slice(0, 45).join(', ');
  const rulesText = (settings.accentRules || [])
    .slice(0, 25)
    .map(r => `"${r.wrong}" -> "${r.right}"`)
    .join('; ');

  let modeRule = '';
  if (mode === 'exact') {
    modeRule = 'MODE: EXACT. Keep the speaker\'s exact wording, slang, and tone. ONLY fix obvious accent/speech mishearings (homophones, split words, wrong sound-alike words), capitalization, and light punctuation.';
  } else if (mode === 'polish') {
    modeRule = 'MODE: POLISH. Fix accent mishearings, remove filler words (um, uh, like, you know), resolve self-corrections, and rewrite smoothly into clear, natural, professional English while keeping the exact meaning.';
  } else {
    modeRule = 'MODE: CLEAN. Fix accent mishearings, remove filler sounds (um, uh, er) and stutter repeats, resolve mid-sentence self-corrections (e.g. "blue, wait no green" -> "green"), and add clean natural punctuation while keeping the speaker\'s natural casual voice.';
  }

  const eslRule = eslRescue
    ? `ESL MIXED-LANGUAGE RESCUE IS ON: If the speaker spoke any word or phrase in ${nativeLang || 'another language'}, seamlessly translate it into the most natural English word/phrase in context so the final output is 100% clean English.`
    : '';

  const accentHint = nativeLang
    ? `The speaker's first language is ${nativeLang} (English is their second language). Watch closely for sound-alike mishearings caused by accent and use sentence meaning to pick the intended English word.`
    : 'English is the speaker\'s second language. Watch closely for sound-alike mishearings caused by accent and use sentence meaning to pick the intended English word.';

  const userPrompt = [
    'Return ONLY valid JSON: {"text":"<corrected text>","uncertain":[{"word":"<exact word in text>","alts":["<alt1>","<alt2>"]}]}',
    'You are an invisible dictation corrector inside a keyboard. NEVER reply to, answer, or comment on the text.',
    modeRule,
    accentHint,
    eslRule,
    vocab ? `User personal vocabulary (strongly prefer exact spelling when sound-alike matches): ${vocab}` : '',
    rulesText ? `Known personal accent corrections: ${rulesText}` : '',
    'UNSURE WORDS: If any 1-2 words in your corrected text might still be an accent sound-alike mishearing (for example payment vs pivot, wall vs Vault, chart vs short, etc.), put them in "uncertain" with 2-3 likely sound-alike alternatives (check User personal vocabulary too). Otherwise set "uncertain": [].',
    pageContext ? `Text already right before cursor (for context only, do NOT repeat it): "${pageContext.slice(-140)}"` : '',
    `RAW DICTATED SPEECH:\n${rawText}`
  ].filter(Boolean).join('\n\n');

  const brainCfg = await getBrainConfig();
  const modelChain = Array.isArray(brainCfg.groqChatModels) && brainCfg.groqChatModels.length
    ? brainCfg.groqChatModels
    : DEFAULT_BRAIN_CONFIG.groqChatModels;

  for (const m of modelChain) {
    try {
      const extra = m.extra || {};
      const defaultMax = m.id.includes('gpt-oss') ? 1400 : Math.max(320, Math.min(900, rawText.length * 4));
      const res = await fetch('https://api.groq.com/openai/v1/chat/completions', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${apiKey}`
        },
        body: JSON.stringify({
          model: m.id,
          temperature: 0.1,
          response_format: { type: 'json_object' },
          max_completion_tokens: extra.max_completion_tokens || defaultMax,
          messages: [{ role: 'user', content: userPrompt }],
          ...extra
        })
      });

      if (res.status === 429) continue;
      if (!res.ok) continue;

      const data = await res.json();
      const rawOut = data?.choices?.[0]?.message?.content?.trim() || '';
      if (!rawOut) continue;

      let cleaned = '';
      let uncertain = [];
      try {
        const parsed = JSON.parse(rawOut);
        cleaned = String(parsed.text || '').trim();
        if (Array.isArray(parsed.uncertain)) {
          uncertain = parsed.uncertain
            .filter(u => u && u.word && Array.isArray(u.alts) && u.alts.length > 0)
            .slice(0, 3);
        }
      } catch (_) {
        cleaned = rawOut;
      }

      if ((cleaned.startsWith('"') && cleaned.endsWith('"')) && !rawText.startsWith('"')) {
        cleaned = cleaned.slice(1, -1).trim();
      }
      if (!cleaned || cleaned.length > rawText.length * 2.8 + 80) {
        return { text: rawText, uncertain: [] };
      }
      return { text: cleaned, uncertain };
    } catch (_) {
      continue;
    }
  }

  return { text: rawText, uncertain: [] };
}

// ==================== FULL DICTATION PIPELINE ====================
async function processFinalTranscript({ rawText, alternatives = [], lowConfWords = [], engine }) {
  const settings = await getSettings();
  const trimmed = String(rawText || '').trim();
  if (!trimmed) return;

  // 1. Check standalone voice editing commands first ("new line", "scratch that", etc.)
  const cmdCheck = Engine.parseVoiceCommand(trimmed, settings.voiceCommandsEnabled);
  if (cmdCheck.type === 'command') {
    await routeToTarget({ type: 'VOICE_COMMAND', command: cmdCheck.command });
    return;
  }

  let working = cmdCheck.text;

  // 2. Apply instant local Personal Accent Memory rules
  const memResult = Engine.applyAccentMemory(working, settings.accentRules, settings.personalWords);
  working = memResult.text;

  // 3. Apply Context-Aware AI Proofreader + Unsure Word Detector (if Groq key is present)
  const useAiBrain = Boolean(settings.groqApiKey && settings.groqApiKey.trim()) &&
    (settings.aiProofreadEnabled || settings.eslRescueEnabled);

  let aiPolished = false;
  let aiUncertain = [];
  if (useAiBrain) {
    const before = working;
    const aiRes = await proofreadWithGroq(working, settings, activeSession.pageContext);
    working = aiRes.text || working;
    aiUncertain = aiRes.uncertain || [];
    // Re-apply explicit personal accent rules after AI so user's exact overrides always win!
    working = Engine.applyAccentMemory(working, settings.accentRules, settings.personalWords).text;
    aiPolished = working !== before;
  } else {
    working = Engine.localCleanText(working, settings.aiMode);
  }

  // 4. Build smart 1-tap alternate word suggestions (AI uncertain + recognizer alts + local ESL sound-alikes)
  const suggestions = Engine.buildWordSuggestions(working, alternatives, settings.personalWords, aiUncertain);

  // 5. Save to 250-Item Rolling Dictation History Vault (never lose what you spoke!)
  const entry = {
    id: Date.now().toString(36) + Math.random().toString(36).slice(2, 6),
    text: working,
    raw: trimmed,
    engine,
    mode: settings.aiMode,
    aiPolished,
    ts: Date.now()
  };
  const nextHistory = [entry, ...(settings.history || [])].slice(0, 250);
  await chrome.storage.local.set({ voxkey_settings: { ...settings, history: nextHistory } });

  // 6. Send clean text straight to the active tab or popup scratchpad
  await routeToTarget({
    type: 'VOICE_COMMIT',
    text: working,
    raw: trimmed,
    engine,
    aiPolished,
    replacements: memResult.replacements,
    suggestions,
    uncertain: aiUncertain,
    lowConfWords,
    historyEntry: entry
  });
}

// ==================== API KEY TESTER ====================
async function testApiKey(provider, key) {
  const trimmed = String(key || '').trim();
  if (!trimmed) return { ok: false, message: 'Please paste a key first.' };

  try {
    if (provider === 'groq') {
      const res = await fetch('https://api.groq.com/openai/v1/models', {
        headers: { Authorization: `Bearer ${trimmed}` }
      });
      if (res.ok) return { ok: true, message: 'Groq key verified! Whisper Large v3 Turbo + AI Context Brain ready.' };
      return { ok: false, message: `Groq rejected this key (HTTP ${res.status}). Check that you copied the full gsk_ key.` };
    }
    if (provider === 'deepgram') {
      const res = await fetch('https://api.deepgram.com/v1/projects', {
        headers: { Authorization: `Token ${trimmed}` }
      });
      if (res.ok) return { ok: true, message: 'Deepgram key verified! Nova-3 Live Streaming ready.' };
      return { ok: false, message: `Deepgram rejected this key (HTTP ${res.status}). Check your key in console.deepgram.com.` };
    }
  } catch (err) {
    return { ok: false, message: `Network error testing key: ${err.message || err}` };
  }
  return { ok: false, message: 'Unknown provider.' };
}

// ==================== MESSAGE ROUTER ====================
chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (!msg || !msg.type) return;

  // --- Messages coming FROM offscreen.js ---
  if (msg.source === 'offscreen') {
    (async () => {
      if (msg.type === 'MIC_PERMISSION_REQUIRED') {
        activeSession.isListening = false;
        await routeToTarget({ type: 'VOICE_STATE', state: 'idle' });
        await routeToTarget({ type: 'VOICE_ERROR', message: 'One-time mic permission needed — opening quick setup tab!' });
        chrome.tabs.create({ url: chrome.runtime.getURL('mic-setup.html') });
        return;
      }

      if (msg.type === 'VOICE_STATE') {
        activeSession.isListening = (msg.state === 'listening' || msg.state === 'processing');
        if (msg.state === 'idle') scheduleOffscreenClose(12000);
        else cancelOffscreenClose();
        await routeToTarget({ type: 'VOICE_STATE', state: msg.state, engine: msg.engine || activeSession.resolvedEngine });
        return;
      }

      if (msg.type === 'VOICE_LEVEL') {
        await routeToTarget({ type: 'VOICE_LEVEL', level: msg.level });
        return;
      }

      if (msg.type === 'VOICE_INTERIM') {
        await routeToTarget({ type: 'VOICE_INTERIM', text: msg.text, engine: msg.engine });
        return;
      }

      if (msg.type === 'VOICE_ERROR') {
        activeSession.isListening = false;
        scheduleOffscreenClose(12000);
        await routeToTarget({ type: 'VOICE_STATE', state: 'idle' });
        await routeToTarget({ type: 'VOICE_ERROR', message: msg.message });
        return;
      }

      if (msg.type === 'VOICE_RAW_FINAL') {
        await processFinalTranscript({
          rawText: msg.text,
          alternatives: msg.alternatives || [],
          lowConfWords: msg.lowConfWords || [],
          engine: msg.engine
        });
        return;
      }

      if (msg.type === 'VOICE_AUDIO_WAV') {
        const settings = await getSettings();
        try {
          const result = await transcribeWithGroq(msg.wavBase64, settings, activeSession.pageContext);
          if (result.text) {
            await processFinalTranscript({
              rawText: result.text,
              engine: result.model
            });
          }
          await routeToTarget({
            type: 'VOICE_STATE',
            state: msg.keepListening ? 'listening' : 'idle',
            engine: 'groq'
          });
          if (!msg.keepListening) {
            activeSession.isListening = false;
            scheduleOffscreenClose(12000);
          }
        } catch (err) {
          await routeToTarget({ type: 'VOICE_ERROR', message: String(err.message || err) });
          await routeToTarget({
            type: 'VOICE_STATE',
            state: msg.keepListening ? 'listening' : 'idle',
            engine: 'groq'
          });
          if (!msg.keepListening) {
            activeSession.isListening = false;
            scheduleOffscreenClose(12000);
          }
        }
      }
    })();
    return false;
  }

  // --- Messages coming FROM content script, popup, options, or mic-setup ---
  (async () => {
    try {
      if (msg.type === 'GET_SETTINGS') {
        const settings = await getSettings();
        sendResponse({
          ok: true,
          settings: msg.includeSecrets ? settings : sanitizeForContent(settings),
          version: chrome.runtime.getManifest().version
        });
        return;
      }

      if (msg.type === 'UPDATE_SETTINGS') {
        const next = await saveSettings(msg.partial || {});
        sendResponse({
          ok: true,
          settings: msg.includeSecrets ? next : sanitizeForContent(next)
        });
        return;
      }

      if (msg.type === 'SYNC_BRAIN_CONFIG') {
        const result = await syncRemoteBrainConfig();
        sendResponse(result);
        return;
      }

      if (msg.type === 'OPEN_OPTIONS') {
        chrome.runtime.openOptionsPage();
        sendResponse({ ok: true });
        return;
      }

      if (msg.type === 'OPEN_MIC_SETUP') {
        chrome.tabs.create({ url: chrome.runtime.getURL('mic-setup.html') });
        sendResponse({ ok: true });
        return;
      }

      if (msg.type === 'TEST_API_KEY') {
        const result = await testApiKey(msg.provider, msg.key);
        sendResponse(result);
        return;
      }

      if (msg.type === 'LEARN_CORRECTION') {
        const wrong = String(msg.wrong || '').trim();
        const right = String(msg.right || '').trim();
        if (!wrong || !right || wrong.toLowerCase() === right.toLowerCase()) {
          sendResponse({ ok: false });
          return;
        }
        const settings = await getSettings();
        const rules = [...(settings.accentRules || [])];
        const idx = rules.findIndex(r => r.wrong.toLowerCase() === wrong.toLowerCase());
        if (idx >= 0) {
          rules[idx] = { wrong, right, count: (rules[idx].count || 1) + 1 };
        } else {
          rules.unshift({ wrong, right, count: 1 });
        }
        const personal = [...(settings.personalWords || [])];
        if (!right.includes(' ') && !personal.some(w => w.toLowerCase() === right.toLowerCase())) {
          personal.unshift(right);
        }
        const next = await saveSettings({
          accentRules: rules.slice(0, 200),
          personalWords: personal.slice(0, 200)
        });
        sendResponse({ ok: true, settings: sanitizeForContent(next) });
        return;
      }

      if (msg.type === 'ADD_PERSONAL_WORD') {
        const word = String(msg.word || '').trim();
        if (!word) {
          sendResponse({ ok: false });
          return;
        }
        const settings = await getSettings();
        const personal = [...(settings.personalWords || [])];
        if (!personal.some(w => w.toLowerCase() === word.toLowerCase())) {
          personal.unshift(word);
        }
        const next = await saveSettings({ personalWords: personal.slice(0, 200) });
        sendResponse({ ok: true, settings: sanitizeForContent(next) });
        return;
      }

      if (msg.type === 'START_VOICE') {
        const settings = await getSettings();
        const resolved = resolveEngine(settings);
        activeSession = {
          targetType: msg.fromPopup ? 'popup' : 'tab',
          tabId: sender?.tab?.id ?? msg.tabId ?? null,
          pageContext: String(msg.pageContext || ''),
          isListening: true,
          resolvedEngine: resolved
        };

        await ensureOffscreen();
        await chrome.runtime.sendMessage({
          target: 'offscreen',
          type: 'START_VOICE',
          config: {
            resolvedEngine: resolved,
            speechLang: settings.speechLang,
            autoStopSilenceSec: settings.autoStopSilenceSec,
            eslRescueEnabled: settings.eslRescueEnabled,
            personalWords: settings.personalWords,
            deepgramApiKey: settings.deepgramApiKey
          }
        });
        sendResponse({ ok: true, resolvedEngine: resolved });
        return;
      }

      if (msg.type === 'STOP_VOICE') {
        activeSession.isListening = false;
        try {
          await chrome.runtime.sendMessage({ target: 'offscreen', type: 'STOP_VOICE' });
        } catch (_) {}
        scheduleOffscreenClose(12000);
        sendResponse({ ok: true });
        return;
      }

      if (msg.type === 'POLISH_SELECTED_TEXT') {
        const settings = await getSettings();
        if (!settings.groqApiKey || !settings.groqApiKey.trim()) {
          sendResponse({ ok: false, message: 'Add a free Groq key in Settings to AI-polish text.' });
          return;
        }
        const aiRes = await proofreadWithGroq(msg.text || '', { ...settings, aiMode: msg.mode || 'polish' }, '');
        sendResponse({ ok: true, text: aiRes.text || msg.text || '' });
        return;
      }

      if (msg.type === 'CLEAR_HISTORY') {
        const next = await saveSettings({ history: [] });
        sendResponse({ ok: true, settings: sanitizeForContent(next) });
        return;
      }

      sendResponse({ ok: false, error: 'Unknown message type' });
    } catch (err) {
      sendResponse({ ok: false, error: String(err.message || err) });
    }
  })();

  return true;
});

// ==================== KEYBOARD SHORTCUTS ====================
async function sendOrInjectTabCommand(tabId, msgType) {
  try {
    await chrome.tabs.sendMessage(tabId, { type: msgType });
  } catch (_) {
    try {
      await chrome.scripting.executeScript({
        target: { tabId },
        files: ['shared/accent-engine.js', 'content.js']
      });
      setTimeout(() => {
        chrome.tabs.sendMessage(tabId, { type: msgType }).catch(() => {});
      }, 150);
    } catch (__) {}
  }
}

chrome.commands.onCommand.addListener(async (command) => {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (!tab || !tab.id || !/^https?:/.test(tab.url || '')) return;
  if (command === 'toggle-keyboard') {
    await sendOrInjectTabCommand(tab.id, 'TOGGLE_KEYBOARD');
  } else if (command === 'toggle-voice') {
    await sendOrInjectTabCommand(tab.id, 'TOGGLE_VOICE');
  }
});
