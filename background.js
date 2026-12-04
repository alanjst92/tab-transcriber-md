// TabTranscriber MD - Background Service Worker (Manifest V3)
// Gerencia o ciclo de vida do Side Panel, captura de guia (tabCapture) e Offscreen Document.

const OFFSCREEN_DOCUMENT_PATH = 'offscreen.html';
const SESSION_STATE_KEY = 'recordingState';

const DEFAULT_STATE = {
  status: 'idle', // 'idle' | 'starting' | 'recording' | 'paused' | 'stopping'
  tabId: null,
  tabTitle: '',
  tabUrl: '',
  startedAt: null,
  pausedAt: null,
  accumulatedPausedMs: 0,
  language: 'auto'
};

let state = { ...DEFAULT_STATE };
let creatingOffscreenPromise = null;
let stoppingPromise = null;

// Usa chrome.action.onClicked (em vez de openPanelOnActionClick: true) porque o Chrome
// só concede a permissão activeTab necessária para chrome.tabCapture quando a extensão
// é explicitamente invocada pelo clique no ícone da barra de ferramentas.
async function configureSidePanel() {
  try {
    await chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: false });
  } catch (err) {
    console.error('[TabTranscriber] Falha ao configurar sidePanel:', err);
  }
}

chrome.runtime.onInstalled.addListener(() => {
  configureSidePanel();
});

chrome.runtime.onStartup.addListener(() => {
  configureSidePanel();
});

configureSidePanel();

chrome.action.onClicked.addListener((tab) => {
  // Chama sidePanel.open imediatamente de forma síncrona para preservar o gesto do usuário
  if (tab && tab.windowId !== undefined) {
    chrome.sidePanel.open({ windowId: tab.windowId }).catch((err) => {
      console.error('[TabTranscriber] Falha ao abrir sidePanel:', err);
    });
  }

  // Avisa o Side Panel (se já estiver aberto) que esta guia acabou de ser autorizada via activeTab
  if (tab && tab.id) {
    broadcastToSidePanel({
      type: 'TAB_AUTHORIZED',
      tabId: tab.id,
      tabTitle: tab.title || 'Guia ativa',
      tabUrl: tab.url || ''
    });
  }
});

// Persiste estado leve em chrome.storage.session para sobreviver a suspensões do Service Worker
async function persistState() {
  try {
    await chrome.storage.session.set({ [SESSION_STATE_KEY]: state });
  } catch {
    // Ignora caso storage.session não esteja disponível em algum contexto
  }
}

async function restoreState() {
  try {
    const result = await chrome.storage.session.get(SESSION_STATE_KEY);
    if (result && result[SESSION_STATE_KEY]) {
      state = { ...DEFAULT_STATE, ...result[SESSION_STATE_KEY] };
    }
  } catch {
    // Mantém estado atual em memória
  }

  // Se o estado acha que está gravando/pausado, confirma se o offscreen realmente existe
  if (state.status !== 'idle') {
    const exists = await hasOffscreenDocument();
    if (!exists) {
      state = { ...DEFAULT_STATE };
      await persistState();
    }
  }
}

function broadcastToSidePanel(message) {
  chrome.runtime.sendMessage({ target: 'sidepanel', ...message }).catch(() => {
    // Side Panel pode estar fechado no momento; isso é normal.
  });
}

async function broadcastState() {
  await persistState();
  broadcastToSidePanel({
    type: 'STATE_CHANGED',
    state: { ...state }
  });
}

async function hasOffscreenDocument() {
  const offscreenUrl = chrome.runtime.getURL(OFFSCREEN_DOCUMENT_PATH);
  if (chrome.runtime.getContexts) {
    const contexts = await chrome.runtime.getContexts({
      contextTypes: ['OFFSCREEN_DOCUMENT'],
      documentUrls: [offscreenUrl]
    });
    return contexts.length > 0;
  }
  return false;
}

async function ensureOffscreenDocument() {
  if (await hasOffscreenDocument()) {
    return;
  }

  if (creatingOffscreenPromise) {
    await creatingOffscreenPromise;
    return;
  }

  creatingOffscreenPromise = chrome.offscreen.createDocument({
    url: OFFSCREEN_DOCUMENT_PATH,
    reasons: ['USER_MEDIA', 'AUDIO_PLAYBACK'],
    justification:
      'Capturar o áudio da guia ativa via tabCapture, manter a reprodução audível para o usuário e enviar blocos .wav para transcrição.'
  });

  try {
    await creatingOffscreenPromise;
  } finally {
    creatingOffscreenPromise = null;
  }
}

async function closeOffscreenDocument() {
  try {
    if (await hasOffscreenDocument()) {
      await chrome.offscreen.closeDocument();
    }
  } catch (err) {
    console.warn('[TabTranscriber] Aviso ao fechar offscreen document:', err);
  }
}

