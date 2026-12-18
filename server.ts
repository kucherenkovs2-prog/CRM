import 'dotenv/config';
import express from 'express';
import type { NextFunction, Request, Response } from 'express';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import zlib from 'zlib';
import { promisify } from 'util';

const gzipAsync = promisify(zlib.gzip);
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

function resolveGasUrl(overrideUrl?: unknown): string {
  const configured = (process.env.GAS_WEBAPP_URL || '').trim();
  const candidate = typeof overrideUrl === 'string' && overrideUrl.trim()
    ? overrideUrl.trim()
    : configured;
  if (!candidate) return '';

  try {
    const parsed = new URL(candidate);
    if (
      parsed.protocol === 'https:' &&
      (parsed.hostname === 'script.google.com' ||
        parsed.hostname.endsWith('.script.google.com') ||
        parsed.hostname.endsWith('.googleusercontent.com'))
    ) {
      return parsed.toString();
    }
  } catch {
    return '';
  }
  return '';
}

interface GasCallOutcome {
  ok: boolean;
  data?: unknown;
  code?: string;
  error?: string;
  httpStatus: number;
}

interface CachePolicy {
  freshMs: number;
  staleMs: number;
  tags: string[];
}

interface CacheEntry {
  data: unknown;
  cachedAt: number;
  tags: string[];
}

// Read-only GAS functions eligible for SWR caching & in-flight deduplication
const READ_CACHE_POLICIES: Record<string, CachePolicy> = {
  getPricingData: { freshMs: 5 * 60_000, staleMs: 30 * 60_000, tags: ['pricing'] },
  getVppAddressIndex: { freshMs: 5 * 60_000, staleMs: 30 * 60_000, tags: ['vpp'] },
  getAddressList: { freshMs: 3 * 60_000, staleMs: 15 * 60_000, tags: ['addresses', 'deals'] },
  getAddressEquipment: { freshMs: 5 * 60_000, staleMs: 30 * 60_000, tags: ['addresses'] },
  getNotifications: { freshMs: 2 * 60_000, staleMs: 10 * 60_000, tags: ['notifications'] },

  getInitialData: { freshMs: 60_000, staleMs: 10 * 60_000, tags: ['initial', 'deals', 'sales', 'ratings'] },
  getPlans: { freshMs: 60_000, staleMs: 10 * 60_000, tags: ['plans'] },
  getRatingsData: { freshMs: 60_000, staleMs: 10 * 60_000, tags: ['ratings', 'sales', 'keys'] },
  getUsersAccessList: { freshMs: 60_000, staleMs: 10 * 60_000, tags: ['users'] },

  getDealsPaged: { freshMs: 45_000, staleMs: 5 * 60_000, tags: ['deals'] },
  getAllRows: { freshMs: 45_000, staleMs: 5 * 60_000, tags: ['deals'] },
  getAllSalesRows: { freshMs: 45_000, staleMs: 5 * 60_000, tags: ['sales'] },
  getKeySalesRows: { freshMs: 45_000, staleMs: 5 * 60_000, tags: ['keys'] },
  getCalendarData: { freshMs: 45_000, staleMs: 5 * 60_000, tags: ['calendar', 'deals'] },
  getMdrInitData: { freshMs: 60_000, staleMs: 10 * 60_000, tags: ['mdr'] },
  getMdrCardRelatedData: { freshMs: 30_000, staleMs: 3 * 60_000, tags: ['mdr', 'deals'] },
  getSingleMdrRecord: { freshMs: 30_000, staleMs: 3 * 60_000, tags: ['mdr'] },
  getMdrInternetEmailSettings: { freshMs: 5 * 60_000, staleMs: 15 * 60_000, tags: ['mdr-settings'] },
  plan_getMonthData: { freshMs: 45_000, staleMs: 5 * 60_000, tags: ['plans', 'sales'] },
  getDashboardData: { freshMs: 60_000, staleMs: 10 * 60_000, tags: ['analytics', 'deals', 'sales', 'plans', 'mdr'] },
  getVppDataByAddress: { freshMs: 3 * 60_000, staleMs: 15 * 60_000, tags: ['vpp'] },
  getVppInfoByAddress: { freshMs: 3 * 60_000, staleMs: 15 * 60_000, tags: ['vpp'] },
  searchVppAddresses: { freshMs: 3 * 60_000, staleMs: 15 * 60_000, tags: ['vpp'] },
  searchAddresses: { freshMs: 2 * 60_000, staleMs: 10 * 60_000, tags: ['addresses', 'deals'] },
  getCommunications: { freshMs: 30_000, staleMs: 3 * 60_000, tags: ['communications'] },
  getHistory: { freshMs: 30_000, staleMs: 3 * 60_000, tags: ['history'] },
  getReportData: { freshMs: 45_000, staleMs: 5 * 60_000, tags: ['reports', 'deals', 'sales', 'keys'] },
  getUserActivityStats: { freshMs: 60_000, staleMs: 5 * 60_000, tags: ['activity'] },
};

