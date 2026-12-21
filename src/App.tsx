import { useEffect, useState, useCallback } from 'react';
import { createPortal } from 'react-dom';
import {
  RefreshCw,
  X,
  AlertTriangle,
  CheckCircle2,
  Download,
  WifiOff,
  Monitor,
} from 'lucide-react';
import {
  getSavedGasUrl,
  isValidGasWebAppUrl,
  setSavedGasUrl,
} from './gasDoPostCode';
import { useOnlineStatus, usePWAInstall } from './hooks/usePWAInstall';

interface GasStatusResponse {
  connected: boolean;
  missingDoPost: boolean;
  authRequired?: boolean;
  code?: string;
  url: string;
  message: string;
}

interface GasIssuePayload {
  code: string;
  message: string;
  autoOpen?: boolean;
}

interface GasSyncState {
  pendingWrites: number;
  lastError: string | null;
}

declare global {
  interface Window {
    __onGasConnectionIssue?: (issue: GasIssuePayload) => void;
    __onGasSyncStateChange?: (state: GasSyncState) => void;
    __openGasSetupModal?: () => void;
    __pendingGasIssue?: GasIssuePayload;
    __getGasUrl?: () => string;
    __setGasUrl?: (url: string) => string;
    __isDirectGasMode?: () => boolean;
    __gasClearClientCache?: () => void;
    showToast?: (message: string, type?: string) => void;
  }
}

async function pingServerDirect(gasUrl: string): Promise<GasStatusResponse> {
  try {
    const resp = await fetch(gasUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'text/plain;charset=utf-8' },
      body: JSON.stringify({ fn: '__ping', args: [] }),
      redirect: 'follow',
    });
    const text = await resp.text();
    if (text.includes('Script function not found: doPost')) {
      return {
        connected: false,
        missingDoPost: true,
        url: gasUrl,
        code: 'MISSING_DOPOST',
        message: 'На сервере не найдена функция doPost(e).',
      };
    }
    if (
      text.includes('accounts.google.com') ||
      text.includes('ServiceLogin') ||
      text.includes('Sign in - Google Accounts')
    ) {
      return {
        connected: false,
        missingDoPost: false,
        authRequired: true,
        url: gasUrl,
        code: 'AUTH_REQUIRED',
        message: 'Сервер требует авторизацию. В настройках доступа выберите «Все» (Anyone).',
      };
    }
    const parsed = JSON.parse(text);
    if (parsed && parsed.ok) {
      return {
        connected: true,
        missingDoPost: false,
        authRequired: false,
        url: gasUrl,
        message: 'Подключение к серверу активно',
      };
    }
    return {
      connected: false,
      missingDoPost: false,
      url: gasUrl,
      code: parsed?.code || 'SERVER_ERROR',
      message: parsed?.error || 'Некорректный ответ сервера',
    };
  } catch (err) {
    return {
      connected: false,
      missingDoPost: false,
      url: gasUrl,
      code: 'NETWORK_ERROR',
      message: err instanceof Error ? err.message : 'Ошибка соединения с сервером',
    };
  }
}

export function OfflineIndicator() {
  const isOnline = useOnlineStatus();
  if (isOnline) return null;

  return (
    <div className="fixed bottom-4 left-4 z-[9990] flex items-center gap-2 rounded-full bg-amber-500 px-3.5 py-1.5 text-xs font-medium text-white shadow-lg">
      <WifiOff size={14} />
      <span>Нет сети — показаны кэшированные данные</span>
    </div>
  );
}

interface PWAInstallButtonProps {
  compact?: boolean;
}

