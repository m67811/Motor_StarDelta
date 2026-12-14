'use strict';

const fs = require('fs');
const path = require('path');

const envFile = path.join(__dirname, '..', '.env.local');

if (fs.existsSync(envFile)) {
  const contents = fs.readFileSync(envFile, 'utf8');
  for (const rawLine of contents.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;

    const separator = line.indexOf('=');
    if (separator < 1) continue;

    const name = line.slice(0, separator).trim();
    const value = line.slice(separator + 1).trim();
    if (name && process.env[name] === undefined) process.env[name] = value;
  }
}

module.exports = { envFile };
