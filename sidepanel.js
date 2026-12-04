// TabTranscriber MD - Side Panel Controller
// Gerencia configurações, controles de captura, transcrição ao vivo com auto-scroll,
// revisão pós-captura com Groq Llama 3.3 70B e download automático em Markdown (.md).

const GROQ_CHAT_COMPLETIONS_URL = 'https://api.groq.com/openai/v1/chat/completions';
const LLAMA_MODEL = 'llama-3.3-70b-versatile';
const REVISION_SYSTEM_PROMPT =
  'Você é um revisor de textos. Receba a transcrição bruta a seguir, corrija erros evidentes de pontuação e reconhecimento de fala, mantenha o idioma original de cada trecho (português ou inglês) sem traduzir e organize o conteúdo em parágrafos fluidos e bem estruturados. Não adicione introduções, comentários nem marcações de tempo.';

const STORAGE_KEYS = {
  API_KEY: 'groqApiKey',
  LANGUAGE: 'transcriptionLanguage',
  DRAFT_CHUNKS: 'draftTranscriptChunks',
  DRAFT_META: 'draftTranscriptMeta'
};

const LANGUAGE_LABELS = {
  auto: 'Auto (PT/EN)',
  pt: 'Português',
  en: 'Inglês'
};

// Elementos de UI
const el = {
  btnToggleConfig: document.getElementById('btnToggleConfig'),
  configSummaryPill: document.getElementById('configSummaryPill'),
  configPanel: document.getElementById('configPanel'),
  apiKeyInput: document.getElementById('apiKeyInput'),
  btnToggleKeyVisibility: document.getElementById('btnToggleKeyVisibility'),
  btnSaveKey: document.getElementById('btnSaveKey'),
  languageSelect: document.getElementById('languageSelect'),

  statusDot: document.getElementById('statusDot'),
  statusLabel: document.getElementById('statusLabel'),
  audioMeterBars: Array.from(document.querySelectorAll('#audioMeter .meter-bar')),
  timerDisplay: document.getElementById('timerDisplay'),
  activeTabTitle: document.getElementById('activeTabTitle'),

  btnStart: document.getElementById('btnStart'),
  btnPauseResume: document.getElementById('btnPauseResume'),
  pauseIcon: document.getElementById('pauseIcon'),
  resumeIcon: document.getElementById('resumeIcon'),
  pauseResumeLabel: document.getElementById('pauseResumeLabel'),
  btnStopDownload: document.getElementById('btnStopDownload'),
  stopDownloadLabel: document.getElementById('stopDownloadLabel'),

  alertBanner: document.getElementById('alertBanner'),
  alertMessage: document.getElementById('alertMessage'),
  btnDismissAlert: document.getElementById('btnDismissAlert'),

  pendingBadge: document.getElementById('pendingBadge'),
  btnCopy: document.getElementById('btnCopy'),
  btnClear: document.getElementById('btnClear'),
  transcriptContainer: document.getElementById('transcriptContainer'),
  emptyState: document.getElementById('emptyState'),
  transcriptContent: document.getElementById('transcriptContent'),
  btnScrollBottom: document.getElementById('btnScrollBottom'),
  statsDisplay: document.getElementById('statsDisplay')
};

// Estado local do Side Panel
let savedApiKey = '';
let selectedLanguage = 'auto';
let recordingState = {
  status: 'idle',
  tabId: null,
  tabTitle: '',
  tabUrl: '',
  startedAt: null,
  pausedAt: null,
  accumulatedPausedMs: 0
};
let isPostProcessing = false;
let transcriptChunks = []; // Array de strings recebidas em tempo real
let revisedText = ''; // Preenchido após revisão com Llama 3.3
let captureMeta = {
  tabTitle: '',
  tabUrl: '',
  startedAt: null
};

let autoScrollEnabled = true;
let timerInterval = null;
let alertAutoHideTimer = null;