// Granular cache invalidation map for mutating GAS calls
const WRITE_INVALIDATION_TAGS: Record<string, string[]> = {
  addClient: ['deals', 'calendar', 'addresses', 'analytics', 'reports', 'initial'],
  updateClient: ['deals', 'calendar', 'history', 'analytics', 'reports'],
  deleteClient: ['deals', 'calendar', 'history', 'analytics', 'reports'],
  archiveDeal: ['deals', 'calendar', 'history', 'analytics', 'reports'],
  restoreDealFromArchive: ['deals', 'calendar', 'history', 'analytics', 'reports'],
  massUpdateDeals: ['deals', 'calendar', 'history', 'analytics', 'reports'],
  massArchiveDeals: ['deals', 'calendar', 'history', 'analytics', 'reports'],
  massDeleteDeals: ['deals', 'calendar', 'history', 'analytics', 'reports'],
  generateDealDocument: ['deals', 'history'],
  deleteDealDocument: ['deals', 'history'],
  addCommunication: ['communications', 'deals', 'calendar', 'history'],

  addSale: ['sales', 'plans', 'ratings', 'analytics', 'reports', 'initial'],
  updateSale: ['sales', 'plans', 'ratings', 'history', 'analytics', 'reports'],
  deleteSale: ['sales', 'plans', 'ratings', 'history', 'analytics', 'reports'],

  addKeySale: ['keys', 'plans', 'ratings', 'reports'],
  updateKeySale: ['keys', 'plans', 'ratings', 'history', 'reports'],
  deleteKeySale: ['keys', 'plans', 'ratings', 'history', 'reports'],

  plan_updateField: ['plans', 'analytics'],
  plan_addNewEmployeeRow: ['plans', 'analytics'],

  saveMdrRecord: ['mdr', 'analytics'],
  saveMdrRimRecord: ['mdr', 'analytics'],
  updateMdrStatus: ['mdr', 'analytics'],
  generateMdrDocument: ['mdr'],
  deleteMdrDocument: ['mdr'],
  handleMdrUpload: ['mdr', 'analytics'],
  saveMdrInternetEmailSettings: ['mdr-settings'],
  sendMdrInternetRequestEmail: ['mdr', 'mdr-settings'],

  handleFileUpload: ['*'],
  apiRunSalesPipeline: ['*'],
  apiRunLeadsPipeline: ['*'],

  updateUserAccessServer: ['users'],
  saveUserEmail: ['users'],
};

// Low-priority telemetry calls that should never contend with interactive Saves
const FIRE_AND_FORGET_FUNCTIONS = new Set(['logView', 'logCalculatorAction']);

const responseCache = new Map<string, CacheEntry>();
const inFlightRequests = new Map<string, Promise<GasCallOutcome>>();
const MAX_CACHE_ENTRIES = 180;

let activeWriteCount = 0;
const telemetryQueue: Array<{ gasUrl: string; fn: string; args: unknown[] }> = [];
let telemetryTimer: ReturnType<typeof setTimeout> | null = null;

