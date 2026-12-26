import {createHash, randomBytes, randomUUID} from 'node:crypto';
import {createSocket, type RemoteInfo} from 'node:dgram';
import type {DiscoveredCamera} from '../types.js';
import {
  CameraAuthenticationError,
  isCameraAuthenticationDiagnostic,
} from './camera-errors.js';

const WS_DISCOVERY_ADDRESS = '239.255.255.250';
const WS_DISCOVERY_PORT = 3702;

const PROBE = (messageId: string): string => `<?xml version="1.0" encoding="UTF-8"?>
<e:Envelope xmlns:e="http://www.w3.org/2003/05/soap-envelope"
 xmlns:w="http://schemas.xmlsoap.org/ws/2004/08/addressing"
 xmlns:d="http://schemas.xmlsoap.org/ws/2005/04/discovery"
 xmlns:dn="http://www.onvif.org/ver10/network/wsdl">
  <e:Header>
    <w:MessageID>uuid:${messageId}</w:MessageID>
    <w:To e:mustUnderstand="true">urn:schemas-xmlsoap-org:ws:2005:04:discovery</w:To>
    <w:Action e:mustUnderstand="true">http://schemas.xmlsoap.org/ws/2005/04/discovery/Probe</w:Action>
  </e:Header>
  <e:Body><d:Probe><d:Types>dn:NetworkVideoTransmitter</d:Types></d:Probe></e:Body>
</e:Envelope>`;

function xmlValues(xml: string, localName: string): string[] {
  const escaped = localName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const pattern = new RegExp(
    `<(?:[\\w.-]+:)?${escaped}(?:\\s[^>]*)?>([\\s\\S]*?)<\\/(?:[\\w.-]+:)?${escaped}>`,
    'giu',
  );
  return [...xml.matchAll(pattern)].map((match) => decodeXml(match[1] ?? '').trim());
}

function decodeXml(value: string): string {
  return value
    .replaceAll('&lt;', '<')
    .replaceAll('&gt;', '>')
    .replaceAll('&quot;', '"')
    .replaceAll('&apos;', "'")
    .replaceAll('&amp;', '&');
}

export function parseProbeMatches(xml: string, remote?: RemoteInfo): DiscoveredCamera[] {
  const matches = xml.match(
    /<(?:[\w.-]+:)?ProbeMatch(?:\s[^>]*)?>[\s\S]*?<\/(?:[\w.-]+:)?ProbeMatch>/giu,
  ) ?? [];
  return matches.map((match, index) => {
    const endpointReference =
      xmlValues(match, 'Address')[0] ??
      `urn:uuid:${remote?.address ?? 'unknown'}-${index}`;
    const xaddrs = xmlValues(match, 'XAddrs')
      .flatMap((value) => value.split(/\s+/u))
      .filter(Boolean);
    const scopes = xmlValues(match, 'Scopes')
      .flatMap((value) => value.split(/\s+/u))
      .filter(Boolean);
    return {endpointReference, xaddrs, scopes};
  });
}

export interface DiscoveryOptions {
  readonly timeoutMs?: number;
  readonly interfaceAddress?: string;
}

export async function discoverOnvif(
  options: DiscoveryOptions = {},
): Promise<DiscoveredCamera[]> {
  const timeoutMs = options.timeoutMs ?? 2500;
  if (!Number.isInteger(timeoutMs) || timeoutMs < 50 || timeoutMs > 30_000) {
    throw new Error('ONVIF discovery timeout must be between 50 and 30000 ms.');
  }

  const socket = createSocket({type: 'udp4', reuseAddr: true});
  const results = new Map<string, DiscoveredCamera>();
  const payload = Buffer.from(PROBE(randomUUID()), 'utf8');

  await new Promise<void>((resolve, reject) => {
    let finished = false;
    const finish = (error?: Error): void => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      socket.close();
      if (error) reject(error);
      else resolve();
    };
    const timer = setTimeout(() => finish(), timeoutMs);

    socket.on('error', (error) => finish(error));
    socket.on('message', (message, remote) => {
      for (const camera of parseProbeMatches(message.toString('utf8'), remote)) {
        const previous = results.get(camera.endpointReference);
        results.set(camera.endpointReference, {
          endpointReference: camera.endpointReference,
          xaddrs: [...new Set([...(previous?.xaddrs ?? []), ...camera.xaddrs])].sort(),
          scopes: [...new Set([...(previous?.scopes ?? []), ...camera.scopes])].sort(),
        });
      }
    });
    socket.bind(0, options.interfaceAddress, () => {
      socket.setMulticastTTL(2);
      socket.send(payload, WS_DISCOVERY_PORT, WS_DISCOVERY_ADDRESS, (error) => {
        if (error) finish(error);
      });
    });
  });

  return [...results.values()].sort((left, right) =>
    left.endpointReference.localeCompare(right.endpointReference),
  );
}