export function PWAInstallButton({ compact = false }: PWAInstallButtonProps) {
  const { isInstallable, isInstalled, isIOS, install } = usePWAInstall();
  const [showGuide, setShowGuide] = useState(false);

  if (isInstalled) return null;

  const handleClick = async () => {
    if (isInstallable) {
      await install();
      return;
    }
    setShowGuide(true);
  };

  return (
    <>
      <button
        type="button"
        onClick={handleClick}
        className={
          compact
            ? 'btn btn-link btn-sm text-primary text-decoration-none p-0 d-inline-flex align-items-center gap-1'
            : 'btn btn-outline-primary btn-sm rounded-pill px-3 py-2 d-flex align-items-center gap-2'
        }
        title="Установить CRM как отдельное приложение на компьютер или телефон"
      >
        <Download size={15} />
        <span className={compact ? '' : 'd-none d-lg-inline'}>
          {isInstallable ? 'Установить на ПК' : 'Установить приложение'}
        </span>
      </button>

      {showGuide && (
        <div
          className="fixed inset-0 z-[10050] flex items-center justify-center bg-slate-900/60 backdrop-blur-sm p-4"
          role="dialog"
          aria-modal="true"
        >
          <div className="bg-white rounded-3xl shadow-2xl border border-slate-200 w-full max-w-md p-6 space-y-4">
            <div className="flex items-start justify-between gap-3">
              <div className="flex items-center gap-3">
                <div className="w-10 h-10 rounded-2xl bg-blue-50 text-blue-600 flex items-center justify-center shrink-0">
                  <Monitor size={20} />
                </div>
                <div>
                  <h4 className="text-base font-bold text-slate-900 m-0">
                    Установка веб-приложения
                  </h4>
                  <p className="text-xs text-slate-500 m-0 mt-0.5">
                    Работает как отдельная программа с ярлыком на рабочем столе
                  </p>
                </div>
              </div>
              <button
                type="button"
                onClick={() => setShowGuide(false)}
                className="p-1.5 rounded-full text-slate-400 hover:text-slate-700 hover:bg-slate-100 border-0 bg-transparent cursor-pointer"
                aria-label="Закрыть"
              >
                <X size={18} />
              </button>
            </div>

            {isIOS ? (
              <div className="rounded-2xl bg-slate-50 border border-slate-200 p-4 text-xs text-slate-700 space-y-2 leading-relaxed">
                <p className="font-semibold text-slate-900 m-0">Для iPhone / iPad (Safari):</p>
                <ol className="m-0 pl-4 space-y-1">
                  <li>
                    Нажмите кнопку <strong>Поделиться</strong> в нижней панели Safari.
                  </li>
                  <li>
                    Выберите <strong>На экран «Домой»</strong> и подтвердите добавление.
                  </li>
                </ol>
              </div>
            ) : (
              <div className="rounded-2xl bg-slate-50 border border-slate-200 p-4 text-xs text-slate-700 space-y-2 leading-relaxed">
                <p className="font-semibold text-slate-900 m-0">
                  Для ПК (Chrome / Microsoft Edge / Яндекс):
                </p>
                <ol className="m-0 pl-4 space-y-1.5">
                  <li>
                    Откройте страницу приложения напрямую в новой вкладке браузера.
                  </li>
                  <li>
                    Нажмите значок установки{' '}
                    <span className="px-1.5 py-0.5 bg-white border border-slate-300 rounded font-mono">
                      ⊕ / Установить
                    </span>{' '}
                    в правой части адресной строки — или откройте меню{' '}
                    <strong>⋮ → Транслировать, сохранить и поделиться → Установить страницу как приложение</strong>.
                  </li>
                  <li>
                    После этого CRM откроется в отдельном окне ПК без вкладок и появится на рабочем столе.
                  </li>
                </ol>
              </div>
            )}

            <button
              type="button"
              onClick={() => setShowGuide(false)}
              className="w-full py-2.5 rounded-full text-xs font-semibold bg-blue-600 hover:bg-blue-700 text-white border-0 cursor-pointer transition-colors"
            >
              Понятно
            </button>
          </div>
        </div>
      )}
    </>
  );
}