function makeCacheKey(gasUrl: string, fn: string, args: unknown[]): string {
  try {
    return `${gasUrl}|${fn}:${JSON.stringify(args)}`;
  } catch {
    return `${gasUrl}|${fn}:${String(args)}`;
  }
}

function setCacheEntry(key: string, data: unknown, tags: string[]) {
  if (responseCache.size >= MAX_CACHE_ENTRIES) {
    const firstKey = responseCache.keys().next().value;
    if (firstKey !== undefined) responseCache.delete(firstKey);
  }
  responseCache.set(key, { data, cachedAt: Date.now(), tags });
}

function invalidateByTags(gasUrl: string, tags: string[]) {
  const urlPrefix = `${gasUrl}|`;
  if (tags.includes('*')) {
    for (const key of responseCache.keys()) {
      if (key.startsWith(urlPrefix)) {
        responseCache.delete(key);
      }
    }
    return;
  }
  const tagSet = new Set(tags);
  for (const [key, entry] of responseCache.entries()) {
    if (key.startsWith(urlPrefix) && entry.tags.some((t) => tagSet.has(t))) {
      responseCache.delete(key);
    }
  }
}

function scheduleTelemetryFlush() {
  if (telemetryTimer || telemetryQueue.length === 0) return;
  telemetryTimer = setTimeout(async () => {
    telemetryTimer = null;
    if (activeWriteCount > 0) {
      scheduleTelemetryFlush();
      return;
    }
    const next = telemetryQueue.shift();
    if (next) {
      await forwardToGas(next.gasUrl, next.fn, next.args).catch(() => {});
    }
    if (telemetryQueue.length > 0) {
      scheduleTelemetryFlush();
    }
  }, 1500);
}