// Utilitários de comunicação com o Background Service Worker
function sendToBackground(message) {
  return new Promise((resolve, reject) => {
    chrome.runtime.sendMessage({ target: 'background', ...message }, (response) => {
      if (chrome.runtime.lastError) {
        reject(new Error(chrome.runtime.lastError.message));
        return;
      }
      resolve(response);
    });
  });
}

// ---------- Alertas ----------
function showAlert(message, type = 'info', autoHideMs = 0) {
  if (alertAutoHideTimer) {
    clearTimeout(alertAutoHideTimer);
    alertAutoHideTimer = null;
  }
  el.alertMessage.textContent = message;
  el.alertBanner.className = `alert-banner ${type}`;
  el.alertBanner.classList.remove('hidden');

  if (autoHideMs > 0) {
    alertAutoHideTimer = setTimeout(() => {
      hideAlert();
    }, autoHideMs);
  }
}

function hideAlert() {
  if (alertAutoHideTimer) {
    clearTimeout(alertAutoHideTimer);
    alertAutoHideTimer = null;
  }
  el.alertBanner.classList.add('hidden');
}

// ---------- Configurações ----------
function setConfigPanelOpen(open) {
  el.configPanel.classList.toggle('hidden', !open);
  el.btnToggleConfig.setAttribute('aria-expanded', String(open));
}

function updateConfigPill() {
  const langLabel = LANGUAGE_LABELS[selectedLanguage] || 'Auto (PT/EN)';
  if (savedApiKey) {
    el.configSummaryPill.textContent = `API OK • ${langLabel}`;
    el.configSummaryPill.classList.add('configured');
    el.configSummaryPill.classList.remove('missing');
  } else {
    el.configSummaryPill.textContent = 'Configurar API';
    el.configSummaryPill.classList.add('missing');
    el.configSummaryPill.classList.remove('configured');
  }
}

async function loadSettingsAndDraft() {
  const stored = await chrome.storage.local.get([
    STORAGE_KEYS.API_KEY,
    STORAGE_KEYS.LANGUAGE,
    STORAGE_KEYS.DRAFT_CHUNKS,
    STORAGE_KEYS.DRAFT_META
  ]);

  savedApiKey = (stored[STORAGE_KEYS.API_KEY] || '').trim();
  selectedLanguage = stored[STORAGE_KEYS.LANGUAGE] || 'auto';

  el.apiKeyInput.value = savedApiKey;
  el.languageSelect.value = selectedLanguage;
  updateConfigPill();

  // Abre automaticamente a configuração se ainda não houver API Key
  if (!savedApiKey) {
    setConfigPanelOpen(true);
  }

  if (Array.isArray(stored[STORAGE_KEYS.DRAFT_CHUNKS]) && stored[STORAGE_KEYS.DRAFT_CHUNKS].length > 0) {
    transcriptChunks = stored[STORAGE_KEYS.DRAFT_CHUNKS];
    captureMeta = stored[STORAGE_KEYS.DRAFT_META] || captureMeta;
    renderFullTranscript();
  }
}

async function saveDraft() {
  try {
    await chrome.storage.local.set({
      [STORAGE_KEYS.DRAFT_CHUNKS]: transcriptChunks,
      [STORAGE_KEYS.DRAFT_META]: captureMeta
    });
  } catch {
    // Ignora erro silencioso se o rascunho exceder quota
  }
}

async function saveApiKey() {
  const key = el.apiKeyInput.value.trim();
  if (!key) {
    showAlert('Digite sua GROQ_API_KEY antes de salvar.', 'warning', 4500);
    el.apiKeyInput.focus();
    return;
  }

  if (!key.startsWith('gsk_')) {
    showAlert(
      'Chave salva, mas atenção: chaves da Groq geralmente começam com "gsk_". Verifique se ela foi copiada por completo.',
      'warning',
      6000
    );
  } else {
    showAlert('GROQ_API_KEY salva com sucesso.', 'success', 3000);
  }

  savedApiKey = key;
  await chrome.storage.local.set({ [STORAGE_KEYS.API_KEY]: savedApiKey });
  updateConfigPill();
  setConfigPanelOpen(false);
}

