// TabTranscriber MD - Offscreen Audio Capture & Real-Time Groq Whisper Pipeline
// Captura o áudio da guia via getUserMedia, mantém a reprodução nos alto-falantes via AudioContext.destination,
// fatia em arquivos .wav 16kHz mono 16-bit válidos e envia continuamente para whisper-large-v3-turbo.

const GROQ_TRANSCRIPTIONS_URL = 'https://api.groq.com/openai/v1/audio/transcriptions';
const WHISPER_MODEL = 'whisper-large-v3-turbo';
const TARGET_SAMPLE_RATE = 16000;
const SILENCE_RMS_THRESHOLD = 0.0022; // Evita enviar silêncio puro e reduz alucinações do Whisper
const MIN_FLUSH_DURATION_SEC = 0.8;
const MAX_STOP_DRAIN_MS = 25000;

// Frases clássicas de alucinação do Whisper em trechos de quase silêncio / música de fundo
const KNOWN_HALLUCINATIONS = new Set([
  'obrigado.',
  'obrigado por assistir.',
  'obrigado por assistir!',
  'obrigada por assistir.',
  'obrigada por assistir!',
  'inscreva-se no canal.',
  'legendas pela comunidade amara.org',
  'legendas feitas pela comunidade amara.org',
  'thank you.',
  'thank you for watching.',
  'thank you for watching!',
  'thanks for watching.',
  'thanks for watching!',
  'subtitles by the amara.org community',
  'you',
  '...'
]);

let mediaStream = null;
let audioContext = null;
let sourceNode = null;
let workletNode = null;

let isCapturing = false;
let isPaused = false;
let isStopping = false;

let apiKey = '';
let language = 'auto';
let chunkDurationSec = 6;
let inputSampleRate = 48000;

let pcmFrames = [];
let bufferedSamples = 0;
let chunkSequence = 0;
let consecutiveSilentChunks = 0;
let lastPromptContext = '';
let lastLevelSentAt = 0;

// Fila FIFO sequencial para garantir ordem cronológica na transcrição ao vivo
const uploadQueue = [];
let isProcessingQueue = false;
let queueDrainResolvers = [];

function notifySidePanel(payload) {
  chrome.runtime.sendMessage({ target: 'sidepanel', ...payload }).catch(() => {
    // Side Panel pode estar temporariamente fechado
  });
}

function notifyBackground(payload) {
  chrome.runtime.sendMessage({ target: 'background', ...payload }).catch(() => {});
}

function computeRms(float32Array) {
  let sumSq = 0;
  for (let i = 0; i < float32Array.length; i++) {
    const s = float32Array[i];
    sumSq += s * s;
  }
  return Math.sqrt(sumSq / Math.max(1, float32Array.length));
}

function concatFloat32Arrays(arrays, totalLength) {
  const merged = new Float32Array(totalLength);
  let offset = 0;
  for (const arr of arrays) {
    merged.set(arr, offset);
    offset += arr.length;
  }
  return merged;
}

// Reamostragem linear de sampleRate nativo (ex.: 48kHz) para 16kHz (ideal para Whisper e arquivos leves)
function downsampleBuffer(buffer, fromRate, toRate) {
  if (fromRate === toRate) {
    return buffer;
  }
  const ratio = fromRate / toRate;
  const newLength = Math.max(1, Math.round(buffer.length / ratio));
  const result = new Float32Array(newLength);

  for (let i = 0; i < newLength; i++) {
    const srcIndex = i * ratio;
    const index0 = Math.floor(srcIndex);
    const index1 = Math.min(index0 + 1, buffer.length - 1);
    const frac = srcIndex - index0;
    result[i] = buffer[index0] + (buffer[index1] - buffer[index0]) * frac;
  }
  return result;
}