function isRestrictedUrl(url = '') {
  const restrictedPrefixes = [
    'chrome://',
    'chrome-extension://',
    'edge://',
    'about:',
    'view-source:',
    'devtools://',
    'https://chrome.google.com/webstore',
    'https://chromewebstore.google.com'
  ];
  return restrictedPrefixes.some((prefix) => url.startsWith(prefix));
}

function sendToOffscreen(message) {
  return new Promise((resolve, reject) => {
    chrome.runtime.sendMessage({ target: 'offscreen', ...message }, (response) => {
      if (chrome.runtime.lastError) {
        reject(new Error(chrome.runtime.lastError.message));
        return;
      }
      resolve(response);
    });
  });
}

async function handleStartRecording({ language = 'auto' }) {
  await restoreState();

  if (state.status === 'recording' || state.status === 'paused' || state.status === 'starting') {
    return { ok: false, error: 'Já existe uma gravação em andamento.' };
  }

  const stored = await chrome.storage.local.get(['groqApiKey']);
  const apiKey = (stored.groqApiKey || '').trim();
  if (!apiKey) {
    return {
      ok: false,
      code: 'MISSING_API_KEY',
      error: 'Informe e salve sua GROQ_API_KEY nas configurações antes de iniciar.'
    };
  }

  // Busca a guia ativa na janela focada
  const tabs = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
  const activeTab = tabs[0];
  if (!activeTab || !activeTab.id) {
    return {
      ok: false,
      error: 'Nenhuma guia ativa encontrada para capturar áudio.'
    };
  }

  if (isRestrictedUrl(activeTab.url)) {
    return {
      ok: false,
      error:
        'Não é possível capturar áudio de páginas internas do Chrome ou da Chrome Web Store. Abra uma guia com vídeo (ex.: YouTube, aula online, Meet) e tente novamente.'
    };
  }

  state = {
    ...DEFAULT_STATE,
    status: 'starting',
    tabId: activeTab.id,
    tabTitle: activeTab.title || 'Guia sem título',
    tabUrl: activeTab.url || '',
    language
  };
  await broadcastState();

  try {
    // Garante que não há documento offscreen antigo segurando um stream anterior
    await closeOffscreenDocument();

    let streamId;
    try {
      streamId = await chrome.tabCapture.getMediaStreamId({
        targetTabId: activeTab.id
      });
    } catch (captureErr) {
      const msg = captureErr?.message || String(captureErr);
      if (activeTab.url && activeTab.url.startsWith('file://')) {
        throw new Error(
          'Para capturar arquivos locais (file://), abra chrome://extensions → Detalhes do TabTranscriber MD → ative "Permitir acesso a URLs de arquivo" e clique novamente no ícone da extensão nesta guia.'
        );
      }
      if (msg.includes('activeTab') || msg.includes('not been invoked')) {
        throw new Error(
          'Permissão necessária nesta guia: clique 1 vez no ícone do TabTranscriber MD na barra superior do Chrome (com esta guia aberta) para autorizá-la e clique em Iniciar Gravação novamente.'
        );
      }
      if (msg.includes('active stream')) {
        throw new Error(
          'Esta guia já está sendo capturada por outro processo. Recarregue a extensão ou feche outras capturas ativas.'
        );
      }
      throw new Error(`Falha ao obter acesso ao áudio da guia: ${msg}`);
    }

    await ensureOffscreenDocument();

    const startResp = await sendToOffscreen({
      type: 'OFFSCREEN_START',
      streamId,
      apiKey,
      language,
      chunkDurationSec: 6
    });

    if (!startResp || !startResp.ok) {
      throw new Error(startResp?.error || 'Falha ao iniciar captura no documento offscreen.');
    }

    state = {
      ...state,
      status: 'recording',
      startedAt: new Date().toISOString(),
      pausedAt: null,
      accumulatedPausedMs: 0
    };
    await broadcastState();

    return { ok: true, state: { ...state } };
  } catch (err) {
    await closeOffscreenDocument();
    state = { ...DEFAULT_STATE };
    await broadcastState();
    return { ok: false, error: err.message || 'Erro desconhecido ao iniciar a gravação.' };
  }
}

async function handlePauseRecording() {
  await restoreState();
  if (state.status !== 'recording') {
    return { ok: false, error: 'Não há gravação ativa para pausar.' };
  }

  try {
    const resp = await sendToOffscreen({ type: 'OFFSCREEN_PAUSE' });
    if (!resp?.ok) {
      throw new Error(resp?.error || 'Falha ao pausar captura.');
    }

    state.status = 'paused';
    state.pausedAt = Date.now();
    await broadcastState();
    return { ok: true, state: { ...state } };
  } catch (err) {
    return { ok: false, error: err.message || 'Erro ao pausar gravação.' };
  }
}