function stripHtmlTags(html: string): string {
  return html
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

async function forwardToGas(gasUrl: string, fn: string, args: unknown[]): Promise<GasCallOutcome> {
  try {
    const response = await fetch(gasUrl, {
      method: 'POST',
      headers: {
        'Content-Type': 'text/plain;charset=utf-8',
        Accept: 'application/json, text/plain, */*',
      },
      body: JSON.stringify({ fn, args }),
      redirect: 'follow',
    });

    const text = await response.text();

    if (text.includes('Script function not found: doPost')) {
      return {
        ok: false,
        code: 'MISSING_DOPOST',
        error:
          'На сервере не найдена функция doPost(e). Добавьте JSON-обработчик doPost в Code.gs и обновите развертывание.',
        httpStatus: 200,
      };
    }

    if (
      text.includes('accounts.google.com') ||
      text.includes('ServiceLogin') ||
      text.includes('Sign in - Google Accounts')
    ) {
      return {
        ok: false,
        code: 'AUTH_REQUIRED',
        error:
          'Сервер требует авторизацию. В настройках доступа выберите «Все» (Anyone).',
        httpStatus: 200,
      };
    }

    try {
      const parsed = JSON.parse(text);
      if (parsed && typeof parsed === 'object' && 'ok' in parsed) {
        if (parsed.ok) {
          return { ok: true, data: parsed.data, httpStatus: 200 };
        }
        return {
          ok: false,
          code: parsed.code || 'SERVER_ERROR',
          error: parsed.error || 'Ошибка выполнения функции на сервере',
          httpStatus: 200,
        };
      }
      return { ok: true, data: parsed, httpStatus: 200 };
    } catch {
      const snippet = stripHtmlTags(text).slice(0, 260);
      return {
        ok: false,
        code: 'SERVER_NON_JSON',
        error: snippet
          ? `Некорректный ответ сервера: ${snippet}`
          : `Сервер вернул HTTP ${response.status} без JSON`,
        httpStatus: 200,
      };
    }
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return {
      ok: false,
      code: 'NETWORK_ERROR',
      error: `Ошибка соединения с сервером: ${message}`,
      httpStatus: 200,
    };
  }
}

async function fetchReadWithDedup(
  gasUrl: string,
  fn: string,
  args: unknown[],
  cacheKey: string,
  policy: CachePolicy
): Promise<GasCallOutcome> {
  const existing = inFlightRequests.get(cacheKey);
  if (existing) return existing;

  const promise = forwardToGas(gasUrl, fn, args)
    .then((outcome) => {
      if (outcome.ok) {
        const d = outcome.data as Record<string, unknown> | null;
        const isLogicError = d && typeof d === 'object' && 'success' in d && d.success === false;
        if (!isLogicError) {
          setCacheEntry(cacheKey, outcome.data, policy.tags);
        }
      }
      return outcome;
    })
    .finally(() => {
      inFlightRequests.delete(cacheKey);
    });

  inFlightRequests.set(cacheKey, promise);
  return promise;
}

async function sendCompressedJson(req: Request, res: Response, status: number, payload: unknown) {
  const jsonStr = JSON.stringify(payload);
  const acceptEncoding = String(req.headers['accept-encoding'] || '');
  if (jsonStr.length > 1024 && acceptEncoding.includes('gzip')) {
    try {
      const gz = await gzipAsync(Buffer.from(jsonStr, 'utf8'), { level: 6 });
      res.status(status);
      res.setHeader('Content-Type', 'application/json; charset=utf-8');
      res.setHeader('Content-Encoding', 'gzip');
      res.setHeader('Vary', 'Accept-Encoding');
      res.send(gz);
      return;
    } catch {
      // Fallback to uncompressed JSON
    }
  }
  res.status(status).json(payload);
}

function resolveServerPort(): number {
  const idx = process.argv.indexOf('--port');
  if (idx !== -1 && process.argv[idx + 1]) {
    const parsed = Number(process.argv[idx + 1]);
    if (Number.isInteger(parsed) && parsed > 0 && parsed < 65536) {
      return parsed;
    }
  }
  const eqArg = process.argv.find((arg) => arg.startsWith('--port='));
  if (eqArg) {
    const parsed = Number(eqArg.slice('--port='.length));
    if (Number.isInteger(parsed) && parsed > 0 && parsed < 65536) {
      return parsed;
    }
  }
  if (process.env.PORT) {
    const parsed = Number(process.env.PORT);
    if (Number.isInteger(parsed) && parsed > 0 && parsed < 65536) {
      return parsed;
    }
  }
  return 3000;
}

function resolveServerHost(): string {
  const idx = process.argv.indexOf('--host');
  if (idx !== -1 && process.argv[idx + 1] && !process.argv[idx + 1].startsWith('-')) {
    return process.argv[idx + 1];
  }
  const eqArg = process.argv.find((arg) => arg.startsWith('--host='));
  if (eqArg) {
    const val = eqArg.slice('--host='.length).trim();
    if (val) return val;
  }
  return '0.0.0.0';
}

async function startServer() {
  const app = express();
  const PORT = resolveServerPort();
  const HOST = resolveServerHost();

  app.use(express.json({ limit: '50mb' }));
  app.use(express.urlencoded({ extended: true, limit: '50mb' }));

  app.get('/api/health', (_req: Request, res: Response) => {
    res.json({ ok: true });
  });

  app.get('/api/gas/status', async (req: Request, res: Response) => {
    const gasUrl = resolveGasUrl(req.query?.gasUrl);
    if (!gasUrl) {
      res.json({
        connected: false,
        missingDoPost: false,
        authRequired: false,
        code: 'NO_GAS_URL',
        url: '',
        message: 'Укажите ссылку сервера в настройках подключения.',
      });
      return;
    }
    const outcome = await forwardToGas(gasUrl, '__ping', []);

    if (outcome.ok) {
      res.json({
        connected: true,
        missingDoPost: false,
        authRequired: false,
        url: gasUrl,
        message: 'Подключение к серверу активно',
      });
      return;
    }

    res.json({
      connected: false,
      missingDoPost: outcome.code === 'MISSING_DOPOST',
      authRequired: outcome.code === 'AUTH_REQUIRED',
      code: outcome.code,
      url: gasUrl,
      message: outcome.error || 'Нет соединения с сервером',
    });
  });

  app.post('/api/gas/cache/clear', (_req: Request, res: Response) => {
    responseCache.clear();
    res.json({ ok: true });
  });

  app.post('/api/gas', async (req: Request, res: Response) => {
    const fn = typeof req.body?.fn === 'string' ? req.body.fn.trim() : '';
    const args = Array.isArray(req.body?.args) ? req.body.args : [];
    const force = req.body?.force === true;
    const gasUrl = resolveGasUrl(req.body?.gasUrl);

    if (!gasUrl) {
      res.status(400).json({
        ok: false,
        code: 'NO_GAS_URL',
        error: 'Укажите ссылку сервера в настройках подключения.',
      });
      return;
    }

    if (!fn) {
      res.status(400).json({
        ok: false,
        code: 'BAD_REQUEST',
        error: 'Не указано имя функции сервера (fn)',
      });
      return;
    }

    // 1. Fire-and-forget low-priority telemetry so it never contends with Saves
    if (FIRE_AND_FORGET_FUNCTIONS.has(fn)) {
      if (telemetryQueue.length < 50) {
        telemetryQueue.push({ gasUrl, fn, args });
        scheduleTelemetryFlush();
      }
      res.status(200).json({ ok: true, data: { success: true } });
      return;
    }

    // 2. Cached read functions (SWR + in-flight deduplication)
    const readPolicy = READ_CACHE_POLICIES[fn];
    if (readPolicy) {
      const cacheKey = makeCacheKey(gasUrl, fn, args);
      if (!force) {
        const cached = responseCache.get(cacheKey);
        if (cached) {
          const age = Date.now() - cached.cachedAt;
          if (age <= readPolicy.freshMs) {
            res.setHeader('X-CRM-Cache', 'HIT');
            await sendCompressedJson(req, res, 200, { ok: true, data: cached.data });
            return;
          }
          if (age <= readPolicy.staleMs) {
            res.setHeader('X-CRM-Cache', 'STALE');
            if (activeWriteCount === 0 && !inFlightRequests.has(cacheKey)) {
              fetchReadWithDedup(gasUrl, fn, args, cacheKey, readPolicy).catch(() => {});
            }
            await sendCompressedJson(req, res, 200, { ok: true, data: cached.data });
            return;
          }
        }
      }

      const outcome = await fetchReadWithDedup(gasUrl, fn, args, cacheKey, readPolicy);
      if (outcome.ok) {
        res.setHeader('X-CRM-Cache', 'MISS');
        await sendCompressedJson(req, res, 200, { ok: true, data: outcome.data });
        return;
      }
      await sendCompressedJson(req, res, outcome.httpStatus, {
        ok: false,
        code: outcome.code,
        error: outcome.error,
      });
      return;
    }

    // 3. Mutating / uncached functions (track activeWriteCount + granular cache invalidation)
    const invTags = WRITE_INVALIDATION_TAGS[fn];
    const isWrite = Boolean(invTags);
    if (isWrite) activeWriteCount++;

    try {
      const outcome = await forwardToGas(gasUrl, fn, args);
      if (outcome.ok) {
        if (invTags) {
          invalidateByTags(gasUrl, invTags);
        }
        await sendCompressedJson(req, res, 200, { ok: true, data: outcome.data });
        return;
      }

      await sendCompressedJson(req, res, outcome.httpStatus, {
        ok: false,
        code: outcome.code,
        error: outcome.error,
      });
    } finally {
      if (isWrite) activeWriteCount = Math.max(0, activeWriteCount - 1);
    }
  });

  let vitePromise: Promise<{
    middlewares: express.RequestHandler;
    transformIndexHtml: (url: string, html: string) => Promise<string>;
    close: () => Promise<void>;
  }> | null = null;

  if (process.env.NODE_ENV !== 'production') {
    const indexHtmlPath = path.join(__dirname, 'index.html');
    let cachedHtml: { mtimeMs: number; html: string } | null = null;
    let inFlightHtml: Promise<string> | null = null;

    const getViteServer = () => {
      if (!vitePromise) {
        vitePromise = import('vite')
          .then(({ createServer }) =>
            createServer({
              server: {
                middlewareMode: true,
                hmr: false,
                ws: false,
                watch: {
                  ignored: ['**/public/assets/aistudio/**', '**/dist/**', '**/dev-dist/**'],
                },
              },
              appType: 'custom',
            })
          )
          .catch((err) => {
            console.error('Failed to initialize Vite middleware:', err);
            vitePromise = null;
            throw err;
          });
      }
      return vitePromise;
    };

    const getDevIndexHtml = async (url: string): Promise<string> => {
      const stat = await fs.promises.stat(indexHtmlPath);
      if (cachedHtml && cachedHtml.mtimeMs === stat.mtimeMs) {
        return cachedHtml.html;
      }
      if (inFlightHtml) {
        return inFlightHtml;
      }
      inFlightHtml = (async () => {
        const [vite, rawHtml] = await Promise.all([
          getViteServer(),
          fs.promises.readFile(indexHtmlPath, 'utf8'),
        ]);
        const transformed = await vite.transformIndexHtml(url, rawHtml);
        cachedHtml = { mtimeMs: stat.mtimeMs, html: transformed };
        return transformed;
      })().finally(() => {
        inFlightHtml = null;
      });
      return inFlightHtml;
    };

    // Start Vite initialization and warm up transformed HTML in the background immediately
    getViteServer()
      .then(() => {
        getDevIndexHtml('/').catch(() => {});
      })
      .catch(() => {});

    app.head(['/', '/index.html'], (_req: Request, res: Response) => {
      res.status(200).setHeader('Content-Type', 'text/html; charset=utf-8');
      res.end();
    });

    app.get(['/', '/index.html'], async (req: Request, res: Response, next: NextFunction) => {
      try {
        const html = await getDevIndexHtml(req.originalUrl || '/');
        res.status(200).setHeader('Content-Type', 'text/html; charset=utf-8');
        res.setHeader('Cache-Control', 'no-cache');
        res.send(html);
      } catch (err) {
        next(err);
      }
    });

    app.use(async (req: Request, res: Response, next: NextFunction) => {
      try {
        const vite = await getViteServer();
        vite.middlewares(req, res, next);
      } catch (err) {
        next(err);
      }
    });

    app.get('*', async (req: Request, res: Response, next: NextFunction) => {
      const accept = String(req.headers.accept || '');
      if (
        req.path.startsWith('/api/') ||
        req.path.startsWith('/@') ||
        req.path.startsWith('/src/') ||
        req.path.startsWith('/node_modules/') ||
        /\.[a-z0-9]+$/i.test(req.path) ||
        !accept.includes('text/html')
      ) {
        next();
        return;
      }
      try {
        const html = await getDevIndexHtml(req.originalUrl || '/');
        res.status(200).setHeader('Content-Type', 'text/html; charset=utf-8');
        res.setHeader('Cache-Control', 'no-cache');
        res.send(html);
      } catch (err) {
        next(err);
      }
    });
  } else {
    const distPath = path.join(__dirname, 'dist');
    const prodEntry = fs.existsSync(path.join(distPath, 'index.html'))
      ? path.join(distPath, 'index.html')
      : path.join(distPath, 'app.html');
    app.use(express.static(distPath));
    app.get('*', (_req: Request, res: Response) => {
      res.sendFile(prodEntry);
    });
  }

  const server = app.listen(PORT, HOST, () => {
    console.log(`CRM Workspace server running on http://localhost:${PORT}`);
  });

  server.on('error', (err) => {
    console.error(`Failed to bind server on ${HOST}:${PORT}:`, err);
    process.exit(1);
  });

  process.on('unhandledRejection', (reason) => {
    console.error('Unhandled promise rejection in server:', reason);
  });

  const shutdown = () => {
    server.close(() => {
      if (vitePromise) {
        vitePromise
          .then((vite) => vite.close())
          .catch(() => {})
          .finally(() => process.exit(0));
      } else {
        process.exit(0);
      }
    });
    setTimeout(() => process.exit(0), 2000).unref();
  };

  process.once('SIGTERM', shutdown);
  process.once('SIGINT', shutdown);
}

startServer();
