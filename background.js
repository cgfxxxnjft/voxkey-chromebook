/**
 * VoxKey AI v2.0 — Bulletproof Background Service Worker (Manifest V3)
 * Major reliability & speed architecture:
 *  - Persistent activeSession in chrome.storage.session (survives MV3 30s worker sleep!)
 *  - Hard AbortController timeouts on every Groq request (zero hangs!)
 *  - Instant-Drop Whisper (~0.3s) + Silent In-Place AI Context Upgrade (~0.35s)
 *  - Tab-switch auto-stop + deadlock-proof STOP_VOICE (zero ghost background recording!)
 *  - Live-syncable brain-config.json & 250-item Vault
 */
import './shared/accent-engine.js';

const Engine = globalThis.VoxKeyEngine;

const BRAIN_CONFIG_URL = 'https://raw.githubusercontent.com/cgfxxxnjft/voxkey-chromebook/main/brain-config.json';
const DEFAULT_BRAIN_CONFIG = {
  configVersion: 4,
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

const EMPTY_SESSION = {
  targetType: null, // 'tab' | 'popup'
  tabId: null,
  pageContext: '',
  isListening: false,
  resolvedEngine: 'browser',
  discardEpoch: 0
};

let sessionCache = null;

// ==================== PERSISTENT MV3 SESSION STORAGE ====================
async function getSession() {
  if (sessionCache) return sessionCache;
  try {
    if (chrome.storage && chrome.storage.session) {
      const data = await chrome.storage.session.get('voxkey_session');
      if (data && data.voxkey_session) {
        sessionCache = { ...EMPTY_SESSION, ...data.voxkey_session };
        return sessionCache;
      }
    }
  } catch (_) {}
  sessionCache = { ...EMPTY_SESSION };
  return sessionCache;
}

async function setSession(partial) {
  const cur = await getSession();
  sessionCache = { ...cur, ...partial };
  try {
    if (chrome.storage && chrome.storage.session) {
      await chrome.storage.session.set({ voxkey_session: sessionCache });
    }
  } catch (_) {}
  return sessionCache;
}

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

  // If user toggled pause speed while mic is running, push live update to offscreen immediately!
  if (typeof partial.autoStopSilenceSec === 'number') {
    chrome.runtime.sendMessage({
      target: 'offscreen',
      type: 'UPDATE_LIVE_CONFIG',
      autoStopSilenceSec: partial.autoStopSilenceSec
    }).catch(() => {});
  }
  return next;
}

function broadcastSettings(settings) {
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

  if (hasDg) return 'deepgram';
  if (hasGroq) return 'groq';
  return 'browser';
}

// ==================== FETCH WITH HARD TIMEOUT ====================
async function fetchWithTimeout(url, options = {}, timeoutMs = 8000) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    return await fetch(url, { ...options, signal: ctrl.signal });
  } finally {
    clearTimeout(timer);
  }
}

// ==================== OFFSCREEN LIFECYCLE (WARM 90s FOR ZERO STARTUP LAG, THEN 0 MB RAM) ====================
let offscreenCloseTimer = null;

function cancelOffscreenClose() {
  if (offscreenCloseTimer) {
    clearTimeout(offscreenCloseTimer);
    offscreenCloseTimer = null;
  }
}

function scheduleOffscreenClose(delayMs = 90000) {
  cancelOffscreenClose();
  offscreenCloseTimer = setTimeout(async () => {
    const sess = await getSession();
    if (sess.isListening) return;
    try { await chrome.offscreen.closeDocument(); } catch (_) {}
  }, delayMs);
}

async function hasOffscreen() {
  const url = chrome.runtime.getURL('offscreen.html');
  if (chrome.runtime.getContexts) {
    const existing = await chrome.runtime.getContexts({
      contextTypes: ['OFFSCREEN_DOCUMENT'],
      documentUrls: [url]
    });
    return existing.length > 0;
  }
  return false;
}

