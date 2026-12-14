'use strict';

const fs = require('fs');
const net = require('net');
const os = require('os');
const path = require('path');
const readline = require('readline');
const { execFileSync } = require('child_process');
const NodeS7 = require('../app/node_modules/nodes7');

const PROJECT_ROOT = path.join(__dirname, '..');
const PLC_PORT = 102;
const CONNECT_TIMEOUT_MS = 500;
const MAX_HOSTS_PER_SUBNET = 512;
const SCAN_CONCURRENCY = 48;
const TAGS = Object.freeze({
  CmdStart: 'DB1,X0.0',
  CmdStop: 'DB1,X0.1',
  MotorState: 'DB1,BYTE1'
});

function ipv4ToNumber(address) {
  const octets = address.split('.').map(Number);
  if (octets.length !== 4 || octets.some((part) => !Number.isInteger(part) || part < 0 || part > 255)) {
    return null;
  }
  return octets.reduce((value, octet) => (value * 256) + octet, 0);
}

function numberToIpv4(value) {
  return [24, 16, 8, 0].map((shift) => Math.floor(value / (2 ** shift)) % 256).join('.');
}

function prefixFromNetmask(netmask) {
  const value = ipv4ToNumber(netmask);
  if (value === null) return null;
  const bits = value.toString(2).padStart(32, '0');
  if (!/^1*0*$/.test(bits)) return null;
  return (bits.match(/1/g) || []).length;
}

function isPrivateIpv4(address) {
  const [first, second] = address.split('.').map(Number);
  return first === 10 ||
    (first === 172 && second >= 16 && second <= 31) ||
    (first === 192 && second === 168);
}

function getLocalAddresses() {
  const interfaces = os.networkInterfaces();
  const addresses = [];
  const skipped = [];
  const ranges = new Map();

  for (const [name, entries] of Object.entries(interfaces)) {
    for (const entry of entries || []) {
      const familyIsIpv4 = entry.family === 'IPv4' || entry.family === 4;
      if (!familyIsIpv4 || entry.internal || !isPrivateIpv4(entry.address)) continue;

      const prefix = prefixFromNetmask(entry.netmask);
      addresses.push({ name, address: entry.address, netmask: entry.netmask, prefix });
      if (prefix === null || prefix > 30) continue;

      const hostCount = (2 ** (32 - prefix)) - 2;
      if (hostCount > MAX_HOSTS_PER_SUBNET || hostCount < 1) {
        skipped.push(`${entry.address}/${prefix} (${hostCount} hosts)`);
        continue;
      }

      const mask = prefix === 0 ? 0 : (0xffffffff << (32 - prefix)) >>> 0;
      const addressNumber = ipv4ToNumber(entry.address);
      const network = (addressNumber & mask) >>> 0;
      const broadcast = (network | (~mask >>> 0)) >>> 0;
      const key = `${numberToIpv4(network)}/${prefix}`;

      if (!ranges.has(key)) {
        ranges.set(key, { key, network, broadcast, hostCount, interfaces: new Set() });
      }
      ranges.get(key).interfaces.add(name);
    }
  }

  return { addresses, ranges: [...ranges.values()], skipped };
}

function getDefaultRoute() {
  if (process.platform !== 'win32') return null;

  const command = [
    "$ErrorActionPreference = 'SilentlyContinue'",
    "$r = Get-NetRoute -DestinationPrefix '0.0.0.0/0' | Sort-Object RouteMetric, InterfaceMetric | Select-Object -First 1",
    "if ($null -ne $r) { $a = Get-NetIPAddress -InterfaceIndex $r.InterfaceIndex -AddressFamily IPv4 | Where-Object { $_.IPAddress -notlike '127.*' -and $_.IPAddress -notlike '169.254.*' } | Select-Object -First 1; if ($null -ne $a) { [pscustomobject]@{ ip = $a.IPAddress; interface = $r.InterfaceAlias; gateway = $r.NextHop } | ConvertTo-Json -Compress } }"
  ].join('; ');

  try {
    const output = execFileSync('powershell.exe', ['-NoProfile', '-Command', command], {
      encoding: 'utf8',
      timeout: 8000,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'ignore']
    });
    const jsonLine = output.split(/\r?\n/).find((line) => line.trim().startsWith('{'));
    return jsonLine ? JSON.parse(jsonLine) : null;
  } catch (_) {
    return null;
  }
}

