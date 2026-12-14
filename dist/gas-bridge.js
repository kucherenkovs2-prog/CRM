/**
 * High-performance dual-mode bridge for google.script.run:
 * - Works via Express /api/gas proxy when available (AI Studio / Node server)
 * - Automatically switches to Direct GAS fetch when hosted statically (e.g. GitHub Pages)
 * - Persistent customizable GAS Web App URL stored in localStorage
 * - Client-side session SWR cache + in-flight deduplication + serialized write queue
 */
(function () {
  if (window.google && window.google.script && window.google.script.run && window.google.script.run.__isRealGas) {
    return;
  }

  var GAS_URL_STORAGE_KEY = 'crm_gas_webapp_url';
  var DEFAULT_GAS_WEB_APP_URL =
    'https://script.google.com/macros/s/AKfycbxIJBGPUzA753qjVaqd5vryCD_VcSnFS00J1osyo-OnMXtfMRF_odW_W_VlXV2Sw0_7/exec';

  var missingDoPostNotified = false;
  var forceRefreshNext = new Set();
  var forceRefreshAllOnce = false;

  // Detect purely static hosts where /api/gas does not exist
  var host = (window.location && window.location.hostname ? window.location.hostname : '').toLowerCase();
  var directGasMode =
    window.location.protocol === 'file:' ||
    host.endsWith('.github.io') ||
    host.endsWith('.pages.dev') ||
    host.endsWith('.netlify.app') ||
    host.endsWith('.vercel.app');

  function isValidGasUrl(url) {
    try {
      var u = new URL(String(url || '').trim());
      return (
        u.protocol === 'https:' &&
        (u.hostname === 'script.google.com' ||
          u.hostname.endsWith('.script.google.com') ||
          u.hostname.endsWith('.googleusercontent.com'))
      );
    } catch (_e) {
      return false;
    }
  }

  function getActiveGasUrl() {
    try {
      var saved = localStorage.getItem(GAS_URL_STORAGE_KEY);
      if (saved && isValidGasUrl(saved)) {
        return saved.trim();
      }
    } catch (_e) {
      // ignore storage errors
    }
    return DEFAULT_GAS_WEB_APP_URL;
  }

  window.__getGasUrl = getActiveGasUrl;
  window.__isDirectGasMode = function () {
    return directGasMode;
  };
  window.__setGasUrl = function (nextUrl) {
    var trimmed = String(nextUrl || '').trim();
    if (!trimmed) {
      try {
        localStorage.removeItem(GAS_URL_STORAGE_KEY);
      } catch (_e) {}
      clientCache.clear();
      if (!directGasMode) {
        fetch('./api/gas/cache/clear', { method: 'POST' }).catch(function () {});
      }
      return '';
    }
    if (!isValidGasUrl(trimmed)) {
      throw new Error('Укажите корректную HTTPS-ссылку сервера (https://.../exec)');
    }
    try {
      localStorage.setItem(GAS_URL_STORAGE_KEY, trimmed);
    } catch (_e) {}
    clientCache.clear();
    missingDoPostNotified = false;
    if (!directGasMode) {
      fetch('./api/gas/cache/clear', { method: 'POST' }).catch(function () {});
    }
    return trimmed;
  };

  // Client-side memory cache for ultra-fast tab switching & modal opens
  var CLIENT_READ_TTL = {
    getPricingData: 10 * 60 * 1000,
    getVppAddressIndex: 10 * 60 * 1000,
    getAddressList: 5 * 60 * 1000,
    getAddressEquipment: 5 * 60 * 1000,
    getNotifications: 3 * 60 * 1000,
    getInitialData: 45 * 1000,
    getPlans: 45 * 1000,
    getDealsPaged: 30 * 1000,
    getAllSalesRows: 30 * 1000,
    getKeySalesRows: 30 * 1000,
    getCalendarData: 30 * 1000,
    getMdrInitData: 45 * 1000,
    getMdrCardRelatedData: 20 * 1000,
    getMdrInternetEmailSettings: 5 * 60 * 1000,
    plan_getMonthData: 30 * 1000,
    getDashboardData: 45 * 1000,
    getVppDataByAddress: 3 * 60 * 1000,
    getVppInfoByAddress: 3 * 60 * 1000,
    getCommunications: 15 * 1000,
    getHistory: 15 * 1000,
    getUsersAccessList: 45 * 1000
  };

  var WRITE_FUNCTIONS = new Set([
    'addClient', 'updateClient', 'deleteClient', 'archiveDeal', 'restoreDealFromArchive',
    'massUpdateDeals', 'massArchiveDeals', 'massDeleteDeals',
    'generateDealDocument', 'deleteDealDocument', 'addCommunication',
    'addSale', 'updateSale', 'deleteSale',
    'addKeySale', 'updateKeySale', 'deleteKeySale',
    'plan_updateField', 'plan_addNewEmployeeRow',
    'saveMdrRecord', 'saveMdrRimRecord', 'updateMdrStatus', 'generateMdrDocument', 'deleteMdrDocument',
    'handleMdrUpload', 'saveMdrInternetEmailSettings', 'sendMdrInternetRequestEmail',
    'handleFileUpload', 'apiRunSalesPipeline', 'apiRunLeadsPipeline',
    'updateUserAccessServer', 'saveUserEmail'
  ]);

  var FIRE_AND_FORGET_FUNCTIONS = new Set(['logView', 'logCalculatorAction']);

  var clientCache = new Map();
  var clientInFlight = new Map();
  var pendingWrites = 0;
  var writeChains = new Map();

  function emitSyncState(lastError) {
    if (typeof window.__onGasSyncStateChange === 'function') {
      window.__onGasSyncStateChange({
        pendingWrites: pendingWrites,
        lastError: lastError || null
      });
    }
  }

  window.addEventListener('beforeunload', function (e) {
    if (pendingWrites > 0) {
      e.preventDefault();
      e.returnValue = 'Данные ещё сохраняются на сервер. Подождите пару секунд.';
    }
  });

  window.__gasMarkForceRefresh = function (fnNames) {
    if (!fnNames) {
      forceRefreshAllOnce = true;
      clientCache.clear();
      return;
    }
    if (Array.isArray(fnNames)) {
      fnNames.forEach(function (name) {
        forceRefreshNext.add(name);
        clearClientCacheForFn(name);
      });
    } else if (typeof fnNames === 'string') {
      forceRefreshNext.add(fnNames);
      clearClientCacheForFn(fnNames);
    }
  };

  window.__gasClearClientCache = function () {
    clientCache.clear();
  };

  // Serialize rapid writes to the same entity key so edits never race out of order
  window.__gasEnqueueWrite = function (queueKey, fnFactory) {
    var prev = writeChains.get(queueKey) || Promise.resolve();
    var next = prev
      .catch(function () {})
      .then(function () {
        return fnFactory();
      });
    writeChains.set(queueKey, next);
    next.finally(function () {
      if (writeChains.get(queueKey) === next) {
        writeChains.delete(queueKey);
      }
    });
    return next;
  };

  function clearClientCacheForFn(fnName) {
    var prefix = fnName + ':';
    clientCache.forEach(function (_v, k) {
      if (k.indexOf(prefix) === 0) clientCache.delete(k);
    });
  }

  function invalidateClientCacheOnWrite(fnName) {
    if (fnName === 'handleFileUpload' || fnName === 'apiRunSalesPipeline' || fnName === 'apiRunLeadsPipeline') {
      clientCache.clear();
      return;
    }
    if (fnName.indexOf('Client') !== -1 || fnName.indexOf('Deal') !== -1 || fnName === 'archiveDeal') {
      ['getDealsPaged', 'getCalendarData', 'getHistory', 'getDashboardData', 'getInitialData'].forEach(clearClientCacheForFn);
    } else if (fnName === 'addCommunication') {
      ['getCommunications', 'getDealsPaged', 'getCalendarData', 'getHistory'].forEach(clearClientCacheForFn);
    } else if (fnName.indexOf('Sale') !== -1 && fnName.indexOf('Key') === -1) {
      ['getAllSalesRows', 'getPlans', 'plan_getMonthData', 'getDashboardData', 'getInitialData', 'getHistory'].forEach(clearClientCacheForFn);
    } else if (fnName.indexOf('Key') !== -1) {
      ['getKeySalesRows', 'getPlans', 'getHistory'].forEach(clearClientCacheForFn);
    } else if (fnName.indexOf('plan_') === 0) {
      ['plan_getMonthData', 'getPlans', 'getDashboardData'].forEach(clearClientCacheForFn);
    } else if (fnName.indexOf('Mdr') !== -1) {
      ['getMdrInitData', 'getMdrCardRelatedData', 'getMdrInternetEmailSettings', 'getDashboardData'].forEach(clearClientCacheForFn);
    } else if (fnName === 'updateUserAccessServer' || fnName === 'saveUserEmail') {
      ['getUsersAccessList'].forEach(clearClientCacheForFn);
    }
  }

  function notifyGasSetupIssue(code, message) {
    if (code === 'NO_GAS_URL' || code === 'MISSING_DOPOST' || code === 'AUTH_REQUIRED') {
      if (typeof window.__onGasConnectionIssue === 'function') {
        window.__onGasConnectionIssue({
          code: code,
          message: message,
          autoOpen: !missingDoPostNotified
        });
      } else {
        window.__pendingGasIssue = { code: code, message: message };
      }
      missingDoPostNotified = true;
    }
  }

  function parseRawGasResponse(text, httpStatus) {
    if (text.indexOf('Script function not found: doPost') !== -1) {
      return {
        ok: false,
        code: 'MISSING_DOPOST',
        error: 'На сервере не найдена функция doPost(e). Добавьте JSON-обработчик doPost и обновите развертывание.'
      };
    }
    if (
      text.indexOf('accounts.google.com') !== -1 ||
      text.indexOf('ServiceLogin') !== -1 ||
      text.indexOf('Sign in - Google Accounts') !== -1
    ) {
      return {
        ok: false,
        code: 'AUTH_REQUIRED',
        error: 'Сервер требует авторизацию. В настройках доступа выберите «Все» (Anyone).'
      };
    }
    try {
      var parsed = JSON.parse(text);
      if (parsed && typeof parsed === 'object' && 'ok' in parsed) {
        if (parsed.ok) return { ok: true, data: parsed.data };
        return {
          ok: false,
          code: parsed.code || 'SERVER_ERROR',
          error: parsed.error || 'Ошибка выполнения функции на сервере'
        };
      }
      return { ok: true, data: parsed };
    } catch (_err) {
      return {
        ok: false,
        code: 'SERVER_NON_JSON',
        error: 'Сервер вернул некорректный ответ (HTTP ' + httpStatus + ')'
      };
    }
  }

  function executeDirectGas(gasUrl, fnName, args) {
    return fetch(gasUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'text/plain;charset=utf-8' },
      body: JSON.stringify({ fn: fnName, args: args }),
      redirect: 'follow'
    }).then(function (resp) {
      return resp.text().then(function (text) {
        return parseRawGasResponse(text, resp.status);
      });
    });
  }

  function executeFetch(fnName, args, force) {
    var gasUrl = getActiveGasUrl();
    if (!gasUrl) {
      return Promise.resolve({
        ok: false,
        code: 'NO_GAS_URL',
        error: 'Укажите ссылку сервера в настройках подключения.'
      });
    }

    if (directGasMode) {
      if (FIRE_AND_FORGET_FUNCTIONS.has(fnName)) {
        if (pendingWrites === 0) {
          setTimeout(function () {
            if (pendingWrites === 0) executeDirectGas(gasUrl, fnName, args).catch(function () {});
          }, 1200);
        }
        return Promise.resolve({ ok: true, data: { success: true } });
      }
      return executeDirectGas(gasUrl, fnName, args);
    }

    return fetch('./api/gas', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ fn: fnName, args: args, force: Boolean(force), gasUrl: gasUrl })
    })
      .then(function (resp) {
        var contentType = (resp.headers.get('content-type') || '').toLowerCase();
        // If static hosting returns 404/405 or SPA HTML fallback, seamlessly switch to Direct GAS mode
        if (resp.status === 404 || resp.status === 405 || contentType.indexOf('text/html') !== -1) {
          directGasMode = true;
          return executeDirectGas(gasUrl, fnName, args);
        }
        return resp.json().catch(function () {
          return {
            ok: false,
            code: 'PARSE_ERROR',
            error: 'Не удалось прочитать ответ сервера (HTTP ' + resp.status + ')'
          };
        });
      })
      .catch(function () {
        directGasMode = true;
        return executeDirectGas(gasUrl, fnName, args);
      });
  }

  function createRunner(successHandler, failureHandler, userObject) {
    var runner = {
      withSuccessHandler: function (fn) {
        return createRunner(fn, failureHandler, userObject);
      },
      withFailureHandler: function (fn) {
        return createRunner(successHandler, fn, userObject);
      },
      withUserObject: function (obj) {
        return createRunner(successHandler, failureHandler, obj);
      }
    };

    return new Proxy(runner, {
      get: function (target, prop) {
        if (prop in target) {
          return target[prop];
        }
        if (typeof prop === 'symbol' || prop === 'then' || prop === 'catch' || prop === 'finally') {
          return undefined;
        }

        return function () {
          var args = Array.prototype.slice.call(arguments);
          var fnName = String(prop);
          var ttl = CLIENT_READ_TTL[fnName];
          var isWrite = WRITE_FUNCTIONS.has(fnName);

          var force = false;
          if (forceRefreshAllOnce) {
            force = true;
            forceRefreshAllOnce = false;
          } else if (forceRefreshNext.has(fnName)) {
            force = true;
            forceRefreshNext.delete(fnName);
          }

          var gasUrl = getActiveGasUrl();
          var cacheKey = ttl ? (gasUrl + '|' + fnName + ':' + JSON.stringify(args)) : null;

          // Instant client-side cache hit for rapid tab switches / modal re-opens
          if (cacheKey && !force) {
            var cached = clientCache.get(cacheKey);
            if (cached && (Date.now() - cached.ts) < ttl) {
              if (typeof successHandler === 'function') {
                setTimeout(function () {
                  try {
                    successHandler(cached.data, userObject);
                  } catch (cbErr) {
                    console.error('[GAS Bridge] Cached handler error in ' + fnName + ':', cbErr);
                  }
                }, 0);
              }
              return;
            }
          }

          if (isWrite) {
            pendingWrites++;
            invalidateClientCacheOnWrite(fnName);
            emitSyncState(null);
          }

          var reqPromise;
          if (cacheKey && !force && clientInFlight.has(cacheKey)) {
            reqPromise = clientInFlight.get(cacheKey);
          } else {
            reqPromise = executeFetch(fnName, args, force).then(function (payload) {
              if (cacheKey && payload && payload.ok) {
                var d = payload.data;
                var isLogicErr = d && typeof d === 'object' && 'success' in d && d.success === false;
                if (!isLogicErr) {
                  clientCache.set(cacheKey, { data: d, ts: Date.now() });
                }
              }
              return payload;
            });

            if (cacheKey) {
              clientInFlight.set(cacheKey, reqPromise);
              reqPromise.finally(function () {
                clientInFlight.delete(cacheKey);
              });
            }
          }

          reqPromise
            .then(function (payload) {
              if (isWrite) {
                pendingWrites = Math.max(0, pendingWrites - 1);
                emitSyncState(payload && !payload.ok ? payload.error : null);
              }

              if (payload && payload.ok) {
                if (typeof successHandler === 'function') {
                  try {
                    successHandler(payload.data, userObject);
                  } catch (cbErr) {
                    console.error('[GAS Bridge] Success handler error in ' + fnName + ':', cbErr);
                  }
                }
                return;
              }

              var code = (payload && payload.code) || 'SERVER_ERROR';
              var errMsg = (payload && payload.error) || 'Неизвестная ошибка сервера';
              notifyGasSetupIssue(code, errMsg);

              var errorObj = new Error(errMsg);
              errorObj.code = code;

              if (typeof failureHandler === 'function') {
                try {
                  failureHandler(errorObj, userObject);
                } catch (cbErr) {
                  console.error('[GAS Bridge] Failure handler error in ' + fnName + ':', cbErr);
                }
              } else {
                console.warn('[GAS Bridge] Unhandled error in ' + fnName + ':', errMsg);
              }
            })
            .catch(function (netErr) {
              if (isWrite) {
                pendingWrites = Math.max(0, pendingWrites - 1);
                emitSyncState(netErr && netErr.message ? netErr.message : String(netErr));
              }

              var errorObj = netErr instanceof Error ? netErr : new Error(String(netErr));
              if (typeof failureHandler === 'function') {
                try {
                  failureHandler(errorObj, userObject);
                } catch (cbErr) {
                  console.error('[GAS Bridge] Network failure handler error in ' + fnName + ':', cbErr);
                }
              } else {
                console.error('[GAS Bridge] Network error in ' + fnName + ':', errorObj);
              }
            });
        };
      }
    });
  }

  window.google = window.google || {};
  window.google.script = window.google.script || {};
  window.google.script.run = createRunner(null, null, undefined);
})();
