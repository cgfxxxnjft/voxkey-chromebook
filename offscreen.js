/**
 * VoxKey AI — Offscreen Audio & Speech Capture Engine (MV3)
 * Handles:
 *  1. 'browser'  -> Zero-account Chrome Web Speech API (live interim + top 4 alternatives)
 *  2. 'groq'     -> 16kHz mono PCM AudioWorklet + Smart VAD + clean WAV upload via background
 *  3. 'deepgram' -> 16kHz mono linear16 PCM live WebSocket to Deepgram Nova-3 with Keyterm Prompting
 */
(() => {
  'use strict';

  let activeMode = null; // 'browser' | 'groq' | 'deepgram' | null
  let isStopping = false;
  let currentConfig = null;

  // Browser SpeechRecognition state
  let recognition = null;
  let browserRestartTimer = null;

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
  let levelEmitTick = 0;

  // Deepgram WebSocket state
  let dgSocket = null;
  let dgKeepAliveTimer = null;

  function emit(type, payload = {}) {
    try {
      chrome.runtime.sendMessage({
        target: 'background',
        source: 'offscreen',
        type,
        ...payload
      }).catch(() => {});
    } catch (_) {}
  }

  // Encode Int16 PCM arrays into a clean 16kHz 16-bit mono WAV Blob
  function encodeWav16k(chunks) {
    let totalLen = 0;
    for (const c of chunks) totalLen += c.length;

    // Trim excess leading/trailing silence (keep 250ms padding = 4000 samples)
    const flat = new Int16Array(totalLen);
    let offset = 0;
    for (const c of chunks) {
      flat.set(c, offset);
      offset += c.length;
    }

    const ampThreshold = 320; // ~1% full scale
    let startIdx = 0;
    while (startIdx < flat.length && Math.abs(flat[startIdx]) < ampThreshold) startIdx++;
    let endIdx = flat.length - 1;
    while (endIdx > startIdx && Math.abs(flat[endIdx]) < ampThreshold) endIdx--;

    if (endIdx <= startIdx) return null; // pure silence

    const pad = 4000; // 0.25s
    const sliceStart = Math.max(0, startIdx - pad);
    const sliceEnd = Math.min(flat.length, endIdx + pad);
    const trimmed = flat.subarray(sliceStart, sliceEnd);

    // Require at least 0.30s of trimmed audio (4800 samples)
    if (trimmed.length < 4800) return null;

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
    view.setUint32(16, 16, true); // PCM chunk size
    view.setUint16(20, 1, true);  // PCM format
    view.setUint16(22, 1, true);  // mono
    view.setUint32(24, 16000, true); // sample rate
    view.setUint32(28, 32000, true); // byte rate (16000 * 1 * 2)
    view.setUint16(32, 2, true);  // block align
    view.setUint16(34, 16, true); // bits per sample
    writeStr(36, 'data');
    view.setUint32(40, dataSize, true);

    const outBytes = new Uint8Array(buffer, 44);
    outBytes.set(new Uint8Array(trimmed.buffer, trimmed.byteOffset, trimmed.byteLength));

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

  async function stopAudioPipeline() {
    if (browserRestartTimer) {
      clearTimeout(browserRestartTimer);
      browserRestartTimer = null;
    }
    if (recognition) {
      try {
        recognition.onend = null;
        recognition.onerror = null;
        recognition.onresult = null;
        recognition.stop();
      } catch (_) {}
      recognition = null;
    }

    if (dgKeepAliveTimer) {
      clearInterval(dgKeepAliveTimer);
      dgKeepAliveTimer = null;
    }
    if (dgSocket) {
      try {
        if (dgSocket.readyState === WebSocket.OPEN) {
          dgSocket.send(JSON.stringify({ type: 'Finalize' }));
          dgSocket.send(JSON.stringify({ type: 'CloseStream' }));
        }
        setTimeout(() => {
          try { if (dgSocket) dgSocket.close(); } catch (_) {}
          dgSocket = null;
        }, 350);
      } catch (_) {
        dgSocket = null;
      }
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
      try { await audioContext.close(); } catch (_) {}
      audioContext = null;
    }
    if (mediaStream) {
      try {
        for (const track of mediaStream.getTracks()) track.stop();
      } catch (_) {}
      mediaStream = null;
    }

    pcmChunks = [];
    totalPcmSamples = 0;
    speechDetected = false;
    silenceMs = 0;
    speechMs = 0;
    activeMode = null;
  }

  async function initPcmCapture(onPcmChunk) {
    mediaStream = await navigator.mediaDevices.getUserMedia({
      audio: {
        echoCancellation: true,
        noiseSuppression: true,
        autoGainControl: true,
        channelCount: 1
      }
    });

    audioContext = new AudioContext();
    if (audioContext.state === 'suspended') {
      await audioContext.resume();
    }

    const workletUrl = chrome.runtime.getURL('pcm-worklet.js');
    await audioContext.audioWorklet.addModule(workletUrl);

    sourceNode = audioContext.createMediaStreamSource(mediaStream);
    workletNode = new AudioWorkletNode(audioContext, 'voxkey-pcm-processor');
    silentGain = audioContext.createGain();
    silentGain.gain.value = 0;

    workletNode.port.onmessage = (event) => {
      if (!event.data || event.data.type !== 'pcm') return;
      onPcmChunk(new Int16Array(event.data.buffer), event.data.rms);
    };

    sourceNode.connect(workletNode);
    workletNode.connect(silentGain);
    silentGain.connect(audioContext.destination);
  }

  // ==================== ENGINE 1: ZERO-KEY BROWSER LIVE SPEECH ====================
  function startBrowserEngine(config) {
    const SpeechRec = window.SpeechRecognition || window.webkitSpeechRecognition;
    if (!SpeechRec) {
      emit('VOICE_ERROR', { code: 'unsupported', message: 'Built-in browser speech is not available here. Add a free Groq key for Whisper AI!' });
      return;
    }

    activeMode = 'browser';
    isStopping = false;

    const launch = () => {
      if (isStopping || activeMode !== 'browser') return;
      const rec = new SpeechRec();
      rec.continuous = true;
      rec.interimResults = true;
      rec.maxAlternatives = 4;
      rec.lang = config.speechLang || 'en-US';

      rec.onstart = () => {
        emit('VOICE_STATE', { state: 'listening', engine: 'browser' });
      };

      rec.onresult = (event) => {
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
        const err = event.error || 'unknown';
        if (err === 'not-allowed' || err === 'service-not-allowed') {
          isStopping = true;
          stopAudioPipeline();
          emit('MIC_PERMISSION_REQUIRED', {});
          return;
        }
        if (err === 'no-speech' || err === 'aborted') {
          return; // normal pause, onend will gently restart if not stopping
        }
        emit('VOICE_ERROR', { code: err, message: `Browser mic error: ${err}` });
      };

      rec.onend = () => {
        if (!isStopping && activeMode === 'browser') {
          browserRestartTimer = setTimeout(launch, 180);
        } else {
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
  }

  // ==================== ENGINE 2: GROQ WHISPER TURBO + SMART VAD ====================
  async function startGroqEngine(config) {
    activeMode = 'groq';
    isStopping = false;
    pcmChunks = [];
    totalPcmSamples = 0;
    speechDetected = false;
    silenceMs = 0;
    speechMs = 0;

    const silenceLimitMs = Math.max(0, Number(config.autoStopSilenceSec ?? 1.1) * 1000);
    const maxChunkSamples = 16000 * 45; // safety cap 45 seconds per utterance
    const vadThreshold = 0.022; // rejects fan hum / quiet room noise cleanly
    const preSpeechRing = []; // keeps only last 400ms before speech starts (zero dead-air upload!)

    try {
      await initPcmCapture((int16Chunk, rms) => {
        if (activeMode !== 'groq') return;

        levelEmitTick++;
        emit('VOICE_LEVEL', { level: Math.min(1, rms * 7.5) });

        if (!speechDetected) {
          preSpeechRing.push(int16Chunk);
          if (preSpeechRing.length > 4) preSpeechRing.shift();

          if (rms >= vadThreshold) {
            speechDetected = true;
            silenceMs = 0;
            speechMs = 100;
            for (const c of preSpeechRing) {
              pcmChunks.push(c);
              totalPcmSamples += c.length;
            }
            preSpeechRing.length = 0;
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

        // Auto-flush utterance on snappy pause (default 1.1s!) or 45s safety cap
        const hitAutoPause = silenceLimitMs > 0 && speechMs >= 300 && silenceMs >= silenceLimitMs;
        const hitMaxLen = totalPcmSamples >= maxChunkSamples;

        if (hitAutoPause || hitMaxLen) {
          flushGroqBuffer(false);
        }
      });

      emit('VOICE_STATE', { state: 'listening', engine: 'groq' });
    } catch (err) {
      await stopAudioPipeline();
      if (err && (err.name === 'NotAllowedError' || err.name === 'PermissionDeniedError')) {
        emit('MIC_PERMISSION_REQUIRED', {});
      } else {
        emit('VOICE_ERROR', { code: 'mic_error', message: `Microphone error: ${err.message || err}` });
      }
    }
  }

  function flushGroqBuffer(andStop) {
    const chunksToSend = pcmChunks;
    const hadRealSpeech = speechDetected && speechMs >= 250;
    pcmChunks = [];
    totalPcmSamples = 0;
    speechDetected = false;
    silenceMs = 0;
    speechMs = 0;

    if (hadRealSpeech && chunksToSend.length > 0) {
      const wavBytes = encodeWav16k(chunksToSend);
      if (wavBytes) {
        emit('VOICE_STATE', { state: 'processing', engine: 'groq' });
        emit('VOICE_AUDIO_WAV', {
          engine: 'groq',
          wavBase64: uint8ToBase64(wavBytes),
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
  async function startDeepgramEngine(config) {
    const key = (config.deepgramApiKey || '').trim();
    if (!key) {
      emit('VOICE_ERROR', { code: 'no_key', message: 'Deepgram API key is empty. Paste it in VoxKey Settings.' });
      return;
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
    params.set('endpointing', '900');
    params.set('utterance_end_ms', '1400');
    params.set('language', config.eslRescueEnabled ? 'multi' : 'en');

    // Feed up to 50 Personal Word Bank keyterms directly into Nova-3!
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
        dgSocket.onopen = () => {
          clearTimeout(timeout);
          resolve();
        };
        dgSocket.onerror = () => {
          clearTimeout(timeout);
          reject(new Error('Could not connect to Deepgram (check your Deepgram API key)'));
        };
      });

      dgSocket.onmessage = (event) => {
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
              emit('VOICE_RAW_FINAL', {
                engine: 'deepgram',
                text: transcript,
                alternatives: [],
                lowConfWords
              });
            } else {
              emit('VOICE_INTERIM', { text: transcript, engine: 'deepgram' });
            }
          }
        } catch (_) {}
      };

      dgSocket.onclose = (ev) => {
        if (!isStopping && activeMode === 'deepgram') {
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

      await initPcmCapture((int16Chunk, rms) => {
        if (activeMode !== 'deepgram') return;
        emit('VOICE_LEVEL', { level: Math.min(1, rms * 7.5) });
        if (dgSocket && dgSocket.readyState === WebSocket.OPEN) {
          dgSocket.send(int16Chunk.buffer);
        }
      });

      emit('VOICE_STATE', { state: 'listening', engine: 'deepgram' });
    } catch (err) {
      await stopAudioPipeline();
      if (err && (err.name === 'NotAllowedError' || err.name === 'PermissionDeniedError')) {
        emit('MIC_PERMISSION_REQUIRED', {});
      } else {
        emit('VOICE_ERROR', { code: 'deepgram_error', message: String(err.message || err) });
      }
    }
  }

  chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
    if (!msg || msg.target !== 'offscreen') return;

    if (msg.type === 'START_VOICE') {
      currentConfig = msg.config || {};
      (async () => {
        await stopAudioPipeline();
        const engine = currentConfig.resolvedEngine || 'browser';
        if (engine === 'groq') {
          await startGroqEngine(currentConfig);
        } else if (engine === 'deepgram') {
          await startDeepgramEngine(currentConfig);
        } else {
          startBrowserEngine(currentConfig);
        }
        sendResponse({ ok: true });
      })();
      return true;
    }

    if (msg.type === 'STOP_VOICE') {
      isStopping = true;
      (async () => {
        let dispatchedGroq = false;
        if (activeMode === 'groq') {
          dispatchedGroq = flushGroqBuffer(true);
        }
        await stopAudioPipeline();
        if (!dispatchedGroq) {
          emit('VOICE_STATE', { state: 'idle' });
        }
        sendResponse({ ok: true });
      })();
      return true;
    }

    if (msg.type === 'PING_OFFSCREEN') {
      sendResponse({ ok: true, activeMode });
      return false;
    }
  });
})();
