/**
 * VoxKey AI v2.0 — Bulletproof Offscreen Audio & Dual-Stream Speech Engine (MV3)
 * Handles:
 *  1. 'browser'  -> Zero-key Chrome Web Speech API (live interim + top 4 alternatives)
 *  2. 'groq'     -> Dual-Stream:
 *                   - Primary: 16kHz mono PCM AudioWorklet + Pre-Speech Ring + Smart VAD -> instant Groq Whisper
 *                   - Live Preview: Best-effort real-time interim ticker on top bar (NEVER inserts duplicates, NEVER kills Whisper)
 *  3. 'deepgram' -> 16kHz mono linear16 PCM live WebSocket to Deepgram Nova-3 with Keyterm Prompting
 *
 * Reliability locks:
 *  - Every start gets a monotonic `runId` so stale async callbacks from old runs are 100% ignored.
 *  - 30-second total silence auto-sleep prevents ghost background recording forever.
 *  - Live `UPDATE_LIVE_CONFIG` lets user toggle Fast (1.1s) / Balanced (1.8s) / Manual mid-recording!
 */
(() => {
  'use strict';

  let activeMode = null; // 'browser' | 'groq' | 'deepgram' | null
  let currentRunId = 0;
  let isStopping = false;
  let currentConfig = null;
  let liveSilenceLimitMs = 1100;

  // Browser SpeechRecognition (used as main in 'browser' mode OR preview-only in 'groq' mode)
  let recognition = null;
  let browserRestartTimer = null;
  let browserIdleTimer = null;
  let previewSessionText = '';
  let previewLatestCombined = '';

  // Web Audio capture state (Groq + Deepgram)
  let mediaStream = null;
  let audioContext = null;
  let workletNode = null;
  let sourceNode = null;
  let silentGain = null;

  // Groq burst buffer + VAD state
  let pcmChunks = [];
  let totalPcmSamples = 0;
  let speechDetected = false;
  let silenceMs = 0;
  let speechMs = 0;
  let idleSilenceMs = 0; // total silence while waiting for speech -> 30s auto-sleep!

  // Deepgram WebSocket state
  let dgSocket = null;
  let dgKeepAliveTimer = null;

  function emit(type, payload = {}) {
    try {
      chrome.runtime.sendMessage({
        target: 'background',
        source: 'offscreen',
        type,
        runId: currentRunId,
        ...payload
      }).catch(() => {});
    } catch (_) {}
  }

  // Encode Int16 PCM arrays into a clean 16kHz 16-bit mono WAV Uint8Array
  function encodeWav16k(chunks) {
    let totalLen = 0;
    for (const c of chunks) totalLen += c.length;

    const flat = new Int16Array(totalLen);
    let offset = 0;
    for (const c of chunks) {
      flat.set(c, offset);
      offset += c.length;
    }

    const ampThreshold = 340;
    let startIdx = 0;
    while (startIdx < flat.length && Math.abs(flat[startIdx]) < ampThreshold) startIdx++;
    let endIdx = flat.length - 1;
    while (endIdx > startIdx && Math.abs(flat[endIdx]) < ampThreshold) endIdx--;

    if (endIdx <= startIdx) return null;

    const pad = 4000; // 250ms padding
    const sliceStart = Math.max(0, startIdx - pad);
    const sliceEnd = Math.min(flat.length, endIdx + pad);
    const trimmed = flat.subarray(sliceStart, sliceEnd);

    if (trimmed.length < 4400) return null; // < 275ms of trimmed audio

    const dataSize = trimmed.length * 2;
    const buffer = new ArrayBuffer(44 + dataSize);
    const view = new DataView(buffer);

    function writeStr(off, str) {
      for (let i = 0; i < str.length; i++) view.setUint8(off + i, str.charCodeAt(i));
    }

    writeStr(0, 'RIFF');
    view.setUint32(4, 36 + dataSize, true);
    writeStr(8, 'WAVE');
    writeStr(12, 'fmt ');
    view.setUint32(16, 16, true);
    view.setUint16(20, 1, true);
    view.setUint16(22, 1, true);
    view.setUint32(24, 16000, true);
    view.setUint32(28, 32000, true);
    view.setUint16(32, 2, true);
    view.setUint16(34, 16, true);
    writeStr(36, 'data');
    view.setUint32(40, dataSize, true);

    new Uint8Array(buffer, 44).set(new Uint8Array(trimmed.buffer, trimmed.byteOffset, trimmed.byteLength));
    return new Uint8Array(buffer);
  }

  function uint8ToBase64(bytes) {
    let binary = '';
    const step = 0x8000;
    for (let i = 0; i < bytes.length; i += step) {
      binary += String.fromCharCode.apply(null, bytes.subarray(i, i + step));
    }
    return btoa(binary);
  }

  function stopRecognitionOnly() {
    if (browserRestartTimer) {
      clearTimeout(browserRestartTimer);
      browserRestartTimer = null;
    }
    if (browserIdleTimer) {
      clearTimeout(browserIdleTimer);
      browserIdleTimer = null;
    }
    if (recognition) {
      try {
        recognition.onstart = null;
        recognition.onend = null;
        recognition.onerror = null;
        recognition.onresult = null;
        recognition.abort ? recognition.abort() : recognition.stop();
      } catch (_) {}
      recognition = null;
    }
    previewSessionText = '';
    previewLatestCombined = '';
  }

  async function stopAudioPipeline() {
    stopRecognitionOnly();

    if (dgKeepAliveTimer) {
      clearInterval(dgKeepAliveTimer);
      dgKeepAliveTimer = null;
    }
    if (dgSocket) {
      const sock = dgSocket;
      dgSocket = null;
      try {
        if (sock.readyState === WebSocket.OPEN) {
          sock.send(JSON.stringify({ type: 'Finalize' }));
          sock.send(JSON.stringify({ type: 'CloseStream' }));
        }
        setTimeout(() => { try { sock.close(); } catch (_) {} }, 250);
      } catch (_) {}
    }

    if (workletNode) {
      try {
        workletNode.port.onmessage = null;
        workletNode.disconnect();
      } catch (_) {}
      workletNode = null;
    }
    if (sourceNode) {
      try { sourceNode.disconnect(); } catch (_) {}
      sourceNode = null;
    }
    if (silentGain) {
      try { silentGain.disconnect(); } catch (_) {}
      silentGain = null;
    }
    if (audioContext) {
      const ctx = audioContext;
      audioContext = null;
      try { await ctx.close(); } catch (_) {}
    }
    if (mediaStream) {
      const stream = mediaStream;
      mediaStream = null;
      try {
        for (const track of stream.getTracks()) track.stop();
      } catch (_) {}
    }

    pcmChunks = [];
    totalPcmSamples = 0;
    speechDetected = false;
    silenceMs = 0;
    speechMs = 0;
    idleSilenceMs = 0;
    activeMode = null;
  }

  async function initPcmCapture(runId, onPcmChunk) {
    const stream = await navigator.mediaDevices.getUserMedia({
      audio: {
        echoCancellation: true,
        noiseSuppression: true,
        autoGainControl: true,
        channelCount: 1
      }
    });

    if (runId !== currentRunId || isStopping) {
      for (const t of stream.getTracks()) t.stop();
      return false;
    }
    mediaStream = stream;

    audioContext = new AudioContext();
    if (audioContext.state === 'suspended') {
      await audioContext.resume();
    }

    const workletUrl = chrome.runtime.getURL('pcm-worklet.js');
    await audioContext.audioWorklet.addModule(workletUrl);

    if (runId !== currentRunId || isStopping) {
      await stopAudioPipeline();
      return false;
    }

    sourceNode = audioContext.createMediaStreamSource(mediaStream);
    workletNode = new AudioWorkletNode(audioContext, 'voxkey-pcm-processor');
    silentGain = audioContext.createGain();
    silentGain.gain.value = 0;

    workletNode.port.onmessage = (event) => {
      if (runId !== currentRunId || !event.data || event.data.type !== 'pcm') return;
      onPcmChunk(new Int16Array(event.data.buffer), event.data.rms);
    };

    sourceNode.connect(workletNode);
    workletNode.connect(silentGain);
    silentGain.connect(audioContext.destination);
    return true;
  }

  // ==================== OPTIONAL BEST-EFFORT LIVE PREVIEW TICKER (FOR GROQ DUAL-STREAM) ====================
  // Shows real-time words on VoxKey's top bar while you speak so there is ZERO staring at a blank bar!
  // Strictly preview-only: NEVER commits text to the page, and silently turns itself off if mic contention occurs.
  function startGroqLivePreview(runId, config) {
    const SpeechRec = window.SpeechRecognition || window.webkitSpeechRecognition;
    if (!SpeechRec) return;

    previewSessionText = '';

    const launchPreview = () => {
      if (runId !== currentRunId || isStopping || activeMode !== 'groq') return;
      try {
        const rec = new SpeechRec();
        rec.continuous = true;
        rec.interimResults = true;
        rec.maxAlternatives = 1;
        rec.lang = config.speechLang || 'en-US';

        rec.onresult = (event) => {
          if (runId !== currentRunId || activeMode !== 'groq') return;
          let interim = '';
          let addedFinal = '';
          for (let i = event.resultIndex; i < event.results.length; i++) {
            const res = event.results[i];
            const txt = (res[0] && res[0].transcript) ? res[0].transcript.trim() : '';
            if (!txt) continue;
            if (res.isFinal) addedFinal += (addedFinal ? ' ' : '') + txt;
            else interim += (interim ? ' ' : '') + txt;
          }
          if (addedFinal) {
            previewSessionText = (previewSessionText ? previewSessionText + ' ' : '') + addedFinal;
            if (previewSessionText.length > 220) previewSessionText = previewSessionText.slice(-220);
          }
          const combined = (previewSessionText + (interim ? ' ' + interim : '')).trim();
          if (combined) {
            previewLatestCombined = combined;
            emit('VOICE_INTERIM', { text: combined, engine: 'groq' });
          }
        };

        rec.onerror = (ev) => {
          // If hardware refuses dual mic access or network hiccups, silently stop preview ONLY (Whisper keeps working!)
          const err = ev && ev.error;
          if (err === 'audio-capture' || err === 'not-allowed' || err === 'service-not-allowed') {
            stopRecognitionOnly();
          }
        };

        rec.onend = () => {
          if (runId === currentRunId && !isStopping && activeMode === 'groq' && recognition === rec) {
            browserRestartTimer = setTimeout(launchPreview, 250);
          }
        };

        recognition = rec;
        rec.start();
      } catch (_) {
        stopRecognitionOnly();
      }
    };

    launchPreview();
  }

  // ==================== ENGINE 1: ZERO-KEY BROWSER LIVE SPEECH ====================
  function startBrowserEngine(runId, config) {
    const SpeechRec = window.SpeechRecognition || window.webkitSpeechRecognition;
    if (!SpeechRec) {
      emit('VOICE_ERROR', { code: 'unsupported', message: 'Built-in browser speech is unavailable here.' });
      return false;
    }

    activeMode = 'browser';
    isStopping = false;

    const resetBrowserIdle = () => {
      if (browserIdleTimer) clearTimeout(browserIdleTimer);
      browserIdleTimer = setTimeout(() => {
        if (runId === currentRunId && !isStopping && activeMode === 'browser') {
          isStopping = true;
          stopAudioPipeline().then(() => {
            emit('VOICE_STATE', { state: 'idle', engine: 'browser', reason: 'auto_sleep' });
          });
        }
      }, 35000);
    };

    const launch = () => {
      if (runId !== currentRunId || isStopping || activeMode !== 'browser') return;
      const rec = new SpeechRec();
      rec.continuous = true;
      rec.interimResults = true;
      rec.maxAlternatives = 4;
      rec.lang = config.speechLang || 'en-US';

      rec.onstart = () => {
        if (runId !== currentRunId) return;
        resetBrowserIdle();
        emit('VOICE_STATE', { state: 'listening', engine: 'browser' });
      };

      rec.onresult = (event) => {
        if (runId !== currentRunId) return;
        resetBrowserIdle();
        let interim = '';
        for (let i = event.resultIndex; i < event.results.length; i++) {
          const res = event.results[i];
          const primary = (res[0] && res[0].transcript) ? res[0].transcript : '';
          if (res.isFinal) {
            const alts = [];
            for (let a = 1; a < res.length; a++) {
              if (res[a] && res[a].transcript) alts.push(res[a].transcript.trim());
            }
            if (primary.trim()) {
              emit('VOICE_RAW_FINAL', {
                engine: 'browser',
                text: primary.trim(),
                alternatives: alts
              });
            }
          } else {
            interim += primary;
          }
        }
        emit('VOICE_INTERIM', { text: interim.trim(), engine: 'browser' });
      };

      rec.onerror = (event) => {
        if (runId !== currentRunId) return;
        const err = event.error || 'unknown';
        if (err === 'not-allowed' || err === 'service-not-allowed') {
          isStopping = true;
          stopAudioPipeline();
          emit('MIC_PERMISSION_REQUIRED', {});
          return;
        }
        if (err === 'no-speech' || err === 'aborted') return;
        emit('VOICE_ERROR', { code: err, message: `Browser mic error: ${err}` });
      };

      rec.onend = () => {
        if (runId === currentRunId && !isStopping && activeMode === 'browser') {
          browserRestartTimer = setTimeout(launch, 180);
        } else if (runId === currentRunId) {
          emit('VOICE_STATE', { state: 'idle', engine: 'browser' });
        }
      };

      recognition = rec;
      try {
        rec.start();
      } catch (e) {
        emit('VOICE_ERROR', { code: 'start_failed', message: String(e.message || e) });
      }
    };

    launch();
    return true;
  }

  // ==================== ENGINE 2: GROQ WHISPER TURBO DUAL-STREAM + SMART VAD ====================
  async function startGroqEngine(runId, config) {
    activeMode = 'groq';
    isStopping = false;
    pcmChunks = [];
    totalPcmSamples = 0;
    speechDetected = false;
    silenceMs = 0;
    speechMs = 0;
    idleSilenceMs = 0;
    liveSilenceLimitMs = Math.max(0, Number(config.autoStopSilenceSec ?? 1.1) * 1000);

    const maxChunkSamples = 16000 * 45; // 45s max per utterance
    const vadThreshold = 0.022;
    const preSpeechRing = []; // 400ms pre-speech lead-in

    try {
      const ok = await initPcmCapture(runId, (int16Chunk, rms) => {
        if (runId !== currentRunId || activeMode !== 'groq') return;

        emit('VOICE_LEVEL', { level: Math.min(1, rms * 7.5) });

        if (!speechDetected) {
          preSpeechRing.push(int16Chunk);
          if (preSpeechRing.length > 4) preSpeechRing.shift();

          if (rms >= vadThreshold) {
            speechDetected = true;
            silenceMs = 0;
            idleSilenceMs = 0;
            speechMs = 100;
            for (const c of preSpeechRing) {
              pcmChunks.push(c);
              totalPcmSamples += c.length;
            }
            preSpeechRing.length = 0;
          } else {
            // Auto-sleep mic after 30s of total silence so it NEVER ghost-records in background!
            idleSilenceMs += 100;
            if (idleSilenceMs >= 30000) {
              isStopping = true;
              stopAudioPipeline().then(() => {
                emit('VOICE_STATE', { state: 'idle', engine: 'groq', reason: 'auto_sleep' });
              });
            }
          }
          return;
        }

        pcmChunks.push(int16Chunk);
        totalPcmSamples += int16Chunk.length;

        if (rms >= vadThreshold) {
          silenceMs = 0;
          speechMs += 100;
        } else {
          silenceMs += 100;
        }

        // Auto-flush utterance on snappy pause (live-updatable!), 45s safety cap, or 25s dead-silence auto-sleep in Manual mode
        const hitAutoPause = liveSilenceLimitMs > 0 && speechMs >= 300 && silenceMs >= liveSilenceLimitMs;
        const hitMaxLen = totalPcmSamples >= maxChunkSamples;
        const hitManualAutoSleep = liveSilenceLimitMs === 0 && silenceMs >= 25000;

        if (hitManualAutoSleep) {
          isStopping = true;
          const dispatched = flushGroqBuffer(true);
          stopAudioPipeline().then(() => {
            if (!dispatched) {
              emit('VOICE_STATE', { state: 'idle', engine: 'groq', reason: 'auto_sleep' });
            }
          });
          return;
        }

        if (hitAutoPause || hitMaxLen) {
          flushGroqBuffer(false);
        }
      });

      if (!ok || runId !== currentRunId) return false;

      // Start optional real-time live preview ticker for the top bar!
      startGroqLivePreview(runId, config);

      emit('VOICE_STATE', { state: 'listening', engine: 'groq' });
      return true;
    } catch (err) {
      if (runId !== currentRunId) return false;
      await stopAudioPipeline();
      if (err && (err.name === 'NotAllowedError' || err.name === 'PermissionDeniedError')) {
        emit('MIC_PERMISSION_REQUIRED', {});
      } else {
        emit('VOICE_ERROR', { code: 'mic_error', message: `Microphone error: ${err.message || err}` });
      }
      return false;
    }
  }

  function flushGroqBuffer(andStop) {
    const chunksToSend = pcmChunks;
    const hadRealSpeech = speechDetected && speechMs >= 250;
    const previewSnapshot = (previewLatestCombined || previewSessionText).trim();
    pcmChunks = [];
    totalPcmSamples = 0;
    speechDetected = false;
    silenceMs = 0;
    speechMs = 0;
    idleSilenceMs = 0;
    previewSessionText = '';
    previewLatestCombined = '';
    emit('VOICE_INTERIM', { text: '', engine: 'groq' });

    if (hadRealSpeech && chunksToSend.length > 0) {
      const wavBytes = encodeWav16k(chunksToSend);
      if (wavBytes) {
        emit('VOICE_STATE', { state: 'processing', engine: 'groq' });
        emit('VOICE_AUDIO_WAV', {
          engine: 'groq',
          wavBase64: uint8ToBase64(wavBytes),
          previewFallback: previewSnapshot,
          keepListening: !andStop
        });
        return true;
      }
    }
    if (andStop) {
      emit('VOICE_STATE', { state: 'idle', engine: 'groq' });
    }
    return false;
  }

  // ==================== ENGINE 3: DEEPGRAM NOVA-3 LIVE STREAMING ====================
  async function startDeepgramEngine(runId, config) {
    const key = (config.deepgramApiKey || '').trim();
    if (!key) {
      emit('VOICE_ERROR', { code: 'no_key', message: 'Deepgram API key is empty. Paste it in VoxKey Settings.' });
      return false;
    }

    activeMode = 'deepgram';
    isStopping = false;

    const params = new URLSearchParams();
    params.set('model', 'nova-3');
    params.set('encoding', 'linear16');
    params.set('sample_rate', '16000');
    params.set('channels', '1');
    params.set('smart_format', 'true');
    params.set('punctuate', 'true');
    params.set('interim_results', 'true');
    params.set('endpointing', '850');
    params.set('utterance_end_ms', '1300');
    params.set('language', config.eslRescueEnabled ? 'multi' : 'en');

    const words = (config.personalWords || []).slice(0, 50);
    for (const w of words) {
      const clean = String(w || '').trim();
      if (clean) params.append('keyterm', clean);
    }

    const wsUrl = `wss://api.deepgram.com/v1/listen?${params.toString()}`;

    try {
      dgSocket = new WebSocket(wsUrl, ['token', key]);
      dgSocket.binaryType = 'arraybuffer';

      await new Promise((resolve, reject) => {
        const timeout = setTimeout(() => reject(new Error('Deepgram connection timed out')), 8000);
        dgSocket.onopen = () => { clearTimeout(timeout); resolve(); };
        dgSocket.onerror = () => { clearTimeout(timeout); reject(new Error('Could not connect to Deepgram (check your API key)')); };
      });

      if (runId !== currentRunId || isStopping) {
        await stopAudioPipeline();
        return false;
      }

      dgSocket.onmessage = (event) => {
        if (runId !== currentRunId) return;
        try {
          const data = JSON.parse(event.data);
          if (data.type === 'Results' && data.channel && data.channel.alternatives && data.channel.alternatives[0]) {
            const alt = data.channel.alternatives[0];
            const transcript = (alt.transcript || '').trim();
            if (!transcript) return;
            if (data.is_final) {
              emit('VOICE_INTERIM', { text: '', engine: 'deepgram' });
              const lowConfWords = (alt.words || [])
                .filter(w => typeof w.confidence === 'number' && w.confidence < 0.78)
                .map(w => w.punctuated_word || w.word);
              emit('VOICE_RAW_FINAL', { engine: 'deepgram', text: transcript, alternatives: [], lowConfWords });
            } else {
              emit('VOICE_INTERIM', { text: transcript, engine: 'deepgram' });
            }
          }
        } catch (_) {}
      };

      dgSocket.onclose = (ev) => {
        if (runId === currentRunId && !isStopping && activeMode === 'deepgram') {
          stopAudioPipeline();
          emit('VOICE_STATE', { state: 'idle', engine: 'deepgram' });
          if (ev.code !== 1000) {
            emit('VOICE_ERROR', { code: 'ws_closed', message: `Deepgram stream ended (code ${ev.code}).` });
          }
        }
      };

      dgKeepAliveTimer = setInterval(() => {
        if (dgSocket && dgSocket.readyState === WebSocket.OPEN) {
          dgSocket.send(JSON.stringify({ type: 'KeepAlive' }));
        }
      }, 5000);

      const ok = await initPcmCapture(runId, (int16Chunk, rms) => {
        if (runId !== currentRunId || activeMode !== 'deepgram') return;
        emit('VOICE_LEVEL', { level: Math.min(1, rms * 7.5) });
        if (dgSocket && dgSocket.readyState === WebSocket.OPEN) {
          dgSocket.send(int16Chunk.buffer);
        }
      });

      if (!ok || runId !== currentRunId) return false;
      emit('VOICE_STATE', { state: 'listening', engine: 'deepgram' });
      return true;
    } catch (err) {
      if (runId !== currentRunId) return false;
      await stopAudioPipeline();
      if (err && (err.name === 'NotAllowedError' || err.name === 'PermissionDeniedError')) {
        emit('MIC_PERMISSION_REQUIRED', {});
      } else {
        emit('VOICE_ERROR', { code: 'deepgram_error', message: String(err.message || err) });
      }
      return false;
    }
  }

  chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
    if (!msg || msg.target !== 'offscreen') return;

    if (msg.type === 'START_VOICE') {
      currentConfig = msg.config || {};
      const runId = ++currentRunId;
      isStopping = false;
      (async () => {
        await stopAudioPipeline();
        if (runId !== currentRunId) {
          sendResponse({ ok: false, stale: true });
          return;
        }
        const engine = currentConfig.resolvedEngine || 'browser';
        let started = false;
        if (engine === 'groq') {
          started = await startGroqEngine(runId, currentConfig);
        } else if (engine === 'deepgram') {
          started = await startDeepgramEngine(runId, currentConfig);
        } else {
          started = startBrowserEngine(runId, currentConfig);
        }
        sendResponse({ ok: Boolean(started), runId });
      })();
      return true;
    }

    if (msg.type === 'UPDATE_LIVE_CONFIG') {
      if (typeof msg.autoStopSilenceSec === 'number') {
        liveSilenceLimitMs = Math.max(0, msg.autoStopSilenceSec * 1000);
      }
      sendResponse({ ok: true });
      return false;
    }

    if (msg.type === 'STOP_VOICE') {
      isStopping = true;
      currentRunId++;
      const discard = Boolean(msg.discard);
      (async () => {
        let dispatchedGroq = false;
        if (activeMode === 'groq' && !discard) {
          dispatchedGroq = flushGroqBuffer(true);
        }
        await stopAudioPipeline();
        if (!dispatchedGroq) {
          emit('VOICE_STATE', { state: 'idle' });
        }
        sendResponse({ ok: true, dispatchedGroq });
      })();
      return true;
    }

    if (msg.type === 'PING_OFFSCREEN') {
      sendResponse({ ok: true, activeMode });
      return false;
    }
  });
})();