function probeTcp(host, port) {
  return new Promise((resolve) => {
    const socket = new net.Socket();
    let finished = false;

    const finish = (isOpen) => {
      if (finished) return;
      finished = true;
      socket.destroy();
      resolve(isOpen);
    };

    socket.setTimeout(CONNECT_TIMEOUT_MS);
    socket.once('connect', () => finish(true));
    socket.once('timeout', () => finish(false));
    socket.once('error', () => finish(false));
    socket.connect(port, host);
  });
}

async function mapConcurrent(items, limit, worker) {
  const results = new Array(items.length);
  let nextIndex = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (true) {
      const index = nextIndex;
      nextIndex += 1;
      if (index >= items.length) return;
      results[index] = await worker(items[index]);
    }
  });
  await Promise.all(workers);
  return results;
}

function listCandidates(ranges) {
  const unique = new Map();
  for (const range of ranges) {
    for (let host = range.network + 1; host < range.broadcast; host += 1) {
      const address = numberToIpv4(host);
      if (!unique.has(address)) unique.set(address, { address, ranges: [] });
      unique.get(address).ranges.push(range.key);
    }
  }
  return [...unique.values()];
}

function ask(question) {
  if (!process.stdin.isTTY) return Promise.resolve(null);
  const prompt = readline.createInterface({ input: process.stdin, output: process.stdout });
  return new Promise((resolve) => prompt.question(question, (answer) => {
    prompt.close();
    resolve(answer.trim());
  }));
}

async function selectCandidate(candidates) {
  if (candidates.length === 1) return candidates[0];

  console.log('Найдено несколько устройств с открытым портом 102:');
  candidates.forEach((candidate, index) => {
    console.log(`  ${index + 1}. ${candidate.address} (${candidate.ranges.join(', ')})`);
  });

  const answer = await ask('Введите номер IP виртуальной машины из её ipconfig (Enter – отмена): ');
  if (!answer) return null;
  const index = Number(answer) - 1;
  return Number.isInteger(index) && index >= 0 && index < candidates.length
    ? candidates[index]
    : null;
}

function describeS7ConnectionError(error) {
  switch (error?.code) {
    case 'EUSERTIMEOUT':
    case 'ETIMEDOUT':
      return 'Истекло время ожидания ответа.';
    case 'ECONNREFUSED':
      return 'Устройство отклонило соединение.';
    case 'EHOSTUNREACH':
    case 'ENETUNREACH':
      return 'Устройство или сеть недоступны.';
    case 'ECONNRESET':
      return 'Устройство разорвало соединение.';
  }
  if (error === "Error - TCP connected, ISO didn't") {
    return 'Порт открыт, но устройство не ответило по ISO-on-TCP.';
  }
  const detail = error?.code || error?.message || (typeof error === 'string' ? error : '');
  return detail ? `Не удалось установить связь по S7 (${detail}).` : 'Не удалось установить связь по S7.';
}

async function readS7Tags(host) {
  const plc = new NodeS7({ silent: true });
  let connected = false;

  try {
    await new Promise((resolve, reject) => {
      plc.initiateConnection({ host, port: PLC_PORT, rack: 0, slot: 1 }, (err) => {
        if (err) reject(new Error(describeS7ConnectionError(err)));
        else {
          connected = true;
          resolve();
        }
      });
    });

    plc.setTranslationCB((tag) => TAGS[tag]);
    plc.addItems(Object.keys(TAGS));

    return await new Promise((resolve, reject) => {
      plc.readAllItems((bad, values) => {
        if (bad) reject(new Error('Не удалось прочитать DB1.'));
        else resolve(values);
      });
    });
  } finally {
    if (connected) await new Promise((resolve) => plc.dropConnection(resolve));
  }
}

function writeLocalConfig(host, webIp) {
  const configPath = path.join(PROJECT_ROOT, '.env.local');
  const values = {
    PLC_HOST: host,
    PLC_PORT: '102',
    PLC_RACK: '0',
    PLC_SLOT: '1',
    WEB_HOST: '0.0.0.0',
    WEB_PORT: '3000',
    MOTOR_STATE_DELTA: '30',
    STAR_DELTA_TIMEOUT_MS: '15000'
  };
  if (webIp) values.WEB_PUBLIC_IP = webIp;

  const replacementKeys = new Set(Object.keys(values));
  const existing = fs.existsSync(configPath) ? fs.readFileSync(configPath, 'utf8') : '';
  const keptLines = existing.split(/\r?\n/).filter((line) => {
    if (line.trim() === '# Created by diagnostics/discover-network.js') return false;
    const match = line.match(/^\s*([A-Z0-9_]+)\s*=/);
    return !match || !replacementKeys.has(match[1]);
  });
  const content = [
    '# Created by diagnostics/discover-network.js',
    ...keptLines.filter((line) => line.length > 0),
    ...Object.entries(values).map(([name, value]) => `${name}=${value}`),
    ''
  ].join('\r\n');

  fs.writeFileSync(configPath, content, 'utf8');
  return configPath;
}