// ---------- Timer e Medidor de Áudio ----------
function formatElapsed(ms) {
  const totalSeconds = Math.max(0, Math.floor(ms / 1000));
  const hrs = Math.floor(totalSeconds / 3600);
  const mins = Math.floor((totalSeconds % 3600) / 60);
  const secs = totalSeconds % 60;
  const mm = String(mins).padStart(2, '0');
  const ss = String(secs).padStart(2, '0');
  return hrs > 0 ? `${String(hrs).padStart(2, '0')}:${mm}:${ss}` : `${mm}:${ss}`;
}

function updateTimerDisplay() {
  if (!recordingState.startedAt || recordingState.status === 'idle') {
    el.timerDisplay.textContent = '00:00';
    return;
  }
  const startMs = Date.parse(recordingState.startedAt);
  const refNow =
    recordingState.status === 'paused' && recordingState.pausedAt
      ? recordingState.pausedAt
      : Date.now();
  const elapsed = refNow - startMs - (recordingState.accumulatedPausedMs || 0);
  el.timerDisplay.textContent = formatElapsed(elapsed);
}

function syncTimerLoop() {
  if (timerInterval) {
    clearInterval(timerInterval);
    timerInterval = null;
  }
  updateTimerDisplay();
  if (recordingState.status === 'recording') {
    timerInterval = setInterval(updateTimerDisplay, 500);
  }
}

function updateAudioMeter(level = 0) {
  const weights = [0.45, 0.75, 1.0, 0.8, 0.5];
  el.audioMeterBars.forEach((bar, i) => {
    const scaled = Math.min(1, level * weights[i] * 1.15);
    const heightPx = Math.round(3 + scaled * 11);
    bar.style.height = `${heightPx}px`;
    bar.classList.toggle('active', scaled > 0.12);
  });
}

// ---------- Renderização da Transcrição & Auto-Scroll ----------
function getRawTranscriptText() {
  return transcriptChunks.join(' ').replace(/\s+/g, ' ').trim();
}

function getDisplayedText() {
  return revisedText || getRawTranscriptText();
}

function updateStatsAndActionButtons() {
  const text = getDisplayedText();
  const hasText = text.length > 0;
  const wordCount = hasText ? text.split(/\s+/).filter(Boolean).length : 0;

  el.statsDisplay.textContent =
    wordCount === 1 ? '1 palavra' : `${wordCount.toLocaleString('pt-BR')} palavras`;

  el.emptyState.classList.toggle('hidden', hasText);
  el.btnCopy.disabled = !hasText || isPostProcessing;
  el.btnClear.disabled = !hasText || isPostProcessing;

  const isActive =
    recordingState.status === 'recording' || recordingState.status === 'paused';

  // Permite exportar mesmo após parada inesperada (ex.: guia fechada) se já houver texto
  el.btnStopDownload.disabled =
    isPostProcessing || recordingState.status === 'starting' || recordingState.status === 'stopping' || (!isActive && !hasText);

  el.stopDownloadLabel.textContent = isActive
    ? 'Parar e Baixar .md'
    : 'Organizar e Baixar .md';
}

function scrollToBottomIfEnabled() {
  if (!autoScrollEnabled) return;
  el.transcriptContainer.scrollTop = el.transcriptContainer.scrollHeight;
}

