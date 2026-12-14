'use strict';

const fs = require('fs');
const http = require('http');
const path = require('path');
const NodeS7 = require('nodes7');
const discovery = require('../diagnostics/discover-network');
const net = require('net');

require('./load-local-env');

const WEB_HOST = process.env.WEB_HOST || '127.0.0.1';
const WEB_PORT = readInteger('WEB_PORT', 3000, 1, 65535);
const PLC_OPTIONS = {
  host: process.env.PLC_HOST || '',
  port: readInteger('PLC_PORT', 102, 1, 65535),
  rack: readInteger('PLC_RACK', 0, 0, 7),
  slot: readInteger('PLC_SLOT', 1, 0, 31)
};
const COMMAND_PULSE_MS = readInteger('PLC_COMMAND_PULSE_MS', 300, 1, 60000);
const POLL_INTERVAL_MS = readInteger('PLC_POLL_INTERVAL_MS', 100, 10, 5000);
const TAGS = Object.freeze({
  CmdStart: 'DB1,X0.0',
  CmdStop: 'DB1,X0.1',
  MotorState: 'DB1,BYTE1',
  KM_Main: 'DB1,X2.0',
  KM_Star: 'DB1,X2.1',
  KM_Delta: 'DB1,X2.2',
  FaultActive: 'DB1,X2.3',
  TimerElapsed_ms: 'DB1,DI4'
});
const STATES = Object.freeze({ STOP: 0, STAR: 10, DELTA: 30 });

const plc = new NodeS7({ silent: true });
let plcConnected = false;
let plcError = null;
let commandBusy = false;
let ioQueue = Promise.resolve();

function readInteger(name, fallback, min, max) {
  const raw = process.env[name];
  if (raw === undefined || raw === '') return fallback;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < min || value > max) {
    throw new Error(`Параметр ${name} должен быть целым числом от ${min} до ${max}.`);
  }
  return value;
}

function connectPlc() {
  return new Promise((resolve) => {
    if (!PLC_OPTIONS.host) {
      plcError = 'Адрес ПЛК ещё не настроен. Откройте настройки подключения.';
      console.log(`[ПЛК] ${plcError}`);
      resolve(false);
      return;
    }
    const address = `${PLC_OPTIONS.host}:${PLC_OPTIONS.port}`;
    console.log(`[ПЛК] Подключаемся к ${address} по S7…`);
    plc.initiateConnection(PLC_OPTIONS, (err) => {
      if (err) {
        plcError = `Не удалось подключиться к ПЛК по адресу ${address}. ${discovery.describeS7ConnectionError(err)}`;
        console.error(`[ПЛК] ${plcError}`);
        resolve(false);
        return;
      }

      plc.setTranslationCB((tag) => TAGS[tag]);
      plc.addItems(Object.keys(TAGS));
      plcConnected = true;
      plcError = null;
      console.log(`[ПЛК] Связь с ${address} установлена.`);
      resolve(true);
    });
  });
}

function enqueueIo(operation) {
  const result = ioQueue.then(operation, operation);
  ioQueue = result.catch(() => {});
  return result;
}

function readAll() {
  return new Promise((resolve, reject) => {
    plc.readAllItems((bad, values) => {
      if (bad) {
        reject(new Error('PLC read failed'));
        return;
      }
      resolve(values);
    });
  });
}