export interface OnvifCredentials {
  readonly username: string;
  readonly password: string;
}

export interface OnvifProfile {
  readonly token: string;
  readonly name: string;
  readonly encoding?: string;
  readonly width?: number;
  readonly height?: number;
  readonly profile: 'T' | 'S';
}

function securityHeader(credentials: OnvifCredentials): string {
  const nonce = randomBytes(20);
  const created = new Date().toISOString();
  const digest = createHash('sha1')
    .update(nonce)
    .update(created)
    .update(credentials.password)
    .digest('base64');
  return `<wsse:Security s:mustUnderstand="1"
 xmlns:wsse="http://docs.oasis-open.org/wss/2004/01/oasis-200401-wss-wssecurity-secext-1.0.xsd"
 xmlns:wsu="http://docs.oasis-open.org/wss/2004/01/oasis-200401-wss-wssecurity-utility-1.0.xsd">
 <wsse:UsernameToken>
  <wsse:Username>${escapeXml(credentials.username)}</wsse:Username>
  <wsse:Password Type="http://docs.oasis-open.org/wss/2004/01/oasis-200401-wss-username-token-profile-1.0#PasswordDigest">${digest}</wsse:Password>
  <wsse:Nonce EncodingType="http://docs.oasis-open.org/wss/2004/01/oasis-200401-wss-soap-message-security-1.0#Base64Binary">${nonce.toString('base64')}</wsse:Nonce>
  <wsu:Created>${created}</wsu:Created>
 </wsse:UsernameToken>
</wsse:Security>`;
}

function escapeXml(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&apos;');
}

async function soap(
  endpoint: string,
  action: string,
  body: string,
  credentials: OnvifCredentials,
  timeoutMilliseconds: number,
  signal?: AbortSignal,
): Promise<string> {
  const envelope = `<?xml version="1.0" encoding="UTF-8"?>
<s:Envelope xmlns:s="http://www.w3.org/2003/05/soap-envelope">
 <s:Header>${securityHeader(credentials)}</s:Header>
 <s:Body>${body}</s:Body>
</s:Envelope>`;
  const controller = new AbortController();
  const abort = () => controller.abort(signal?.reason);
  if (signal?.aborted) abort();
  else signal?.addEventListener('abort', abort, {once: true});
  const deadline = setTimeout(() => controller.abort(new Error('ONVIF request timed out.')), timeoutMilliseconds);
  try {
    const response = await fetch(endpoint, {
      method: 'POST',
      headers: {
        'content-type': `application/soap+xml; charset=utf-8; action="${action}"`,
      },
      body: envelope,
      signal: controller.signal,
    });
    const chunks: Uint8Array[] = [];
    let bytes = 0;
    if (response.body) {
      const reader = response.body.getReader();
      try {
        while (true) {
          const {done, value} = await reader.read();
          if (done) break;
          bytes += value.byteLength;
          if (bytes > 4 * 1024 * 1024) {
            controller.abort();
            throw new Error('ONVIF response exceeds the accepted size.');
          }
          chunks.push(value);
        }
      } finally {
        reader.releaseLock();
      }
    }
    const responseBody = Buffer.concat(chunks).toString('utf8');
    const failure = onvifResponseFailure(response.status, responseBody);
    if (!response.ok || failure) {
      throw failure ?? new Error(`ONVIF request failed with HTTP ${response.status}.`);
    }
    return responseBody;
  } finally {
    clearTimeout(deadline);
    signal?.removeEventListener('abort', abort);
  }
}

export function onvifResponseFailure(
  status: number,
  responseBody: string,
): Error | undefined {
  const fault = /<(?:[\w.-]+:)?Fault(?:\s|>)/iu.test(responseBody);
  if (status >= 200 && status < 300 && !fault) return undefined;
  const reason = xmlValues(responseBody, 'Text')[0] ?? `HTTP ${status}`;
  if (
    status === 401 ||
    status === 403 ||
    isCameraAuthenticationDiagnostic(reason)
  ) {
    return new CameraAuthenticationError();
  }
  return new Error(`ONVIF request failed: ${reason}`);
}

export class OnvifClient {
  readonly #deviceEndpoint: string;
  readonly #credentials: OnvifCredentials;
  readonly #requestTimeoutMilliseconds: number;

