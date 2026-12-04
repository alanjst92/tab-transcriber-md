// TabTranscriber MD - AudioWorkletProcessor para captura contínua de PCM mono sem cortes.

class PcmCaptureProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    this._bufferSize = 2048;
    this._buffer = new Float32Array(this._bufferSize);
    this._writeIndex = 0;
  }

  process(inputs) {
    const input = inputs[0];
    if (!input || input.length === 0) {
      return true;
    }

    const numChannels = input.length;
    const channel0 = input[0];
    if (!channel0 || channel0.length === 0) {
      return true;
    }

    const frameCount = channel0.length;

    for (let i = 0; i < frameCount; i++) {
      // Faz downmix limpo de estéreo/multicanal para mono
      let sample = 0;
      for (let ch = 0; ch < numChannels; ch++) {
        sample += input[ch][i] || 0;
      }
      sample /= numChannels;

      this._buffer[this._writeIndex++] = sample;

      if (this._writeIndex >= this._bufferSize) {
        const chunk = this._buffer;
        this.port.postMessage(chunk, [chunk.buffer]);
        this._buffer = new Float32Array(this._bufferSize);
        this._writeIndex = 0;
      }
    }

    return true;
  }
}

registerProcessor('pcm-capture-processor', PcmCaptureProcessor);
