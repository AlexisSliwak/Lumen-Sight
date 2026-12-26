#!/usr/bin/env node

import {stdin, stdout} from 'node:process';
import {createInterface} from 'node:readline/promises';

const help = `Usage: pnpm run owner:setup [--restart-enrollment]

Interactively creates the first local Owner and verifies mandatory TOTP.
Use --restart-enrollment with the original password if you lost the setup key
before verification. Confirm replacement of the old key and recovery codes.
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
    signal: AbortSignal.timeout(30_000),
    headers: {'content-type': 'application/json'},
    body: JSON.stringify(body),
  }).catch(() => {
    if (path === '/auth/totp/verify') {
      throw new Error('Verification could not be confirmed. Check your connection, then try signing in before restarting setup.');
    }
    throw new Error('Setup fetch failed. Check the coordinator. If the setup key never arrived, use pnpm run owner:setup --restart-enrollment.');
  });
  const payload = await response.json().catch(() => ({}));
  if (response.ok) return payload ?? {};
  if (response.status === 401 && path === '/auth/totp/verify') return null;
  if (response.status === 409 && payload?.error?.code === 'email_exists') {
    throw new Error('Email already in use. Sign in or finish enrollment. For a lost key before verification, use pnpm run owner:setup --restart-enrollment.');
  }
  if (response.status === 401) throw new Error('Check the original email and password. Already verified? Sign in.');
  if (response.status === 429) throw new Error('Too many attempts. Try again in a minute.');
  throw new Error(`Setup request failed with HTTP ${response.status}. Check the coordinator and try again.`);
}

async function main() {
  stdout.write(`\nLumenSight first Owner · ${endpoint.href.replace(/\/$/u, '')}\n\n`);
  const restart = process.argv.includes('--restart-enrollment');
  const email = await ask('Owner email: ');
  if (restart && await ask('Replace the setup key and all recovery codes for this unfinished account? Type REPLACE to continue: ') !== 'REPLACE') {
    throw new Error('Owner setup cancelled.');
  }
  const householdName = restart ? undefined : await ask('Household name: ');
  const password = await askSecret('Password (12+ characters, hidden): ');
  if (!email || (!restart && !householdName) || password.length < 12) {
    throw new Error('Enter an email, a password of at least 12 characters and, for a new account, a household name.');
  }

  const registration = restart ? await request('/auth/totp/restart', {email, password})
    : await request('/auth/register', {email, password, household_name: householdName});
  if (typeof registration?.totp_secret !== 'string' || !/^[A-Z2-7]{32}$/u.test(registration.totp_secret) ||
      !Array.isArray(registration.recovery_codes) || registration.recovery_codes.length !== 8 ||
      !registration.recovery_codes.every(code => typeof code === 'string' && /^(?:[A-F0-9]{5}-){3}[A-F0-9]{5}$/u.test(code)) ||
      new Set(registration.recovery_codes).size !== registration.recovery_codes.length) {
    throw new Error('Setup details were incomplete. Use pnpm run owner:setup --restart-enrollment.');
  }
  stdout.write('\nAdd this account to your authenticator before continuing.\n');
  stdout.write(`TOTP secret: ${registration.totp_secret}\n`);
  stdout.write(`Authenticator URI: otpauth://totp/LumenSight:${encodeURIComponent(email.toLowerCase())}?secret=${registration.totp_secret}&issuer=LumenSight\n\n`);
  stdout.write('Save these single-use recovery codes offline now:\n');
  for (const code of registration.recovery_codes) stdout.write(`  ${code}\n`);

  for (;;) {
    const code = await askSecret('\nCurrent six-digit authenticator code (hidden): ');
    const confirmation = await request('/auth/totp/verify', {email, password, code, issue_session: false});
    if (confirmation?.verified === true) break;
    if (confirmation !== null) throw new Error('Verification was not confirmed. Check sign-in in Studio before restarting setup.');
    stdout.write('Verification failed. Try a fresh code or press Ctrl+C to cancel.\n');
  }
  stdout.write(restart ? '\nOwner setup replaced and TOTP verified.' : '\nOwner created and TOTP verified.');
  stdout.write(' Open LumenSight Editor and choose Sign in.\n');
}

main().catch((error) => {
  process.stderr.write(`lumen owner setup: ${error instanceof Error ? error.message : String(error)}\n`);
  process.exitCode = 1;
});