function writeItem(tag, value) {
  return new Promise((resolve, reject) => {
    plc.writeItems(tag, value, (bad) => {
      if (bad) {
        reject(new Error(`PLC write failed: ${tag} = ${value}`));
        return;
      }
      resolve();
    });
  });
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function stateName(value) {
  if (value === STATES.STOP) return 'STOP';
  if (value === STATES.STAR) return 'STAR';
  if (value === 20) return 'CHANGEOVER';
  if (value === STATES.DELTA) return 'DELTA';
  return `STATE ${value}`;
}

function formatStatus(values) {
  return {
    ok: true,
    connected: plcConnected,
    busy: commandBusy,
    motorState: values.MotorState,
    stateName: stateName(values.MotorState),
    cmdStart: values.CmdStart,
    cmdStop: values.CmdStop,
    kmMain: values.KM_Main,
    kmStar: values.KM_Star,
    kmDelta: values.KM_Delta,
    fault: values.FaultActive,
    elapsedMs: values.TimerElapsed_ms,
    updatedAt: new Date().toISOString()
  };
}

async function waitForState(expectedState, timeoutMs = 3000) {
  const deadline = Date.now() + timeoutMs;
  let latest;
  do {
    const values = await readAll();
    latest = values.MotorState;
    if (latest === expectedState) return values;
    await sleep(POLL_INTERVAL_MS);
  } while (Date.now() < deadline);

  throw new Error(`Timed out waiting for MotorState=${expectedState}; last value=${latest}`);
}

async function startSequence() {
  const initial = await readAll();
  if (initial.MotorState !== STATES.STOP ||
      initial.CmdStart !== false ||
      initial.CmdStop !== false) {
    const err = new Error(
      `Cannot start: MotorState=${initial.MotorState}, ` +
      `CmdStart=${initial.CmdStart}, CmdStop=${initial.CmdStop}`
    );
    err.statusCode = 409;
    throw err;
  }

  await writeItem('CmdStart', true);
  try {
    await sleep(COMMAND_PULSE_MS);
  } finally {
    await writeItem('CmdStart', false);
  }
  return formatStatus(await waitForState(STATES.STAR));
}

async function stopSequence() {
  await writeItem('CmdStart', false);
  await writeItem('CmdStop', true);
  try {
    await sleep(COMMAND_PULSE_MS);
  } finally {
    await writeItem('CmdStop', false);
  }
  return formatStatus(await waitForState(STATES.STOP));
}

function sendJson(res, statusCode, body) {
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff'
  });
  res.end(JSON.stringify(body));
}

function readStatus() {
  if (!plcConnected) {
    return Promise.reject(new Error(plcError || 'PLC is not connected'));
  }
  return enqueueIo(async () => formatStatus(await readAll()));
}

async function runCommand(res, operation) {
  if (!plcConnected) {
    sendJson(res, 503, { ok: false, error: plcError || 'PLC is not connected' });
    return;
  }
  if (commandBusy) {
    sendJson(res, 409, { ok: false, error: 'A command is already in progress' });
    return;
  }

  commandBusy = true;
  try {
    const status = await enqueueIo(operation);
    sendJson(res, 200, status);
  } catch (err) {
    sendJson(res, err.statusCode || 500, { ok: false, error: err.message });
  } finally {
    commandBusy = false;
  }
}

