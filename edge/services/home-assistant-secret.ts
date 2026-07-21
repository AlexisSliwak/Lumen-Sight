import {readFile, stat} from 'node:fs/promises';
import type {SecretStore} from './secret-store.js';

const secretReference = 'home-assistant-connection';

export interface StoredHomeAssistantConfiguration {
  readonly baseUrl: string;
  readonly accessToken: string;
}

export async function loadHomeAssistantConfiguration(options: {
  readonly secrets: SecretStore;
  readonly baseUrl?: string;
  readonly accessTokenFile?: string;
}): Promise<StoredHomeAssistantConfiguration | undefined> {
  let token: string | undefined;
  if (options.accessTokenFile) {
    const details = await stat(options.accessTokenFile);
    if (!details.isFile() || details.size <= 0 || details.size > 64 * 1024) {
      throw new Error('Home Assistant token file is invalid.');
    }
    token = (await readFile(options.accessTokenFile, 'utf8')).trim();
  }
  if (options.baseUrl || token) {
    if (!options.baseUrl || !token) {
      throw new Error(
        'Home Assistant URL and token bootstrap must be configured together.',
      );
    }
    const value = validateHomeAssistantConfiguration({
      baseUrl: options.baseUrl,
      accessToken: token,
    });
    await saveHomeAssistantConfiguration(options.secrets, value);
    return value;
  }
  try {
    return validateHomeAssistantConfiguration(
      JSON.parse(
        await options.secrets.get(secretReference),
      ) as StoredHomeAssistantConfiguration,
    );
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
}

export async function saveHomeAssistantConfiguration(
  secrets: SecretStore,
  value: StoredHomeAssistantConfiguration,
): Promise<StoredHomeAssistantConfiguration> {
  const validated = validateHomeAssistantConfiguration(value);
  await secrets.set(secretReference, JSON.stringify(validated));
  return validated;
}

export function validateHomeAssistantConfiguration(
  value: StoredHomeAssistantConfiguration,
): StoredHomeAssistantConfiguration {
  if (
    typeof value.baseUrl !== 'string' ||
    typeof value.accessToken !== 'string' ||
    value.accessToken.length < 16 ||
    value.accessToken.length > 16 * 1024 ||
    /[\r\n\0]/u.test(value.accessToken)
  ) {
    throw new Error('Stored Home Assistant configuration is invalid.');
  }
  let url: URL;
  try {
    url = new URL(value.baseUrl);
  } catch {
    throw new Error('Home Assistant URL must be a valid HTTP or HTTPS URL.');
  }
  if (
    !['http:', 'https:'].includes(url.protocol) ||
    url.username ||
    url.password ||
    url.search ||
    url.hash
  ) {
    throw new Error(
      'Home Assistant URL must be credential-free HTTP or HTTPS.',
    );
  }
  return {
    baseUrl: url.toString(),
    accessToken: value.accessToken,
  };
}
