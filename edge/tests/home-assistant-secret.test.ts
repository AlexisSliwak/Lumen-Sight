import assert from 'node:assert/strict';
import {mkdtempSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import {
  loadHomeAssistantConfiguration,
} from '../services/home-assistant-secret.js';
import {SecretStore} from '../services/secret-store.js';

test('Home Assistant bootstrap is imported into the encrypted edge secret store', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'lumen-ha-secret-'));
  const secrets = new SecretStore(
    join(directory, 'secrets'),
    Buffer.alloc(32, 5).toString('base64'),
  );
  try {
    const tokenFile = join(directory, 'ha-token');
    writeFileSync(tokenFile, 'long-lived-home-assistant-token\n', {
      mode: 0o600,
    });
    const imported = await loadHomeAssistantConfiguration({
      secrets,
      baseUrl: 'http://homeassistant.local:8123',
      accessTokenFile: tokenFile,
    });
    assert.deepEqual(imported, {
      baseUrl: 'http://homeassistant.local:8123/',
      accessToken: 'long-lived-home-assistant-token',
    });
    assert.deepEqual(
      await loadHomeAssistantConfiguration({secrets}),
      imported,
    );
    await assert.rejects(
      loadHomeAssistantConfiguration({
        secrets,
        baseUrl: 'http://user:password@homeassistant.local:8123',
        accessTokenFile: tokenFile,
      }),
      /credential-free/u,
    );
  } finally {
    rmSync(directory, {recursive: true, force: true});
  }
});