const indexPath = path.join(__dirname, '..', 'public', 'index.html');
const server = http.createServer(async (req, res) => {
  const requestUrl = new URL(req.url, `http://${req.headers.host || 'localhost'}`);

  if (req.method === 'GET' && ['/assets/stand-equipment.webp', '/assets/motor-m1.webp'].includes(requestUrl.pathname)) {
    fs.readFile(path.join(__dirname, '..', 'public', 'assets', path.basename(requestUrl.pathname)), (error, image) => {
      if (error) return sendJson(res, 404, { error: 'Изображение оборудования недоступно' });
      res.writeHead(200, { 'Content-Type': 'image/webp', 'X-Content-Type-Options': 'nosniff' });
      res.end(image);
    });
    return;
  }

  if (req.method === 'GET' && requestUrl.pathname === '/logo/MISIS_logoblock_filials_almalyk_RGB.svg') {
    const logoPath = path.join(__dirname, '..', 'logo', 'MISIS_logoblock_filials_almalyk_RGB.svg');
    fs.readFile(logoPath, (error, logo) => {
      if (error) {
        res.writeHead(404);
        res.end();
        return;
      }
      res.writeHead(200, { 'Content-Type': 'image/svg+xml', 'X-Content-Type-Options': 'nosniff' });
      res.end(logo);
    });
    return;
  }

  if (req.method === 'GET' && requestUrl.pathname === '/api/network') {
    const info = discovery.getLocalAddresses();
    sendJson(res, 200, { addresses: info.addresses, ranges: info.ranges.map(r => r.key), skipped: info.skipped, plcHost: PLC_OPTIONS.host });
    return;
  }
  if (req.method === 'POST' && requestUrl.pathname === '/api/scan') {
    res.writeHead(200, { 'Content-Type': 'application/x-ndjson; charset=utf-8', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' });
    const emit = (event) => { if (!res.destroyed) res.write(JSON.stringify(event) + '\n'); };
    const report = (message) => {
      console.log(`[Поиск ПЛК] ${message}`);
      emit({ message });
    };
    try {
      const info = discovery.getLocalAddresses();
      const targets = discovery.listCandidates(info.ranges);
      report(`Проверяем порт 102 в подсетях: ${info.ranges.map(r => r.key).join(', ')}. Адресов: ${targets.length}.`);
      if (info.skipped.length) emit({ message: `Пропущены большие подсети: ${info.skipped.join(', ')}` });
      const found = (await discovery.mapConcurrent(targets, 48, async c => {
        if (await discovery.probeTcp(c.address, 102)) { emit({ message: `Порт 102 открыт: ${c.address}` }); return c; }
        return null;
      })).filter(Boolean);
      report(`Адресов с открытым портом 102: ${found.length}.`);
      const matches = [];
      for (const candidate of found) {
        report(`Проверяем ${candidate.address} по S7 и читаем DB1…`);
        try {
          const values = await discovery.readS7Tags(candidate.address);
          if (typeof values.MotorState === 'number' && typeof values.CmdStart === 'boolean' && typeof values.CmdStop === 'boolean') {
            matches.push({ address: candidate.address, values });
            report(`${candidate.address} – DB1 прочитан (MotorState=${values.MotorState}, CmdStart=${values.CmdStart}, CmdStop=${values.CmdStop}).`);
          } else report(`${candidate.address} – значения DB1 не соответствуют проекту.`);
        } catch (err) { report(`${candidate.address} – ${err.message}`); }
      }
      report(`Поиск завершён. Подходящих адресов: ${matches.length}.`);
      emit({ found, matches, done: true });
    } catch (err) {
      console.error(`[Поиск ПЛК] Поиск прерван. ${err.message}`);
      emit({ error: err.message });
    }
    res.end();
    return;
  }
  if (req.method === 'POST' && requestUrl.pathname === '/api/configure') {
    let body = '';
    try {
      if (commandBusy) throw new Error('Дождитесь завершения команды двигателя');
      for await (const chunk of req) { body += chunk; if (body.length > 1024) throw new Error('Слишком большой запрос'); }
      const { host } = JSON.parse(body);
      if (net.isIP(host) !== 4) throw new Error('Введите корректный IPv4-адрес');
      const values = await discovery.readS7Tags(host);
      if (typeof values.MotorState !== 'number' || typeof values.CmdStart !== 'boolean' || typeof values.CmdStop !== 'boolean') throw new Error('Не удалось прочитать теги DB1');
      discovery.writeLocalConfig(host, process.env.WEB_PUBLIC_IP);
      const connected = await enqueueIo(async () => {
        if (plcConnected) await new Promise(resolve => plc.dropConnection(resolve));
        plcConnected = false;
        PLC_OPTIONS.host = host;
        return connectPlc();
      });
      sendJson(res, 200, { values, connected });
    } catch (err) { sendJson(res, 400, { error: err.message }); }
    return;
  }

  // Standalone read-only educational helper. Existing PLC API remains unchanged.
  if (req.method === 'GET' && requestUrl.pathname === '/student-helper.html') {
    fs.readFile(path.join(__dirname, '..', 'public', 'student-helper.html'), (err, html) => {
      if (err) return sendJson(res, 404, { error: 'Помощник студента недоступен' });
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' });
      res.end(html);
    });
    return;
  }

  if (req.method === 'GET' && requestUrl.pathname === '/') {
    fs.readFile(indexPath, (err, html) => {
      if (err) {
        res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('Не удалось загрузить интерфейс.');
        return;
      }
      res.writeHead(200, {
        'Content-Type': 'text/html; charset=utf-8',
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff'
      });
      res.end(html);
    });
    return;
  }

  if (req.method === 'GET' && requestUrl.pathname === '/api/status') {
    try {
      sendJson(res, 200, await readStatus());
    } catch (err) {
      sendJson(res, 503, { ok: false, connected: plcConnected, error: err.message });
    }
    return;
  }

  if (req.method === 'POST' && requestUrl.pathname === '/api/start') {
    await runCommand(res, startSequence);
    return;
  }

  if (req.method === 'POST' && requestUrl.pathname === '/api/stop') {
    await runCommand(res, stopSequence);
    return;
  }

  sendJson(res, 404, { ok: false, error: 'Not found' });
});

server.listen(WEB_PORT, WEB_HOST, () => {
  const displayHost = process.env.WEB_PUBLIC_IP || (WEB_HOST === '0.0.0.0' ? '127.0.0.1' : WEB_HOST);
  console.log(`Веб-панель доступна по адресу http://${displayHost}:${WEB_PORT}`);
  connectPlc();
});

function shutdown() {
  server.close();
  if (plcConnected) plc.dropConnection(() => process.exit(0));
  else process.exit(0);
}

process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