export default function App() {
  const [isOpen, setIsOpen] = useState(() => !getSavedGasUrl());
  const [status, setStatus] = useState<GasStatusResponse | null>(null);
  const [urlInput, setUrlInput] = useState<string>(() => getSavedGasUrl());
  const [urlError, setUrlError] = useState<string | null>(null);
  const [checking, setChecking] = useState(false);
  const [pendingWrites, setPendingWrites] = useState(0);
  const [headerSlot, setHeaderSlot] = useState<HTMLElement | null>(null);
  const [loginSlot, setLoginSlot] = useState<HTMLElement | null>(null);
  const [gasSetupHeaderSlot, setGasSetupHeaderSlot] = useState<HTMLElement | null>(null);
  const [gasSetupLoginSlot, setGasSetupLoginSlot] = useState<HTMLElement | null>(null);

  useEffect(() => {
    setHeaderSlot(document.getElementById('pwa-install-header-slot'));
    setLoginSlot(document.getElementById('pwa-install-login-slot'));
    setGasSetupHeaderSlot(document.getElementById('gas-setup-header-slot'));
    setGasSetupLoginSlot(document.getElementById('gas-setup-login-slot'));
  }, []);

  const checkStatus = useCallback(async (openOnIssue = false, overrideUrl?: string) => {
    const targetUrl = (overrideUrl ?? getSavedGasUrl()).trim();
    if (!targetUrl) {
      setStatus(null);
      return;
    }

    setChecking(true);
    setUrlError(null);
    try {
      let data: GasStatusResponse | null = null;
      const isDirectHost =
        typeof window.__isDirectGasMode === 'function' && window.__isDirectGasMode();

      if (!isDirectHost) {
        try {
          const resp = await fetch(`./api/gas/status?gasUrl=${encodeURIComponent(targetUrl)}`);
          const ct = (resp.headers.get('content-type') || '').toLowerCase();
          if (resp.ok && ct.includes('application/json')) {
            data = await resp.json();
          }
        } catch {
          // Fall back to direct ping
        }
      }

      if (!data) {
        data = await pingServerDirect(targetUrl);
      }

      setStatus(data);
      if (data.connected) {
        if (typeof window.showToast === 'function') {
          window.showToast('Подключение к серверу активно!', 'success');
        }
      } else if (openOnIssue && (data.missingDoPost || data.authRequired)) {
        setIsOpen(true);
      }
    } catch {
      const directData = await pingServerDirect(targetUrl);
      setStatus(directData);
    } finally {
      setChecking(false);
    }
  }, []);

  const openSetupModal = useCallback(() => {
    const active = getSavedGasUrl();
    setUrlInput(active);
    setUrlError(null);
    if (!active) setStatus(null);
    setIsOpen(true);
    if (active) checkStatus(false, active);
  }, [checkStatus]);

  useEffect(() => {
    window.__openGasSetupModal = openSetupModal;
    window.addEventListener('crm:open-gas-setup', openSetupModal);

    window.__onGasSyncStateChange = (syncState: GasSyncState) => {
      setPendingWrites(syncState.pendingWrites || 0);
    };

    window.__onGasConnectionIssue = (issue: GasIssuePayload) => {
      setStatus((prev) => ({
        connected: false,
        missingDoPost: issue.code === 'MISSING_DOPOST',
        authRequired: issue.code === 'AUTH_REQUIRED',
        code: issue.code,
        url: prev?.url || getSavedGasUrl(),
        message: issue.message,
      }));
      if (issue.autoOpen) {
        setUrlInput(getSavedGasUrl());
        setIsOpen(true);
      }
    };

    if (window.__pendingGasIssue) {
      const pending = window.__pendingGasIssue;
      delete window.__pendingGasIssue;
      window.__onGasConnectionIssue({ ...pending, autoOpen: true });
    }

    return () => {
      window.removeEventListener('crm:open-gas-setup', openSetupModal);
      delete window.__openGasSetupModal;
      delete window.__onGasConnectionIssue;
      delete window.__onGasSyncStateChange;
    };
  }, [checkStatus, openSetupModal]);

  const handleSaveAndVerifyUrl = async () => {
    const clean = urlInput.trim();
    if (!isValidGasWebAppUrl(clean)) {
      setUrlError('Введите корректную HTTPS-ссылку сервера вида https://.../exec');
      return;
    }

    setUrlError(null);
    let saved: string;
    try {
      saved = setSavedGasUrl(clean);
      if (typeof window.__setGasUrl === 'function') {
        window.__setGasUrl(saved);
      }
    } catch (error) {
      setUrlError(error instanceof Error ? error.message : 'Не удалось сохранить ссылку');
      return;
    }
    if (typeof window.__gasClearClientCache === 'function') {
      window.__gasClearClientCache();
    }
    setUrlInput(saved);

    if (typeof window.showToast === 'function') {
      window.showToast('Ссылка сохранена. Проверяем подключение к серверу...', 'info');
    }

    await checkStatus(false, saved);
  };

  return (
    <>
      {headerSlot && createPortal(<PWAInstallButton />, headerSlot)}
      {loginSlot && createPortal(<PWAInstallButton compact />, loginSlot)}
      {gasSetupHeaderSlot &&
        createPortal(
          <button
            type="button"
            className="btn btn-light btn-sm rounded-pill px-3 py-2 border d-flex align-items-center gap-2"
            onClick={openSetupModal}
            title="Настройка подключения к серверу"
          >
            <i className="bi bi-hdd-network text-primary" />
            <span className="d-none d-md-inline">Сервер</span>
          </button>,
          gasSetupHeaderSlot,
        )}
      {gasSetupLoginSlot &&
        createPortal(
          <button
            type="button"
            className="btn btn-link btn-sm text-muted text-decoration-none p-0"
            onClick={openSetupModal}
          >
            <i className="bi bi-hdd-network me-1" />
            Настройка подключения к серверу
          </button>,
          gasSetupLoginSlot,
        )}
      <OfflineIndicator />

      {pendingWrites > 0 && (
        <div
          className="fixed bottom-4 right-4 z-[9990] flex items-center gap-2 rounded-full bg-slate-900/90 text-white px-4 py-2 text-xs font-medium shadow-lg backdrop-blur-sm pointer-events-none"
          role="status"
          aria-live="polite"
        >
          <RefreshCw size={13} className="animate-spin text-blue-400" />
          <span>
            Сохранение на сервер{pendingWrites > 1 ? ` (${pendingWrites})` : '...'}
          </span>
        </div>
      )}

      {isOpen && (
        <div
          className="fixed inset-0 z-[10000] flex items-center justify-center bg-slate-900/60 backdrop-blur-sm p-4"
          role="dialog"
          aria-modal="true"
          aria-labelledby="gas-setup-title"
        >
          <div className="bg-white rounded-3xl shadow-2xl border border-slate-200 w-full max-w-2xl max-h-[92vh] flex flex-col overflow-hidden">
            <div className="px-6 py-4 border-b border-slate-100 flex items-center justify-between gap-4 bg-slate-50/70">
              <div className="flex items-center gap-3">
                <div
                  className={`w-10 h-10 rounded-2xl flex items-center justify-center shrink-0 ${
                    status?.connected
                      ? 'bg-emerald-100 text-emerald-700'
                      : 'bg-amber-100 text-amber-700'
                  }`}
                >
                  {status?.connected ? <CheckCircle2 size={22} /> : <AlertTriangle size={22} />}
                </div>
                <div>
                  <h3 id="gas-setup-title" className="text-base font-bold text-slate-900 m-0">
                    Настройка подключения к серверу
                  </h3>
                  <p className="text-xs text-slate-500 m-0 mt-0.5">
                    Укажите адрес развернутого сервера и проверьте соединение
                  </p>
                </div>
              </div>
              <button
                type="button"
                onClick={() => setIsOpen(false)}
                className="p-2 rounded-full text-slate-400 hover:text-slate-700 hover:bg-slate-200/70 transition-colors border-0 bg-transparent cursor-pointer"
                aria-label="Закрыть"
              >
                <X size={20} />
              </button>
            </div>

            <div className="p-6 overflow-y-auto space-y-4 text-sm text-slate-700">
              <div className="rounded-2xl border border-slate-200 bg-slate-50/70 p-4 space-y-3">
                <div className="flex items-center justify-between gap-2 flex-wrap">
                  <label
                    htmlFor="gasUrlConfigInput"
                    className="text-xs font-bold uppercase tracking-wide text-slate-700 m-0"
                  >
                    Ссылка на сервер (/exec)
                  </label>
                  <span className="text-[11px] text-slate-500">
                    Сохраняется в этом браузере
                  </span>
                </div>

                <div className="flex flex-col sm:flex-row gap-2">
                  <input
                    id="gasUrlConfigInput"
                    type="url"
                    value={urlInput}
                    onChange={(e) => {
                      setUrlInput(e.target.value);
                      if (urlError) setUrlError(null);
                    }}
                    placeholder="https://.../exec"
                    className="flex-1 px-3.5 py-2 rounded-xl border border-slate-300 bg-white text-xs font-mono text-slate-800 focus:outline-none focus:ring-2 focus:ring-blue-500"
                  />
                  <button
                    type="button"
                    onClick={handleSaveAndVerifyUrl}
                    disabled={checking}
                    className="inline-flex items-center justify-center gap-1.5 px-4 py-2 rounded-xl text-xs font-semibold bg-blue-600 hover:bg-blue-700 text-white border-0 cursor-pointer transition-colors disabled:opacity-60 shrink-0"
                  >
                    <RefreshCw size={14} className={checking ? 'animate-spin' : ''} />
                    {checking ? 'Проверка...' : 'Сохранить ссылку'}
                  </button>
                </div>

                {urlError && <div className="text-xs text-rose-600 font-medium">{urlError}</div>}
              </div>

              {status?.connected ? (
                <div className="rounded-2xl bg-emerald-50 border border-emerald-200 p-4 text-emerald-800 flex items-center gap-3">
                  <CheckCircle2 size={20} className="shrink-0" />
                  <span>Ссылка сохранена, сервер доступен.</span>
                </div>
              ) : status ? (
                <div className="rounded-2xl bg-amber-50 border border-amber-200 p-4 text-amber-900">
                  {status.message}
                </div>
              ) : null}
            </div>

            <div className="px-6 py-4 border-t border-slate-100 bg-slate-50/70 flex justify-end">
              <button
                type="button"
                onClick={() => setIsOpen(false)}
                className="px-4 py-2 rounded-full text-xs font-medium bg-white border border-slate-300 text-slate-700 hover:bg-slate-100 cursor-pointer transition-colors"
              >
                Закрыть
              </button>
            </div>
          </div>
        </div>
      )}
    </>
  );
}