async function handleResumeRecording() {
  await restoreState();
  if (state.status !== 'paused') {
    return { ok: false, error: 'A gravação não está pausada.' };
  }

  try {
    const resp = await sendToOffscreen({ type: 'OFFSCREEN_RESUME' });
    if (!resp?.ok) {
      throw new Error(resp?.error || 'Falha ao retomar captura.');
    }

    if (state.pausedAt) {
      state.accumulatedPausedMs += Date.now() - state.pausedAt;
      state.pausedAt = null;
    }
    state.status = 'recording';
    await broadcastState();
    return { ok: true, state: { ...state } };
  } catch (err) {
    return { ok: false, error: err.message || 'Erro ao retomar gravação.' };
  }
}

async function handleStopRecording({ reason = 'user' } = {}) {
  if (stoppingPromise) {
    return await stoppingPromise;
  }

  stoppingPromise = (async () => {
    await restoreState();

    const snapshot = {
      tabTitle: state.tabTitle || 'Transcrição',
      tabUrl: state.tabUrl || '',
      startedAt: state.startedAt || new Date().toISOString()
    };

    if (state.status === 'idle') {
      await closeOffscreenDocument();
      return { ok: true, ...snapshot };
    }

    state.status = 'stopping';
    await broadcastState();

    try {
      if (await hasOffscreenDocument()) {
        await sendToOffscreen({ type: 'OFFSCREEN_STOP', reason });
      }
    } catch (err) {
      console.warn('[TabTranscriber] Aviso durante parada do offscreen:', err);
    } finally {
      await closeOffscreenDocument();
      state = { ...DEFAULT_STATE };
      await broadcastState();
    }

    return { ok: true, ...snapshot };
  })();

  try {
    return await stoppingPromise;
  } finally {
    stoppingPromise = null;
  }
}

// Detecta fechamento inesperado da guia sendo capturada
chrome.tabs.onRemoved.addListener(async (removedTabId) => {
  await restoreState();
  if (
    state.tabId !== null &&
    removedTabId === state.tabId &&
    (state.status === 'recording' || state.status === 'paused')
  ) {
    const closedTabTitle = state.tabTitle;
    await handleStopRecording({ reason: 'tab_closed' });
    broadcastToSidePanel({
      type: 'TAB_CLOSED',
      tabTitle: closedTabTitle
    });
  }
});

// Atualiza o título da guia caso mude dinamicamente (ex.: navegação em SPA como YouTube)
chrome.tabs.onUpdated.addListener(async (tabId, changeInfo) => {
  if (!changeInfo.title) return;
  await restoreState();
  if (state.tabId === tabId && (state.status === 'recording' || state.status === 'paused')) {
    state.tabTitle = changeInfo.title;
    await broadcastState();
  }
});

// Roteador principal de mensagens direcionadas ao Background Service Worker
chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  if (!message || message.target !== 'background') {
    return false;
  }

  (async () => {
    try {
      switch (message.type) {
        case 'GET_STATE': {
          await restoreState();
          sendResponse({ ok: true, state: { ...state } });
          break;
        }
        case 'START_RECORDING': {
          const result = await handleStartRecording({ language: message.language });
          sendResponse(result);
          break;
        }
        case 'PAUSE_RECORDING': {
          const result = await handlePauseRecording();
          sendResponse(result);
          break;
        }
        case 'RESUME_RECORDING': {
          const result = await handleResumeRecording();
          sendResponse(result);
          break;
        }
        case 'STOP_RECORDING': {
          const result = await handleStopRecording({ reason: 'user' });
          sendResponse(result);
          break;
        }
        case 'OFFSCREEN_STREAM_ENDED': {
          await restoreState();
          if (state.status === 'recording' || state.status === 'paused') {
            const title = state.tabTitle;
            await handleStopRecording({ reason: 'stream_ended' });
            broadcastToSidePanel({
              type: 'CAPTURE_ENDED',
              tabTitle: title,
              reason: message.reason || 'A captura de áudio da guia foi encerrada.'
            });
          }
          sendResponse({ ok: true });
          break;
        }
        case 'OFFSCREEN_FATAL_ERROR': {
          await handleStopRecording({ reason: 'fatal_error' });
          broadcastToSidePanel({
            type: 'FATAL_ERROR',
            error: message.error || 'Erro fatal na transcrição.'
          });
          sendResponse({ ok: true });
          break;
        }
        default:
          sendResponse({ ok: false, error: `Ação desconhecida: ${message.type}` });
      }
    } catch (err) {
      sendResponse({ ok: false, error: err?.message || 'Erro interno no background.' });
    }
  })();

  return true; // Mantém o canal aberto para resposta assíncrona
});