function appendTranscriptChunk(text) {
  const cleaned = (text || '').trim();
  if (!cleaned) return;

  // Se havia texto revisado de uma sessão anterior e usuário iniciou nova gravação sem limpar
  if (revisedText) {
    revisedText = '';
    el.transcriptContent.classList.remove('transcript-revised');
    el.transcriptContent.textContent = '';
    transcriptChunks.forEach((chunk, idx) => {
      const span = document.createElement('span');
      span.className = 'transcript-chunk';
      span.textContent = (idx > 0 ? ' ' : '') + chunk;
      el.transcriptContent.appendChild(span);
    });
  }

  const needsSpace = transcriptChunks.length > 0;
  transcriptChunks.push(cleaned);

  const span = document.createElement('span');
  span.className = 'transcript-chunk';
  span.textContent = (needsSpace ? ' ' : '') + cleaned;
  el.transcriptContent.appendChild(span);

  updateStatsAndActionButtons();
  scrollToBottomIfEnabled();
  saveDraft();
}

function renderFullTranscript() {
  el.transcriptContent.innerHTML = '';
  el.transcriptContent.classList.remove('transcript-revised');

  if (revisedText) {
    el.transcriptContent.classList.add('transcript-revised');
    const paragraphs = revisedText.split(/\n{2,}/).filter((p) => p.trim());
    for (const para of paragraphs) {
      const p = document.createElement('p');
      p.textContent = para.trim();
      el.transcriptContent.appendChild(p);
    }
  } else if (transcriptChunks.length > 0) {
    transcriptChunks.forEach((chunk, idx) => {
      const span = document.createElement('span');
      span.className = 'transcript-chunk';
      span.textContent = (idx > 0 ? ' ' : '') + chunk;
      el.transcriptContent.appendChild(span);
    });
  }

  updateStatsAndActionButtons();
  scrollToBottomIfEnabled();
}

// ---------- Atualização da UI de Estado ----------
function renderStatusUI() {
  const st = isPostProcessing ? 'processing' : recordingState.status;

  el.statusDot.className = 'status-dot';
  if (st === 'recording') {
    el.statusDot.classList.add('recording');
    el.statusLabel.textContent = 'Gravando e transcrevendo...';
  } else if (st === 'paused') {
    el.statusDot.classList.add('paused');
    el.statusLabel.textContent = 'Gravação pausada';
    updateAudioMeter(0);
  } else if (st === 'starting') {
    el.statusDot.classList.add('processing');
    el.statusLabel.textContent = 'Iniciando captura de áudio...';
  } else if (st === 'stopping') {
    el.statusDot.classList.add('processing');
    el.statusLabel.textContent = 'Finalizando últimos blocos de áudio...';
    updateAudioMeter(0);
  } else if (st === 'processing') {
    el.statusDot.classList.add('processing');
    el.statusLabel.textContent = 'Revisando texto com Llama 3.3...';
    updateAudioMeter(0);
  } else {
    el.statusDot.classList.add('idle');
    el.statusLabel.textContent = 'Pronto para gravar';
    updateAudioMeter(0);
  }

  const displayTabTitle = recordingState.tabTitle || captureMeta.tabTitle;
  if (displayTabTitle) {
    el.activeTabTitle.textContent = `Guia: ${displayTabTitle}`;
    el.activeTabTitle.title = displayTabTitle;
  } else {
    el.activeTabTitle.textContent = 'Nenhuma guia em captura';
    el.activeTabTitle.title = '';
  }

  const isIdle = recordingState.status === 'idle';
  const isRecording = recordingState.status === 'recording';
  const isPaused = recordingState.status === 'paused';

  el.btnStart.disabled = !isIdle || isPostProcessing;
  el.btnPauseResume.disabled = (!isRecording && !isPaused) || isPostProcessing;
  el.languageSelect.disabled = !isIdle || isPostProcessing;

  if (isPaused) {
    el.pauseResumeLabel.textContent = 'Retomar';
    el.pauseIcon.classList.add('hidden');
    el.resumeIcon.classList.remove('hidden');
  } else {
    el.pauseResumeLabel.textContent = 'Pausar';
    el.pauseIcon.classList.remove('hidden');
    el.resumeIcon.classList.add('hidden');
  }

  syncTimerLoop();
  updateStatsAndActionButtons();
}