async function main() {
  console.log('[1/5] Показываю IPv4-адреса этого компьютера.');
  const { addresses, ranges, skipped } = getLocalAddresses();
  if (addresses.length === 0) {
    console.error('Не найдено частных IPv4-адресов. Подключите компьютер к локальной сети и повторите запуск.');
    process.exitCode = 1;
    return;
  }

  addresses.forEach((entry) => console.log(`      ${entry.name}: ${entry.address}/${entry.prefix}`));
  const defaultRoute = getDefaultRoute();
  if (defaultRoute) {
    console.log(`      Основной маршрут: ${defaultRoute.interface}, шлюз ${defaultRoute.gateway}`);
    console.log(`      Адрес для веб-панели: http://${defaultRoute.ip}:3000`);
  } else {
    console.log('      Основной маршрут автоматически не определён. URL панели можно узнать через ipconfig.');
  }

  if (skipped.length > 0) {
    console.log(`      Пропущены слишком широкие подсети: ${skipped.join(', ')}`);
  }
  if (ranges.length === 0) {
    console.error('Не найдено локальных подсетей подходящего размера для поиска.');
    process.exitCode = 1;
    return;
  }

  console.log('[2/5] Буду проверять только TCP-порт 102 в локальных частных подсетях:');
  ranges.forEach((range) => console.log(`      ${range.key} (${[...range.interfaces].join(', ')})`));
  console.log('[3/5] Проверяю TCP-соединение. Это только сетевой опрос: команды ПЛК не записываются.');

  const targets = listCandidates(ranges);
  const found = (await mapConcurrent(targets, SCAN_CONCURRENCY, async (candidate) => {
    const open = await probeTcp(candidate.address, PLC_PORT);
    return open ? candidate : null;
  })).filter(Boolean);

  if (found.length === 0) {
    console.error('Устройств с открытым TCP-портом 102 не найдено. Конфигурацию не менял.');
    console.error('Проверьте, что NetToPLCSim запущен и VM доступна по сети.');
    process.exitCode = 1;
    return;
  }

  const selected = await selectCandidate(found);
  if (!selected) {
    console.log('Адрес не выбран. Файл .env.local не изменялся.');
    process.exitCode = 1;
    return;
  }

  console.log(`[4/5] Проверяю выбранный адрес ${selected.address}:102 через S7 и только читаю DB1.`);
  console.log('Убедитесь, что этот IP совпадает с адресом VM из ipconfig.');
  const confirmation = await ask('Чтобы проверить теги и сохранить адрес в .env.local, введите SAVE: ');
  if (confirmation !== 'SAVE') {
    console.log('Отменено. Файл .env.local не изменялся.');
    return;
  }

  const values = await readS7Tags(selected.address);
  if (typeof values.MotorState !== 'number' ||
      typeof values.CmdStart !== 'boolean' ||
      typeof values.CmdStop !== 'boolean') {
    throw new Error('S7-связь установлена, но значения DB1 имеют неожиданный формат. Конфигурация не сохранена.');
  }

  console.log(`      CmdStart=${values.CmdStart}, CmdStop=${values.CmdStop}, MotorState=${values.MotorState}`);
  const configPath = writeLocalConfig(selected.address, defaultRoute && defaultRoute.ip);
  console.log('[5/5] Проверка чтения прошла. Настройки сохранены в:');
  console.log(`      ${configPath}`);
  console.log('      Сервер и PLC-тесты будут загружать этот файл при следующем запуске.');
  console.log('      .env.local содержит адреса и параметры; PLC-команды скрипт не отправлял.');
}

if (require.main === module) main().catch((err) => {
  console.error('Диагностика остановлена:', err.message);
  process.exitCode = 1;
});

module.exports = { getLocalAddresses, listCandidates, mapConcurrent, probeTcp, describeS7ConnectionError, readS7Tags, writeLocalConfig };