async function ensureOffscreen() {
  cancelOffscreenClose();
  if (await hasOffscreen()) return;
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

async function routeToTarget(payload, explicitTabId = null) {
  const sess = await getSession();
  const tabId = explicitTabId ?? sess.tabId;
  if (sess.targetType === 'popup' && explicitTabId == null) {
    chrome.runtime.sendMessage({ target: 'popup', ...payload }).catch(() => {});
  } else if (tabId != null) {
    chrome.tabs.sendMessage(tabId, payload).catch(() => {});
  }
}

// ==================== LIVE BRAIN CONFIG SYNC ====================
async function getBrainConfig() {
  const stored = await chrome.storage.local.get('voxkey_brain_config');
  return { ...DEFAULT_BRAIN_CONFIG, ...(stored.voxkey_brain_config || {}) };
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

async function syncRemoteBrainConfig() {
  const currentVersion = chrome.runtime.getManifest().version;
  try {
    const res = await fetchWithTimeout(`${BRAIN_CONFIG_URL}?t=${Date.now()}`, { cache: 'no-store' }, 6000);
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

// ==================== GROQ WHISPER TRANSCRIPTION ====================
function base64ToUint8(base64) {
  const bin = atob(base64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

async function transcribeWithGroq(wavBase64, settings) {
  const apiKey = (settings.groqApiKey || '').trim();
  if (!apiKey) throw new Error('Groq API key is missing.');

  const wavBytes = base64ToUint8(wavBase64);
  const brainCfg = await getBrainConfig();
  const models = Array.isArray(brainCfg.groqWhisperModels) && brainCfg.groqWhisperModels.length
    ? brainCfg.groqWhisperModels
    : DEFAULT_BRAIN_CONFIG.groqWhisperModels;

  let lastErr = null;
  let rateLimited = false;

  for (const model of models) {
    const form = new FormData();
    form.append('file', new Blob([wavBytes], { type: 'audio/wav' }), 'speech.wav');
    form.append('model', model);
    form.append('temperature', '0');
    form.append('response_format', 'verbose_json');
    if (!settings.eslRescueEnabled) {
      form.append('language', 'en');
    }

    try {
      const res = await fetchWithTimeout('https://api.groq.com/openai/v1/audio/transcriptions', {
        method: 'POST',
        headers: { Authorization: `Bearer ${apiKey}` },
        body: form
      }, 8500);

      if (res.status === 429) {
        rateLimited = true;
        lastErr = new Error('Groq rate limit reached (10/min or 200/day free cap)');
        continue;
      }
      if (!res.ok) {
        const errText = await res.text().catch(() => '');
        throw new Error(`Groq Whisper error (${res.status}): ${errText.slice(0, 140)}`);
      }

      const data = await res.json();
      const cleanedText = extractCleanWhisperText(data);
      return { text: cleanedText, model, rateLimited: false };
    } catch (err) {
      if (err && err.name === 'AbortError') {
        lastErr = new Error('Groq Whisper timed out (slow Wi-Fi)');
        continue;
      }
      throw err;
    }
  }

  return { text: '', model: 'fallback', rateLimited, error: lastErr ? lastErr.message : 'Groq unavailable' };
}

function extractCleanWhisperText(data) {
  const junk = new Set([
    'thank you', 'thanks', 'thank you for watching', 'thanks for watching',
    'subtitles by', 'amaraorg', 'subscribe', 'you', 'bye', 'mbc', 'yeah'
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
  if (junk.has(norm) && text.length <= 24) return '';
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
      const res = await fetchWithTimeout('https://api.groq.com/openai/v1/chat/completions', {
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
      }, 5000);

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

// ==================== INSTANT-DROP + SILENT IN-PLACE AI UPGRADE PIPELINE ====================
async function processFinalTranscript({ rawText, alternatives = [], lowConfWords = [], engine }) {
  const settings = await getSettings();
  const sess = await getSession();
  const trimmed = String(rawText || '').trim();
  if (!trimmed) return;

  // 1. Standalone voice commands ("new line", "scratch that", etc.)
  const cmdCheck = Engine.parseVoiceCommand(trimmed, settings.voiceCommandsEnabled);
  if (cmdCheck.type === 'command') {
    await routeToTarget({ type: 'VOICE_COMMAND', command: cmdCheck.command });
    return;
  }

  // 2. Instant local Personal Accent Memory + local cleanup -> ZERO LLM WAIT!
  const memResult = Engine.applyAccentMemory(cmdCheck.text, settings.accentRules, settings.personalWords);
  const immediateText = Engine.localCleanText(memResult.text, settings.aiMode) || memResult.text;
  const localSuggestions = Engine.buildWordSuggestions(immediateText, alternatives, settings.personalWords, []);

  const commitId = Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
  const entry = {
    id: commitId,
    text: immediateText,
    raw: trimmed,
    engine,
    mode: settings.aiMode,
    aiPolished: false,
    ts: Date.now()
  };

  // Save immediately to 250-item Vault
  const nextHistory = [entry, ...(settings.history || [])].slice(0, 250);
  await chrome.storage.local.set({ voxkey_settings: { ...settings, history: nextHistory } });

  // 3. INSTANTLY DROP clean Whisper text into the user's text box (~0.3s total!)
  await routeToTarget({
    type: 'VOICE_COMMIT',
    commitId,
    text: immediateText,
    raw: trimmed,
    engine,
    aiPolished: false,
    replacements: memResult.replacements,
    suggestions: localSuggestions,
    lowConfWords,
    historyEntry: entry
  });

  // 4. Silently run Context-Aware AI Proofreader + Unsure Word Detector behind the scenes!
  // If AI improves accent/grammar OR finds uncertain words, seamlessly upgrade in-place!
  const useAiBrain = Boolean(settings.groqApiKey && settings.groqApiKey.trim()) &&
    (settings.aiProofreadEnabled || settings.eslRescueEnabled);

  if (useAiBrain) {
    const startEpoch = sess.discardEpoch || 0;
    const aiRes = await proofreadWithGroq(memResult.text, settings, sess.pageContext);
    const curSess = await getSession();
    if ((curSess.discardEpoch || 0) !== startEpoch) return;
    let upgraded = aiRes.text || immediateText;
    upgraded = Engine.applyAccentMemory(upgraded, settings.accentRules, settings.personalWords).text;
    const aiUncertain = aiRes.uncertain || [];
    const mergedSuggestions = Engine.buildWordSuggestions(upgraded, alternatives, settings.personalWords, aiUncertain);

    const textChanged = upgraded && upgraded.trim() !== immediateText.trim();
    const hasNewSuggestions = mergedSuggestions.length > localSuggestions.length || aiUncertain.length > 0;

    if (textChanged || hasNewSuggestions) {
      // Update Vault item with upgraded text
      if (textChanged) {
        const latestSettings = await getSettings();
        const updatedHist = (latestSettings.history || []).map(h =>
          h.id === commitId ? { ...h, text: upgraded, aiPolished: true } : h
        );
        await chrome.storage.local.set({ voxkey_settings: { ...latestSettings, history: updatedHist } });
      }

      await routeToTarget({
        type: 'VOICE_UPGRADE',
        commitId,
        originalText: immediateText,
        upgradedText: upgraded,
        textChanged,
        suggestions: mergedSuggestions,
        uncertain: aiUncertain
      });
    }
  }
}

// ==================== API KEY TESTER ====================
async function testApiKey(provider, key) {
  const trimmed = String(key || '').trim();
  if (!trimmed) return { ok: false, message: 'Please paste a key first.' };

  try {
    if (provider === 'groq') {
      const res = await fetchWithTimeout('https://api.groq.com/openai/v1/models', {
        headers: { Authorization: `Bearer ${trimmed}` }
      }, 6000);
      if (res.ok) return { ok: true, message: 'Groq key verified! Whisper AI + Instant Accent Brain ready.' };
      return { ok: false, message: `Groq rejected this key (HTTP ${res.status}). Check that you copied the full gsk_ key.` };
    }
    if (provider === 'deepgram') {
      const res = await fetchWithTimeout('https://api.deepgram.com/v1/projects', {
        headers: { Authorization: `Token ${trimmed}` }
      }, 6000);
      if (res.ok) return { ok: true, message: 'Deepgram key verified! Nova-3 Live Streaming ready.' };
      return { ok: false, message: `Deepgram rejected this key (HTTP ${res.status}). Check your key in console.deepgram.com.` };
    }
  } catch (err) {
    return { ok: false, message: `Network error testing key: ${err.message || err}` };
  }
  return { ok: false, message: 'Unknown provider.' };
}

// ==================== AUTO-STOP ON TAB SWITCH (ZERO GHOST BACKGROUND RECORDING!) ====================
chrome.tabs.onActivated.addListener(async (activeInfo) => {
  const sess = await getSession();
  if (sess.isListening && sess.targetType === 'tab' && sess.tabId != null && sess.tabId !== activeInfo.tabId) {
    const oldTabId = sess.tabId;
    await setSession({ isListening: false });
    try {
      await chrome.runtime.sendMessage({ target: 'offscreen', type: 'STOP_VOICE' });
    } catch (_) {}
    await routeToTarget({ type: 'VOICE_STATE', state: 'idle' }, oldTabId);
    scheduleOffscreenClose(90000);
  }
});

// ==================== MESSAGE ROUTER ====================
chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (!msg || !msg.type) return;

  // --- Messages coming FROM offscreen.js ---
  if (msg.source === 'offscreen') {
    (async () => {
      if (msg.type === 'MIC_PERMISSION_REQUIRED') {
        await setSession({ isListening: false });
        await routeToTarget({ type: 'VOICE_STATE', state: 'idle' });
        await routeToTarget({ type: 'VOICE_ERROR', message: 'One-time mic permission needed — opening quick setup tab!' });
        chrome.tabs.create({ url: chrome.runtime.getURL('mic-setup.html') });
        return;
      }

      if (msg.type === 'VOICE_STATE') {
        const isLive = (msg.state === 'listening' || msg.state === 'processing');
        await setSession({ isListening: isLive });
        if (msg.state === 'idle') scheduleOffscreenClose(90000);
        else cancelOffscreenClose();
        const sess = await getSession();
        await routeToTarget({ type: 'VOICE_STATE', state: msg.state, engine: msg.engine || sess.resolvedEngine });
        if (msg.reason === 'auto_sleep') {
          await routeToTarget({ type: 'VOICE_ERROR', message: 'Mic auto-slept after 30s silence (tap Mic to speak again).' });
        }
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
        await setSession({ isListening: false });
        scheduleOffscreenClose(90000);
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
        const startEpoch = (await getSession()).discardEpoch || 0;
        try {
          const result = await transcribeWithGroq(msg.wavBase64, settings);

          // If user discarded/reset while Whisper was in-flight, drop silently (NEVER dump ghost text!)
          if (((await getSession()).discardEpoch || 0) !== startEpoch) {
            return;
          }

          // Immediately transition UI state out of 'processing' as soon as Whisper returns!
          await routeToTarget({
            type: 'VOICE_STATE',
            state: msg.keepListening ? 'listening' : 'idle',
            engine: 'groq'
          });
          if (!msg.keepListening) {
            await setSession({ isListening: false });
            scheduleOffscreenClose(90000);
          }

          if (result.text) {
            await processFinalTranscript({
              rawText: result.text,
              engine: result.model
            });
          } else if (result.rateLimited || result.error) {
            // Never lose user's words! Fall back to previewFallback if Groq hit rate limit or timed out!
            if (msg.previewFallback) {
              await processFinalTranscript({
                rawText: msg.previewFallback,
                engine: 'browser'
              });
            }
            await routeToTarget({
              type: 'VOICE_ERROR',
              message: result.rateLimited
                ? 'Groq free rate limit reached right now — used live backup text! Wait 1 min or switch to Browser Mic.'
                : result.error
            });
          }
        } catch (err) {
          if (((await getSession()).discardEpoch || 0) !== startEpoch) {
            return;
          }
          if (msg.previewFallback) {
            await processFinalTranscript({ rawText: msg.previewFallback, engine: 'browser' });
          }
          await routeToTarget({ type: 'VOICE_ERROR', message: String(err.message || err) });
          await routeToTarget({
            type: 'VOICE_STATE',
            state: msg.keepListening ? 'listening' : 'idle',
            engine: 'groq'
          });
          if (!msg.keepListening) {
            await setSession({ isListening: false });
            scheduleOffscreenClose(90000);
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
        const targetTabId = sender?.tab?.id ?? msg.tabId ?? null;

        await setSession({
          targetType: msg.fromPopup ? 'popup' : 'tab',
          tabId: targetTabId,
          pageContext: String(msg.pageContext || ''),
          isListening: true,
          resolvedEngine: resolved
        });

        await ensureOffscreen();
        const offRes = await chrome.runtime.sendMessage({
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
        if (!offRes || !offRes.ok) {
          await setSession({ isListening: false });
          sendResponse({ ok: false, resolvedEngine: resolved });
          return;
        }
        sendResponse({ ok: true, resolvedEngine: resolved });
        return;
      }

      if (msg.type === 'STOP_VOICE') {
        const targetTabId = sender?.tab?.id ?? null;
        const discard = Boolean(msg.discard);
        const curSess = await getSession();
        const nextEpoch = discard ? ((curSess.discardEpoch || 0) + 1) : (curSess.discardEpoch || 0);
        await setSession({ isListening: false, discardEpoch: nextEpoch });

        let dispatchedGroq = false;
        if (await hasOffscreen()) {
          try {
            const resp = await chrome.runtime.sendMessage({ target: 'offscreen', type: 'STOP_VOICE', discard });
            dispatchedGroq = !discard && Boolean(resp && resp.dispatchedGroq);
          } catch (_) {}
        }

        // DEADLOCK FIX: If offscreen was already closed, discarded, or didn't dispatch audio, ALWAYS force tab back to idle!
        if (!dispatchedGroq) {
          await routeToTarget({ type: 'VOICE_STATE', state: 'idle' }, targetTabId);
        }
        scheduleOffscreenClose(90000);
        sendResponse({ ok: true, dispatchedGroq });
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

// ==================== AUTOMATIC MIGRATION ON UPDATE ====================
chrome.runtime.onInstalled.addListener(async (details) => {
  if (details.reason === 'update' || details.reason === 'install') {
    const settings = await getSettings();
    const curSec = Number(settings.autoStopSilenceSec);
    // Automatically upgrade old slow v1.0/v1.1 pause defaults (2.2s / 3.2s) to snappy 1.1s
    if (curSec === 2.2 || curSec === 3.2 || Number.isNaN(curSec)) {
      await saveSettings({ autoStopSilenceSec: 1.1 });
    }
    syncRemoteBrainConfig().catch(() => {});
  }
});