// ---------- Pós-processamento com Groq Llama 3.3 70B & Exportação .md ----------
function splitIntoSegments(text, maxChars = 22000) {
  if (text.length <= maxChars) return [text];

  const segments = [];
  let cursor = 0;
  while (cursor < text.length) {
    if (text.length - cursor <= maxChars) {
      segments.push(text.slice(cursor).trim());
      break;
    }
    // Tenta cortar no fim de uma frase ou espaço para não quebrar palavras
    let cut = text.lastIndexOf('. ', cursor + maxChars);
    if (cut <= cursor + maxChars * 0.5) {
      cut = text.lastIndexOf(' ', cursor + maxChars);
    }
    if (cut <= cursor) {
      cut = cursor + maxChars;
    } else {
      cut += 1;
    }
    segments.push(text.slice(cursor, cut).trim());
    cursor = cut;
  }
  return segments.filter(Boolean);
}

async function callLlamaRevisionSegment(segmentText) {
  const maxAttempts = 2;

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    const response = await fetch(GROQ_CHAT_COMPLETIONS_URL, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${savedApiKey}`
      },
      body: JSON.stringify({
        model: LLAMA_MODEL,
        temperature: 0.2,
        messages: [
          { role: 'system', content: REVISION_SYSTEM_PROMPT },
          { role: 'user', content: segmentText }
        ]
      })
    });

    if (response.ok) {
      const data = await response.json();
      const content = data?.choices?.[0]?.message?.content?.trim();
      if (!content) {
        throw new Error('A API retornou uma resposta vazia na revisão.');
      }
      return content;
    }

    if (response.status === 429 && attempt < maxAttempts) {
      const retryAfter = parseFloat(response.headers.get('retry-after') || '3');
      const waitMs = Math.min(Math.max(retryAfter * 1000, 2000), 10000);
      await new Promise((r) => setTimeout(r, waitMs));
      continue;
    }

    let detail = '';
    try {
      const errData = await response.json();
      detail = errData?.error?.message || '';
    } catch {
      detail = response.statusText || '';
    }
    throw new Error(`HTTP ${response.status}${detail ? `: ${detail}` : ''}`);
  }
}

async function reviseTranscriptWithLlama(rawText) {
  const segments = splitIntoSegments(rawText, 22000);
  const revisedParts = [];

  for (let i = 0; i < segments.length; i++) {
    if (segments.length > 1) {
      el.statusLabel.textContent = `Revisando parte ${i + 1}/${segments.length} com Llama 3.3...`;
    }
    const revised = await callLlamaRevisionSegment(segments[i]);
    revisedParts.push(revised);
  }

  return revisedParts.join('\n\n');
}

function formatDateTimePtBr(date) {
  const pad = (n) => String(n).padStart(2, '0');
  return `${pad(date.getDate())}/${pad(date.getMonth() + 1)}/${date.getFullYear()} às ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

function slugifyFilename(title) {
  const base = (title || 'video')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 60);

  return `transcricao-${base || 'captura'}.md`;
}

function buildMarkdownDocument({ title, url, capturedAt, bodyText }) {
  const safeTitle = (title || 'Transcrição de Guia').replace(/\r?\n/g, ' ').trim();
  const formattedDate = formatDateTimePtBr(capturedAt ? new Date(capturedAt) : new Date());

  const headerLines = [
    `# ${safeTitle}`,
    '',
    `- **Data da captura:** ${formattedDate}`
  ];

  if (url) {
    headerLines.push(`- **Origem:** ${url}`);
  }

  headerLines.push('', '---', '', bodyText.trim(), '');
  return headerLines.join('\n');
}

async function downloadMarkdownFile(markdownContent, filename) {
  const blob = new Blob([markdownContent], { type: 'text/markdown;charset=utf-8' });
  const blobUrl = URL.createObjectURL(blob);

  try {
    if (chrome.downloads && chrome.downloads.download) {
      await chrome.downloads.download({
        url: blobUrl,
        filename,
        saveAs: false
      });
    } else {
      const a = document.createElement('a');
      a.href = blobUrl;
      a.download = filename;
      document.body.appendChild(a);
      a.click();
      a.remove();
    }
  } finally {
    // Aguarda tempo suficiente para o gerenciador de downloads ler o Blob antes de revogar
    setTimeout(() => URL.revokeObjectURL(blobUrl), 15000);
  }
}

// ---------- Ações dos Botões ----------
async function onStartClick() {
  hideAlert();

  if (!savedApiKey) {
    setConfigPanelOpen(true);
    el.apiKeyInput.focus();
    showAlert('Informe e salve sua GROQ_API_KEY antes de iniciar a gravação.', 'warning');
    return;
  }

  // Se havia um texto revisado de uma exportação anterior, inicia limpo para a nova gravação
  if (revisedText) {
    transcriptChunks = [];
    revisedText = '';
    renderFullTranscript();
    await saveDraft();
  }

  el.btnStart.disabled = true;
  const resp = await sendToBackground({
    type: 'START_RECORDING',
    language: selectedLanguage
  });

  if (!resp || !resp.ok) {
    if (resp?.code === 'MISSING_API_KEY') {
      setConfigPanelOpen(true);
      el.apiKeyInput.focus();
    }
    showAlert(resp?.error || 'Não foi possível iniciar a gravação.', 'error');
    await syncStateFromBackground();
    return;
  }

  recordingState = resp.state;
  captureMeta = {
    tabTitle: recordingState.tabTitle,
    tabUrl: recordingState.tabUrl,
    startedAt: recordingState.startedAt
  };
  await saveDraft();
  renderStatusUI();
}

async function onPauseResumeClick() {
  hideAlert();
  el.btnPauseResume.disabled = true;

  const isPaused = recordingState.status === 'paused';
  const resp = await sendToBackground({
    type: isPaused ? 'RESUME_RECORDING' : 'PAUSE_RECORDING'
  });

  if (!resp || !resp.ok) {
    showAlert(resp?.error || 'Não foi possível alterar o estado da gravação.', 'error');
  } else {
    recordingState = resp.state;
  }
  renderStatusUI();
}

async function onStopAndDownloadClick() {
  hideAlert();

  const wasActive =
    recordingState.status === 'recording' || recordingState.status === 'paused';

  let meta = { ...captureMeta };

  if (wasActive) {
    recordingState.status = 'stopping';
    renderStatusUI();

    const stopResp = await sendToBackground({ type: 'STOP_RECORDING' });
    if (stopResp && stopResp.ok) {
      meta = {
        tabTitle: stopResp.tabTitle || meta.tabTitle,
        tabUrl: stopResp.tabUrl || meta.tabUrl,
        startedAt: stopResp.startedAt || meta.startedAt
      };
    }

    // Breve respiro para garantir entrega de qualquer mensagem TRANSCRIPT_CHUNK enviada no último instante
    await new Promise((r) => setTimeout(r, 250));
    await syncStateFromBackground();
  }

  const rawText = getRawTranscriptText();
  if (!rawText) {
    showAlert(
      'Gravação encerrada, mas nenhum texto foi transcrito. Verifique se a guia reproduziu áudio com voz.',
      'warning',
      6000
    );
    return;
  }

  isPostProcessing = true;
  renderStatusUI();

  let finalBodyText = revisedText || rawText;
  let usedFallback = false;

  if (!revisedText) {
    try {
      if (!savedApiKey) {
        throw new Error('GROQ_API_KEY ausente para revisão.');
      }
      finalBodyText = await reviseTranscriptWithLlama(rawText);
      revisedText = finalBodyText;
      renderFullTranscript();
    } catch (err) {
      usedFallback = true;
      console.warn('[TabTranscriber] Falha na revisão Llama 3.3, usando texto bruto:', err);
    }
  }

  try {
    const markdown = buildMarkdownDocument({
      title: meta.tabTitle || 'Transcrição',
      url: meta.tabUrl || '',
      capturedAt: meta.startedAt || new Date().toISOString(),
      bodyText: finalBodyText
    });

    const filename = slugifyFilename(meta.tabTitle);
    await downloadMarkdownFile(markdown, filename);

    if (usedFallback) {
      showAlert(
        `Não foi possível revisar com o Llama 3.3, mas sua transcrição bruta foi salva em "${filename}".`,
        'warning',
        7000
      );
    } else {
      showAlert(`Arquivo "${filename}" revisado e baixado com sucesso!`, 'success', 5000);
    }
  } catch (downloadErr) {
    showAlert(
      `Texto pronto, mas houve erro ao baixar o arquivo .md: ${downloadErr.message || downloadErr}`,
      'error'
    );
  } finally {
    isPostProcessing = false;
    renderStatusUI();
  }
}

async function onClearClick() {
  transcriptChunks = [];
  revisedText = '';
  if (recordingState.status === 'idle') {
    captureMeta = { tabTitle: '', tabUrl: '', startedAt: null };
  }
  el.transcriptContent.innerHTML = '';
  el.transcriptContent.classList.remove('transcript-revised');
  await saveDraft();
  renderStatusUI();
  hideAlert();
}

async function onCopyClick() {
  const text = getDisplayedText();
  if (!text) return;

  try {
    await navigator.clipboard.writeText(text);
    const original = el.btnCopy.textContent;
    el.btnCopy.textContent = 'Copiado!';
    setTimeout(() => {
      el.btnCopy.textContent = original;
    }, 1600);
  } catch {
    showAlert('Não foi possível copiar para a área de transferência.', 'warning', 3000);
  }
}

// ---------- Sincronização com Background & Offscreen ----------
async function syncStateFromBackground() {
  try {
    const resp = await sendToBackground({ type: 'GET_STATE' });
    if (resp && resp.ok && resp.state) {
      recordingState = resp.state;
      if (recordingState.tabTitle) {
        captureMeta.tabTitle = recordingState.tabTitle;
        captureMeta.tabUrl = recordingState.tabUrl || captureMeta.tabUrl;
        captureMeta.startedAt = recordingState.startedAt || captureMeta.startedAt;
      }
      renderStatusUI();
    }
  } catch (err) {
    console.error('[TabTranscriber] Falha ao sincronizar estado:', err);
  }
}

chrome.runtime.onMessage.addListener((message) => {
  if (!message || message.target !== 'sidepanel') {
    return;
  }

  switch (message.type) {
    case 'STATE_CHANGED': {
      if (message.state) {
        recordingState = message.state;
        if (recordingState.tabTitle) {
          captureMeta.tabTitle = recordingState.tabTitle;
          captureMeta.tabUrl = recordingState.tabUrl || captureMeta.tabUrl;
          captureMeta.startedAt = recordingState.startedAt || captureMeta.startedAt;
        }
        renderStatusUI();
      }
      break;
    }

    case 'TAB_AUTHORIZED': {
      if (recordingState.status === 'idle') {
        if (message.tabTitle) {
          captureMeta.tabTitle = message.tabTitle;
          captureMeta.tabUrl = message.tabUrl || '';
        }
        renderStatusUI();
        showAlert(
          `Guia "${message.tabTitle || 'ativa'}" autorizada! Clique em Iniciar Gravação.`,
          'success',
          4000
        );
      }
      break;
    }

    case 'TRANSCRIPT_CHUNK': {
      appendTranscriptChunk(message.text);
      break;
    }

    case 'AUDIO_LEVEL': {
      if (recordingState.status === 'recording') {
        updateAudioMeter(message.level || 0);
      }
      break;
    }

    case 'QUEUE_STATUS': {
      const pending = Number(message.pending) || 0;
      el.pendingBadge.classList.toggle('hidden', pending === 0);
      if (pending > 1) {
        el.pendingBadge.textContent = `Processando (${pending})...`;
      } else if (pending === 1) {
        el.pendingBadge.textContent = 'Transcrevendo...';
      }
      break;
    }

    case 'SILENCE_STATE': {
      if (message.isSilent && recordingState.status === 'recording') {
        showAlert(message.message, 'warning');
      } else if (!message.isSilent && el.alertBanner.classList.contains('warning')) {
        hideAlert();
      }
      break;
    }

    case 'TRANSCRIPT_WARNING': {
      showAlert(message.message, 'warning', 6000);
      break;
    }

    case 'TAB_CLOSED': {
      const hasText = getRawTranscriptText().length > 0;
      showAlert(
        hasText
          ? `A guia "${message.tabTitle || 'capturada'}" foi fechada. A gravação foi encerrada — clique em "Organizar e Baixar .md" para salvar o texto já transcrito.`
          : `A guia "${message.tabTitle || 'capturada'}" foi fechada e a gravação foi encerrada.`,
        'warning'
      );
      break;
    }

    case 'CAPTURE_ENDED': {
      showAlert(
        message.reason || 'A captura de áudio foi encerrada inesperadamente.',
        'warning'
      );
      break;
    }

    case 'FATAL_ERROR': {
      setConfigPanelOpen(true);
      showAlert(message.error || 'Erro fatal durante a transcrição.', 'error');
      break;
    }
  }
});

// ---------- Listeners de UI ----------
el.btnToggleConfig.addEventListener('click', () => {
  const isOpen = !el.configPanel.classList.contains('hidden');
  setConfigPanelOpen(!isOpen);
});

el.btnToggleKeyVisibility.addEventListener('click', () => {
  const isPassword = el.apiKeyInput.type === 'password';
  el.apiKeyInput.type = isPassword ? 'text' : 'password';
  el.btnToggleKeyVisibility.textContent = isPassword ? 'Ocultar' : 'Mostrar';
});

el.btnSaveKey.addEventListener('click', saveApiKey);
el.apiKeyInput.addEventListener('keydown', (e) => {
  if (e.key === 'Enter') {
    saveApiKey();
  }
});

el.languageSelect.addEventListener('change', async () => {
  selectedLanguage = el.languageSelect.value;
  await chrome.storage.local.set({ [STORAGE_KEYS.LANGUAGE]: selectedLanguage });
  updateConfigPill();
});

el.btnStart.addEventListener('click', onStartClick);
el.btnPauseResume.addEventListener('click', onPauseResumeClick);
el.btnStopDownload.addEventListener('click', onStopAndDownloadClick);
el.btnClear.addEventListener('click', onClearClick);
el.btnCopy.addEventListener('click', onCopyClick);
el.btnDismissAlert.addEventListener('click', hideAlert);

// Auto-scroll inteligente: pausa se o usuário rolar para cima e reativa ao voltar ao final
el.transcriptContainer.addEventListener('scroll', () => {
  const { scrollTop, scrollHeight, clientHeight } = el.transcriptContainer;
  const distanceFromBottom = scrollHeight - (scrollTop + clientHeight);
  autoScrollEnabled = distanceFromBottom < 36;
  el.btnScrollBottom.classList.toggle('hidden', autoScrollEnabled);
});

el.btnScrollBottom.addEventListener('click', () => {
  autoScrollEnabled = true;
  el.btnScrollBottom.classList.add('hidden');
  el.transcriptContainer.scrollTop = el.transcriptContainer.scrollHeight;
});

// Inicialização
(async function init() {
  await loadSettingsAndDraft();
  await syncStateFromBackground();
  renderStatusUI();
})();