// Gera um arquivo .wav (RIFF/WAVE PCM 16-bit mono) 100% válido por chunk
function encodeWavBlob(samplesFloat32, sampleRate) {
  const numChannels = 1;
  const bitsPerSample = 16;
  const bytesPerSample = bitsPerSample / 8;
  const blockAlign = numChannels * bytesPerSample;
  const byteRate = sampleRate * blockAlign;
  const dataSize = samplesFloat32.length * bytesPerSample;

  const buffer = new ArrayBuffer(44 + dataSize);
  const view = new DataView(buffer);

  const writeAscii = (offset, str) => {
    for (let i = 0; i < str.length; i++) {
      view.setUint8(offset + i, str.charCodeAt(i));
    }
  };

  writeAscii(0, 'RIFF');
  view.setUint32(4, 36 + dataSize, true);
  writeAscii(8, 'WAVE');
  writeAscii(12, 'fmt ');
  view.setUint32(16, 16, true); // Subchunk1Size (PCM)
  view.setUint16(20, 1, true); // AudioFormat = 1 (PCM)
  view.setUint16(22, numChannels, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, byteRate, true);
  view.setUint16(32, blockAlign, true);
  view.setUint16(34, bitsPerSample, true);
  writeAscii(36, 'data');
  view.setUint32(40, dataSize, true);

  let offset = 44;
  for (let i = 0; i < samplesFloat32.length; i++) {
    const clamped = Math.max(-1, Math.min(1, samplesFloat32[i]));
    const int16 = clamped < 0 ? clamped * 0x8000 : clamped * 0x7fff;
    view.setInt16(offset, int16, true);
    offset += 2;
  }

  return new Blob([buffer], { type: 'audio/wav' });
}

function flushBufferedAudio({ force = false } = {}) {
  if (bufferedSamples === 0) return;

  const durationSec = bufferedSamples / inputSampleRate;
  if (!force && durationSec < chunkDurationSec) {
    return;
  }
  if (force && durationSec < MIN_FLUSH_DURATION_SEC) {
    pcmFrames = [];
    bufferedSamples = 0;
    return;
  }

  const merged = concatFloat32Arrays(pcmFrames, bufferedSamples);
  pcmFrames = [];
  bufferedSamples = 0;

  const rms = computeRms(merged);
  if (rms < SILENCE_RMS_THRESHOLD) {
    consecutiveSilentChunks += 1;
    if (consecutiveSilentChunks >= 2) {
      notifySidePanel({
        type: 'SILENCE_STATE',
        isSilent: true,
        message: 'Nenhum áudio detectado na guia. Verifique se o vídeo está reproduzindo e sem mudo.'
      });
    }
    return;
  }

  if (consecutiveSilentChunks >= 2) {
    notifySidePanel({ type: 'SILENCE_STATE', isSilent: false });
  }
  consecutiveSilentChunks = 0;

  const downsampled = downsampleBuffer(merged, inputSampleRate, TARGET_SAMPLE_RATE);
  const wavBlob = encodeWavBlob(downsampled, TARGET_SAMPLE_RATE);
  const currentChunkIndex = ++chunkSequence;

  uploadQueue.push({
    chunkIndex: currentChunkIndex,
    wavBlob,
    rms
  });

  processUploadQueue();
}

