/**
 * VoxKey AI — AudioWorkletProcessor
 * Downsamples microphone audio cleanly to 16kHz mono Int16 PCM and reports RMS energy for VAD & live visualizer.
 */
class VoxKeyPcmProcessor extends AudioWorkletProcessor {
  constructor(options) {
    super();
    this.targetSampleRate = 16000;
    this.inputSampleRate = sampleRate || 48000;
    this.ratio = this.inputSampleRate / this.targetSampleRate;
    this.remainder = new Float32Array(0);
    this.chunkBuffer = [];
    this.chunkSamplesTarget = 1600; // 100ms at 16kHz
    this.bufferedSamples = 0;
  }

  process(inputs) {
    const input = inputs[0];
    if (!input || !input[0] || input[0].length === 0) return true;

    const channelData = input[0];

    // Combine with any fractional remainder from previous quantum
    const combined = new Float32Array(this.remainder.length + channelData.length);
    combined.set(this.remainder, 0);
    combined.set(channelData, this.remainder.length);

    const outLength = Math.floor(combined.length / this.ratio);
    if (outLength <= 0) {
      this.remainder = combined;
      return true;
    }

    const pcm16 = new Int16Array(outLength);
    let sumSq = 0;

    for (let i = 0; i < outLength; i++) {
      const start = Math.floor(i * this.ratio);
      const end = Math.min(Math.floor((i + 1) * this.ratio), combined.length);
      let acc = 0;
      let count = 0;
      for (let j = start; j < end; j++) {
        acc += combined[j];
        count++;
      }
      const sample = count > 0 ? acc / count : combined[start];
      sumSq += sample * sample;
      const clamped = Math.max(-1, Math.min(1, sample));
      pcm16[i] = clamped < 0 ? clamped * 0x8000 : clamped * 0x7fff;
    }

    const consumed = Math.floor(outLength * this.ratio);
    this.remainder = combined.slice(consumed);

    this.chunkBuffer.push(pcm16);
    this.bufferedSamples += pcm16.length;

    if (this.bufferedSamples >= this.chunkSamplesTarget) {
      const merged = new Int16Array(this.bufferedSamples);
      let offset = 0;
      for (const part of this.chunkBuffer) {
        merged.set(part, offset);
        offset += part.length;
      }
      this.chunkBuffer = [];
      this.bufferedSamples = 0;

      // Compute RMS of this 100ms chunk (0..1)
      let totalSq = 0;
      for (let i = 0; i < merged.length; i++) {
        const f = merged[i] / 32768;
        totalSq += f * f;
      }
      const rms = Math.sqrt(totalSq / merged.length);

      this.port.postMessage({
        type: 'pcm',
        rms,
        buffer: merged.buffer
      }, [merged.buffer]);
    }

    return true;
  }
}

registerProcessor('voxkey-pcm-processor', VoxKeyPcmProcessor);
