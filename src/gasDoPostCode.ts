export const GAS_URL_STORAGE_KEY = 'crm_gas_webapp_url';
const DEFAULT_GAS_WEB_APP_URL =
  'https://script.google.com/macros/s/AKfycbxIJBGPUzA753qjVaqd5vryCD_VcSnFS00J1osyo-OnMXtfMRF_odW_W_VlXV2Sw0_7/exec';

export function isValidGasWebAppUrl(raw: string): boolean {
  try {
    const u = new URL(raw.trim());
    return (
      u.protocol === 'https:' &&
      (u.hostname === 'script.google.com' ||
        u.hostname.endsWith('.script.google.com') ||
        u.hostname.endsWith('.googleusercontent.com'))
    );
  } catch {
    return false;
  }
}

export function getSavedGasUrl(): string {
  try {
    const saved = localStorage.getItem(GAS_URL_STORAGE_KEY);
    if (saved && isValidGasWebAppUrl(saved)) {
      return saved.trim();
    }
  } catch {
    return DEFAULT_GAS_WEB_APP_URL;
  }
  return DEFAULT_GAS_WEB_APP_URL;
}

export function setSavedGasUrl(url: string): string {
  const clean = url.trim();
  if (!isValidGasWebAppUrl(clean)) {
    throw new Error('Укажите корректную HTTPS-ссылку сервера (https://.../exec)');
  }
  try {
    localStorage.setItem(GAS_URL_STORAGE_KEY, clean);
  } catch (error) {
    throw new Error(
      error instanceof Error
        ? `Не удалось сохранить ссылку в этом браузере: ${error.message}`
        : 'Не удалось сохранить ссылку в этом браузере',
    );
  }
  return clean;
}