function extractCleanText(data, chunkRms) {
  let text = '';

  if (Array.isArray(data?.segments) && data.segments.length > 0) {
    const validParts = [];
    for (const seg of data.segments) {
      const segText = (seg.text || '').trim();
      if (!segText) continue;

      const noSpeechProb = typeof seg.no_speech_prob === 'number' ? seg.no_speech_prob : 0;
      const avgLogprob = typeof seg.avg_logprob === 'number' ? seg.avg_logprob : 0;

      // Descarta segmentos com altíssima probabilidade de ser ruído/silêncio
      if (noSpeechProb > 0.85 && avgLogprob < -0.9) {
        continue;
      }
      validParts.push(segText);
    }
    text = validParts.join(' ').trim();
  } else {
    text = (data?.text || '').trim();
  }

  if (!text) return '';

  // Se o trecho tinha volume muito baixo e o texto bate exatamente com alucinação clássica, ignora
  const normalized = text.toLowerCase().trim();
  if (chunkRms < 0.012 && KNOWN_HALLUCINATIONS.has(normalized)) {
    return '';
  }

  return text;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function transcribeChunkWithRetry(item) {
  const maxAttempts = 3;

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    const formData = new FormData();
    formData.append('file', item.wavBlob, `chunk-${String(item.chunkIndex).padStart(4, '0')}.wav`);
    formData.append('model', WHISPER_MODEL);
    formData.append('response_format', 'verbose_json');
    formData.append('temperature', '0');

    if (language === 'pt' || language === 'en') {
      formData.append('language', language);
    }

    // Fornece contexto curto do trecho anterior para melhorar pontuação e continuidade
    if (lastPromptContext) {
      formData.append('prompt', lastPromptContext);
    }

    let response;
    try {
      response = await fetch(GROQ_TRANSCRIPTIONS_URL, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${apiKey}`
        },
        body: formData
      });
    } catch (networkErr) {
      if (attempt < maxAttempts) {
        await sleep(1500 * attempt);
        continue;
      }
      notifySidePanel({
        type: 'TRANSCRIPT_WARNING',
        message: 'Falha de rede ao enviar um bloco de áudio para a Groq. Tentando manter os próximos blocos.'
      });
      return;
    }

    if (response.ok) {
      const data = await response.json();
      const text = extractCleanText(data, item.rms);
      if (text) {
        // Mantém últimos ~180 caracteres como contexto para o próximo bloco
        const combined = `${lastPromptContext} ${text}`.trim();
        lastPromptContext = combined.slice(-180);

        notifySidePanel({
          type: 'TRANSCRIPT_CHUNK',
          chunkIndex: item.chunkIndex,
          text
        });
      }
      return;
    }

    // Trata códigos de erro específicos da API da Groq
    let errorDetail = '';
    try {
      const errBody = await response.json();
      errorDetail = errBody?.error?.message || '';
    } catch {
      errorDetail = response.statusText || '';
    }

    if (response.status === 401 || response.status === 403) {
      const fatalMsg =
        'Chave da API da Groq inválida ou sem permissão (HTTP 401). Verifique sua GROQ_API_KEY nas configurações.';
      uploadQueue.length = 0;
      notifyBackground({ type: 'OFFSCREEN_FATAL_ERROR', error: fatalMsg });
      return;
    }

    if (response.status === 429) {
      const retryAfterHeader = parseFloat(response.headers.get('retry-after') || '');
      const waitMs = Number.isFinite(retryAfterHeader)
        ? Math.min(Math.max(retryAfterHeader * 1000, 1500), 15000)
        : 2500 * attempt;

      notifySidePanel({
        type: 'TRANSCRIPT_WARNING',
        message: `Limite de requisições da API da Groq atingido (429). Aguardando ${Math.ceil(waitMs / 1000)}s para reenviar...`
      });

      if (attempt < maxAttempts) {
        await sleep(waitMs);
        continue;
      }
      return;
    }

    if (response.status >= 500 && attempt < maxAttempts) {
      await sleep(1500 * attempt);
      continue;
    }

    notifySidePanel({
      type: 'TRANSCRIPT_WARNING',
      message: `Erro da API Groq (${response.status}): ${errorDetail || 'não foi possível transcrever este bloco.'}`
    });
    return;
  }
}

async function processUploadQueue() {
  if (isProcessingQueue) return;
  isProcessingQueue = true;

  try {
    while (uploadQueue.length > 0) {
      const nextItem = uploadQueue.shift();
      notifySidePanel({
        type: 'QUEUE_STATUS',
        pending: uploadQueue.length + 1
      });
      await transcribeChunkWithRetry(nextItem);
    }
  } finally {
    isProcessingQueue = false;
    notifySidePanel({ type: 'QUEUE_STATUS', pending: 0 });
    while (queueDrainResolvers.length > 0) {
      const resolve = queueDrainResolvers.shift();
      resolve();
    }
  }
}

function waitForQueueDrain(timeoutMs = MAX_STOP_DRAIN_MS) {
  if (!isProcessingQueue && uploadQueue.length === 0) {
    return Promise.resolve();
  }
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, timeoutMs);
    queueDrainResolvers.push(() => {
      clearTimeout(timer);
      resolve();
    });
  });
}

async function teardownAudio() {
  isCapturing = false;
  isPaused = false;

  if (workletNode) {
    try {
      workletNode.port.onmessage = null;
      workletNode.disconnect();
    } catch {}
    workletNode = null;
  }

  if (sourceNode) {
    try {
      sourceNode.disconnect();
    } catch {}
    sourceNode = null;
  }

  if (audioContext) {
    try {
      await audioContext.close();
    } catch {}
    audioContext = null;
  }

  if (mediaStream) {
    try {
      for (const track of mediaStream.getTracks()) {
        track.onended = null;
        track.stop();
      }
    } catch {}
    mediaStream = null;
  }

  pcmFrames = [];
  bufferedSamples = 0;
}

async function startCapture(config) {
  await teardownAudio();

  apiKey = config.apiKey;
  language = config.language || 'auto';
  chunkDurationSec = Number(config.chunkDurationSec) || 6;
  chunkSequence = 0;
  consecutiveSilentChunks = 0;
  lastPromptContext = '';
  isStopping = false;

  try {
    mediaStream = await navigator.mediaDevices.getUserMedia({
      audio: {
        mandatory: {
          chromeMediaSource: 'tab',
          chromeMediaSourceId: config.streamId
        }
      },
      video: false
    });
  } catch (err) {
    throw new Error(`Não foi possível capturar o stream de áudio da guia: ${err.message || err}`);
  }

  const audioTracks = mediaStream.getAudioTracks();
  if (!audioTracks || audioTracks.length === 0) {
    await teardownAudio();
    throw new Error('A guia selecionada não forneceu uma trilha de áudio válida.');
  }

  audioTracks[0].onended = () => {
    if (!isStopping && isCapturing) {
      notifyBackground({
        type: 'OFFSCREEN_STREAM_ENDED',
        reason: 'A captura de áudio foi interrompida pela guia ou pelo navegador.'
      });
    }
  };

  audioContext = new AudioContext();
  if (audioContext.state === 'suspended') {
    await audioContext.resume();
  }
  inputSampleRate = audioContext.sampleRate;

  sourceNode = audioContext.createMediaStreamSource(mediaStream);

  // REGRA CRÍTICA: Reconecta o áudio capturado diretamente à saída padrão (alto-falantes/fones)
  // para que o vídeo continue audível normalmente enquanto é gravado.
  sourceNode.connect(audioContext.destination);

  await audioContext.audioWorklet.addModule(chrome.runtime.getURL('pcm-processor.js'));
  workletNode = new AudioWorkletNode(audioContext, 'pcm-capture-processor');

  // Conecta apenas source -> worklet (NÃO conecta worklet -> destination, evitando áudio duplicado/eco)
  sourceNode.connect(workletNode);

  isCapturing = true;
  isPaused = false;

  workletNode.port.onmessage = (event) => {
    if (!isCapturing) return;

    const samples = event.data;
    if (!(samples instanceof Float32Array) || samples.length === 0) return;

    // Envia medidor visual de volume para o Side Panel (~6x por segundo)
    const now = performance.now();
    if (now - lastLevelSentAt >= 170) {
      lastLevelSentAt = now;
      const rms = computeRms(samples);
      // Normalização perceptual suave para o medidor visual (0..1)
      const level = isPaused ? 0 : Math.min(1, Math.sqrt(rms) * 2.2);
      notifySidePanel({
        type: 'AUDIO_LEVEL',
        level
      });
    }

    if (isPaused) return;

    pcmFrames.push(samples);
    bufferedSamples += samples.length;

    const targetSamples = Math.floor(inputSampleRate * chunkDurationSec);
    if (bufferedSamples >= targetSamples) {
      flushBufferedAudio({ force: false });
    }
  };
}

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  if (!message || message.target !== 'offscreen') {
    return false;
  }

  (async () => {
    try {
      switch (message.type) {
        case 'OFFSCREEN_START': {
          await startCapture(message);
          sendResponse({ ok: true });
          break;
        }
        case 'OFFSCREEN_PAUSE': {
          if (isCapturing && !isPaused) {
            isPaused = true;
            // Envia o trecho já acumulado antes da pausa para não perder as últimas palavras
            flushBufferedAudio({ force: true });
          }
          sendResponse({ ok: true });
          break;
        }
        case 'OFFSCREEN_RESUME': {
          if (isCapturing && isPaused) {
            isPaused = false;
            consecutiveSilentChunks = 0;
          }
          sendResponse({ ok: true });
          break;
        }
        case 'OFFSCREEN_STOP': {
          isStopping = true;
          const wasRecording = isCapturing && !isPaused;
          isCapturing = false;
          isPaused = false;

          // Envia o último pedaço pendente antes de encerrar os recursos de áudio
          if (wasRecording) {
            flushBufferedAudio({ force: true });
          }

          await teardownAudio();

          // Aguarda finalizar os blocos já na fila da Groq antes de fechar o documento offscreen
          await waitForQueueDrain(MAX_STOP_DRAIN_MS);
          sendResponse({ ok: true });
          break;
        }
        default:
          sendResponse({ ok: false, error: `Comando offscreen desconhecido: ${message.type}` });
      }
    } catch (err) {
      sendResponse({ ok: false, error: err?.message || 'Erro no processador offscreen.' });
    }
  })();

  return true;
});