  constructor(deviceEndpoint: string, credentials: OnvifCredentials, options: {requestTimeoutMilliseconds?: number} = {}) {
    const url = new URL(deviceEndpoint);
    if (!['http:', 'https:'].includes(url.protocol)) {
      throw new Error('ONVIF endpoint must use HTTP or HTTPS.');
    }
    this.#deviceEndpoint = url.toString();
    this.#credentials = credentials;
    this.#requestTimeoutMilliseconds = options.requestTimeoutMilliseconds ?? 10_000;
    if (!Number.isSafeInteger(this.#requestTimeoutMilliseconds) || this.#requestTimeoutMilliseconds < 1 || this.#requestTimeoutMilliseconds > 2_147_483_647) {
      throw new Error('ONVIF request timeout is invalid.');
    }
  }

  async mediaEndpoints(signal?: AbortSignal): Promise<readonly string[]> {
    const response = await soap(
      this.#deviceEndpoint,
      'http://www.onvif.org/ver10/device/wsdl/GetCapabilities',
      '<tds:GetCapabilities xmlns:tds="http://www.onvif.org/ver10/device/wsdl"><tds:Category>Media</tds:Category></tds:GetCapabilities>',
      this.#credentials,
      this.#requestTimeoutMilliseconds,
      signal,
    );
    const addresses = xmlValues(response, 'XAddr')
      .filter((value) => /\/media/i.test(value));
    return [...new Set(addresses)];
  }

  async profiles(signal?: AbortSignal): Promise<readonly (OnvifProfile & {readonly mediaEndpoint: string})[]> {
    const endpoints = await this.mediaEndpoints(signal);
    let lastError: unknown;
    for (const endpoint of endpoints) {
      try {
        const response = await soap(
          endpoint,
          'http://www.onvif.org/ver20/media/wsdl/GetProfiles',
          '<tr2:GetProfiles xmlns:tr2="http://www.onvif.org/ver20/media/wsdl"/>',
          this.#credentials,
          this.#requestTimeoutMilliseconds,
          signal,
        );
        const parsed = parseProfiles(response, 'T');
        if (parsed.length > 0) return parsed.map((profile) => ({...profile, mediaEndpoint: endpoint}));
      } catch (error) {
        lastError = error;
      }
    }
    for (const endpoint of endpoints) {
      try {
        const response = await soap(
          endpoint,
          'http://www.onvif.org/ver10/media/wsdl/GetProfiles',
          '<trt:GetProfiles xmlns:trt="http://www.onvif.org/ver10/media/wsdl"/>',
          this.#credentials,
          this.#requestTimeoutMilliseconds,
          signal,
        );
        const parsed = parseProfiles(response, 'S');
        if (parsed.length > 0) return parsed.map((profile) => ({...profile, mediaEndpoint: endpoint}));
      } catch (error) {
        lastError = error;
      }
    }
    throw lastError instanceof Error
      ? lastError
      : new Error('Camera did not return an ONVIF Profile T or Profile S media profile.');
  }

  async streamUri(
    mediaEndpoint: string,
    profileToken: string,
    profile: 'T' | 'S',
    signal?: AbortSignal,
  ): Promise<string> {
    const namespace = profile === 'T'
      ? 'http://www.onvif.org/ver20/media/wsdl'
      : 'http://www.onvif.org/ver10/media/wsdl';
    const prefix = profile === 'T' ? 'tr2' : 'trt';
    const setup = profile === 'T'
      ? '<tr2:Protocol>RTSP</tr2:Protocol>'
      : '<trt:StreamSetup><tt:Stream>RTP-Unicast</tt:Stream><tt:Transport><tt:Protocol>RTSP</tt:Protocol></tt:Transport></trt:StreamSetup>';
    const response = await soap(
      mediaEndpoint,
      `${namespace}/GetStreamUri`,
      `<${prefix}:GetStreamUri xmlns:${prefix}="${namespace}" xmlns:tt="http://www.onvif.org/ver10/schema">${setup}<${prefix}:ProfileToken>${escapeXml(profileToken)}</${prefix}:ProfileToken></${prefix}:GetStreamUri>`,
      this.#credentials,
      this.#requestTimeoutMilliseconds,
      signal,
    );
    const uri = xmlValues(response, 'Uri')[0];
    if (!uri) throw new Error('ONVIF camera returned no RTSP stream URI.');
    return uri;
  }
}

export function parseProfiles(xml: string, profile: 'T' | 'S'): OnvifProfile[] {
  const elements = xml.match(
    /<(?:[\w.-]+:)?Profiles(?:\s[^>]*)?>[\s\S]*?<\/(?:[\w.-]+:)?Profiles>/giu,
  ) ?? [];
  return elements.flatMap((element) => {
    const token = /\btoken\s*=\s*["']([^"']+)["']/iu.exec(element)?.[1];
    if (!token) return [];
    const resolution = /<(?:[\w.-]+:)?Resolution(?:\s[^>]*)?>([\s\S]*?)<\/(?:[\w.-]+:)?Resolution>/iu.exec(element)?.[1] ?? '';
    const encoding = xmlValues(element, 'Encoding')[0];
    const width = Number(xmlValues(resolution, 'Width')[0]) || undefined;
    const height = Number(xmlValues(resolution, 'Height')[0]) || undefined;
    return [{
      token: decodeXml(token),
      name: xmlValues(element, 'Name')[0] ?? token,
      ...(encoding ? {encoding} : {}),
      ...(width ? {width} : {}),
      ...(height ? {height} : {}),
      profile,
    } satisfies OnvifProfile];
  });
}
