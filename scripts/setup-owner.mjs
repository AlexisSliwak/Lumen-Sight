#!/usr/bin/env node

import {stdin, stdout} from 'node:process';
import {createInterface} from 'node:readline/promises';

const help = `Usage: pnpm run owner:setup

Interactively creates the first local Owner and verifies mandatory TOTP.
Set LUMEN_CONTROL_URL to select the control plane; the local default is
http://127.0.0.1:8787. Passwords and TOTP codes are read from the terminal,
never from command-line arguments.`;

if (process.argv.includes('--help') || process.argv.includes('-h')) {
  stdout.write(`${help}\n`);
  process.exit(0);
}

if (!stdin.isTTY || !stdout.isTTY) {
  throw new Error('Owner setup requires an interactive terminal.');
}

const endpoint = new URL(
  process.env.LUMEN_CONTROL_URL ?? 'http://127.0.0.1:8787',
);
if (endpoint.username || endpoint.password || endpoint.search || endpoint.hash) {
  throw new Error('LUMEN_CONTROL_URL must not contain credentials, a query, or a fragment.');
}
endpoint.pathname = endpoint.pathname.replace(/\/+$/u, '') + '/';
const loopback =
  endpoint.hostname === '127.0.0.1' ||
  endpoint.hostname === '::1' ||
  endpoint.hostname === '[::1]' ||
  endpoint.hostname === 'localhost';
if (endpoint.protocol !== 'https:' && !(endpoint.protocol === 'http:' && loopback)) {
  throw new Error(
    'LUMEN_CONTROL_URL must use HTTPS, except for the local loopback development control plane.',
  );
}

async function ask(label) {
  const prompt = createInterface({input: stdin, output: stdout});
  try {
    return (await prompt.question(label)).trim();
  } finally {
    prompt.close();
  }
}

async function askSecret(label) {
  stdout.write(label);
  const previousRawMode = Boolean(stdin.isRaw);
  stdin.setRawMode(true);
  stdin.resume();
  stdin.setEncoding('utf8');
  return new Promise((resolve, reject) => {
    let value = '';
    const finish = () => {
      stdin.off('data', onData);
      stdin.setRawMode(previousRawMode);
      stdin.pause();
      stdout.write('\n');
    };
    const onData = (chunk) => {
      for (const character of chunk) {
        if (character === '\u0003') {
          finish();
          reject(new Error('Owner setup cancelled.'));
          return;
        }
        if (character === '\r' || character === '\n') {
          finish();
          resolve(value);
          return;
        }
        if (character === '\u007f' || character === '\b') {
          value = value.slice(0, -1);
        } else if (character >= ' ') {
          value += character;
        }
      }
    };
    stdin.on('data', onData);
  });
}

async function request(path, body) {
  const response = await fetch(new URL(`api/v2${path}`, endpoint), {
    method: 'POST',
    redirect: 'error',
    headers: {'content-type': 'application/json'},
    body: JSON.stringify(body),
  });
  const payload = await response.json().catch(() => ({}));
  if (!response.ok) {
    const message = payload?.error?.message ?? `Request failed with HTTP ${response.status}.`;
    throw new Error(message);
  }
  return payload;
}

async function main() {
  stdout.write(`\nLumenSight first Owner · ${endpoint.href.replace(/\/$/u, '')}\n\n`);
  const email = await ask('Owner email: ');
  const householdName = await ask('Household name: ');
  const password = await askSecret('Password (12+ characters, hidden): ');
  if (!email || !householdName || password.length < 12) {
    throw new Error('Email, household name, and a password of at least 12 characters are required.');
  }

  const registration = await request('/auth/register', {
    email,
    password,
    household_name: householdName,
  });
  stdout.write('\nAdd this account to your authenticator before continuing.\n');
  stdout.write(`TOTP secret: ${registration.totp_secret}\n`);
  stdout.write(`Authenticator URI: ${registration.otpauth_uri}\n\n`);
  stdout.write('Save these single-use recovery codes offline now:\n');
  for (const code of registration.recovery_codes) stdout.write(`  ${code}\n`);

  for (;;) {
    const code = await askSecret('\nCurrent six-digit authenticator code (hidden): ');
    try {
      await request('/auth/totp/verify', {email, password, code});
      break;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      stdout.write(`Verification failed: ${message}\nTry a fresh code or press Ctrl+C to cancel.\n`);
    }
  }
  stdout.write('\nOwner created and TOTP verified. Open LumenSight Editor and choose Sign in.\n');
}

main().catch((error) => {
  process.stderr.write(`lumen owner setup: ${error instanceof Error ? error.message : String(error)}\n`);
  process.exitCode = 1;
});
