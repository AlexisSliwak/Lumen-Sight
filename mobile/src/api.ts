import {parseAccount, personalExport, type AccountOverview} from '../../shared/account';
import {fromWire} from '../../shared/wire';
import {coordinatorEndpoint, object, string, Serial, list, type Json} from './validation';
import {parseHome, parseRuntime} from './models';
import {platform, encode, decode, utf8, type Credentials} from './platform';
import {Buffer} from 'buffer';
const remedies: Readonly<Record<string, string>> = {
  account_changed: 'Your properties changed. Refresh account details and review them again.',
  owner_required: 'Release paired controllers or arrange another Owner before deleting your account.',
  confirmation_failed: 'Check your email, password and authenticator or recovery code.',
  export_changed: 'Activity changed. Refresh the account and start a new export.',
  session_missing: 'This session is unavailable. Refresh your active sessions.',
  invalid_invitation: 'Request a new invitation for this account email.',
  invitation_removed: 'The invitation has been removed. Review your household before inviting again.',
  shadow_review_required: 'Choose Shadow and wait for the controller to confirm it.',
  edge_lease_inactive: 'Check the paired controller and refresh its connection.',
  inactive_edge_lease: 'Refresh the controller lease before retrying.',
  schema_v3_world_required: 'Publish a current property model in the desktop editor.',
  property_boundary_unconfirmed: 'Confirm the property boundary in the editor.',
  section_confirmation_incomplete: 'Confirm each section in the editor.',
  zone_section_unconfirmed: 'Confirm the section containing this zone.',
  camera_binding_ambiguous: 'Give each camera a unique model binding.',
  camera_calibration_pending: 'Check Cameras for the pending calibration receipt.',
  camera_calibration_incomplete: 'Bind and calibrate every authored camera on the desktop.',
  camera_credentials_unavailable: 'Reconnect the camera on the desktop and repeat its calibration.',
  eye_calibration_required: 'Survey vertical markers in Cameras to calibrate eye height.',
  inferred_section_portal_coverage_incomplete: 'Confirm each inferred section’s portals and covering cameras.',
  managed_fixture_unavailable: 'Restore Home Assistant connectivity and check reported state.',
  managed_fixture_not_selected: 'Select the Home Assistant fixture in desktop Lights.',
  managed_light_unassigned: 'Assign confirmed zones in Lights.',
  fixture_binding_ambiguous: 'Give each fixture a unique Home Assistant binding.',
  authored_fixture_missing: 'Add the selected fixture to the property model.',
  fixture_binding_mismatch: 'Match the fixture binding to its Home Assistant entity.',
  authored_fixture_unmanaged: 'Confirm management on the fixture in the property model.',
  fixture_zone_mapping_mismatch: 'Match assignments in Lights and the property model.',
  authored_zone_missing: 'Add the assigned zone to the property model.',
  authored_zone_unconfirmed: 'Confirm each assigned zone in the editor.',
  revision_conflict: 'Refresh this property and review the current configuration.',
  shadow_required: 'Switch to Shadow and wait for the controller before editing.',
  invalid_mobile_pairing: 'Ask an Owner for a new Pair a phone code.',
  invalid_mobile_proof: 'The phone claim expired. Request a new code and verify the fingerprint.',
  pairing_unavailable: 'Check that the local controller supports phone pairing.',
  capture_expired: 'This pass expired on the controller. Start a new pass.',
  capture_gap: 'The controller is missing earlier frames. Retry or start a new pass.',
  capture_empty: 'No complete frames were recorded. Start another pass.',
  capture_cancelled: 'This pass was cancelled on the controller.',
  world_outbox_full: 'Restore coordinator synchronization before publishing another map.',
};

// Never render a raw error body. It may contain local addresses, credentials
// or arbitrary text sent by a server outside the operator’s control.
function remedy(code: unknown): string | undefined {
  return typeof code === 'string' && Object.hasOwn(remedies, code) ? remedies[code] : undefined;
}
function fallback(status: number): string {
  if (status === 401) return 'Sign in again to continue.';
  if (status === 403) return 'Check your access to this property with its Owner.';
  if (status === 409) return 'Refresh this property and review changes before retrying.';
  if (status >= 500) return 'The service is temporarily unavailable. Retry when it returns.';
  return `Request failed (${status}).`;
}
export class ApiError extends Error {
  constructor(readonly status: number, message = fallback(status), readonly code?: string) {
    super(message);
  }
  static response(status: number, body: string): ApiError {
    try {
      const envelope = object(JSON.parse(body) as unknown);
      const error = object(envelope.error);
      const details = error.details === undefined ? error : object(error.details);
      const code = error.code;
      if (code === 'activation_not_ready' || code === 'invalid_light_topology') {
        const actions = new Set(list(details.blockers).slice(0, 24).map(remedy).filter(Boolean));
        return new ApiError(status, actions.size
          ? [...actions].join('\n')
          : 'Review this property’s readiness in the desktop app.', code);
      }
      const action = remedy(code);
      if (action && typeof code === 'string') return new ApiError(status, action, code);
    } catch {
      // Preserve the status for retry and refresh even for non-JSON replies.
    }
    return new ApiError(status);
  }
}
export interface RequestOptions {
  method?: string;
  headers?: Record<string, string>;
  body?: string | Uint8Array;
  signal?: AbortSignal;
  timeout?: number;
}
export interface HttpResponse {
  ok: boolean;
  status: number;
  text(): Promise<string>;
}
export type Requester = (
  url: string,
  init: RequestOptions,
) => Promise<HttpResponse>;
export const nativeRequest: Requester = async (url, init) => {
  const value = object(
    await platform.invoke('http.request', {
      url,
      method: init.method ?? 'GET',
      headers: init.headers ?? {},
      body:
        init.body === undefined
          ? null
          : encode(typeof init.body === 'string' ? utf8(init.body) : init.body),
      timeout_ms: init.timeout ?? 30_000,
      maximum_response_bytes: 8 * 1024 * 1024,
    }),
  );
  const status = value.status;
  if (
    typeof status !== 'number' ||
    !Number.isInteger(status) ||
    status < 100 ||
    status > 599
  )
    throw new Error('Invalid HTTP status.');
  const body = Buffer.from(decode(value.body)).toString('utf8');
  return {ok: status >= 200 && status < 300, status, text: async () => body};
};
export async function request(
  url: string,
  init: RequestOptions,
  fetcher: Requester = nativeRequest,
  timeout = 30_000,
): Promise<Json> {
  const abort = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      abort.abort();
      reject(new Error('Request timed out.'));
    }, timeout);
  });
  try {
    return await Promise.race([
      deadline,
      (async () => {
        const response = await fetcher(url, {
          ...init,
          signal: abort.signal,
          timeout,
        });
        const body = await response.text();
        if (body.length > 8 * 1024 * 1024)
          throw new Error('Response exceeds the mobile limit.');
        if (!response.ok) throw ApiError.response(response.status, body);
        return body ? object(JSON.parse(body) as unknown) : {};
      })(),
    ]);
  } finally {
    clearTimeout(timer);
  }
}
export class Api {
  readonly origin: string;
  private generation = 0;
  private changes = new Serial();
  private refreshing?: Promise<void>;
  constructor(
    origin: string,
    readonly credentials: Credentials,
    private id: () => Promise<string>,
    private fetcher: Requester = nativeRequest,
  ) {
    this.origin = coordinatorEndpoint(origin);
  }
  async restore(): Promise<boolean> {
    return (
      (await this.credentials.read('lumen_session_endpoint')) === this.origin &&
      !!(
        (await this.credentials.read('lumen_access_token')) ||
        (await this.credentials.read('lumen_refresh_token'))
      )
    );
  }
  private async store(value: Json, generation: number): Promise<void> {
    const access = string(value.access_token),
      refresh = string(value.refresh_token);
    await this.changes.run(async () => {
      if (generation !== this.generation)
        throw new Error('Sign-in was cancelled.');
      await this.credentials.delete('lumen_session_endpoint');
      await this.credentials.write('lumen_access_token', access);
      await this.credentials.write('lumen_refresh_token', refresh);
      await this.credentials.write('lumen_session_endpoint', this.origin);
    });
  }
  async login(email: string, password: string): Promise<string | null> {
    const generation = ++this.generation;
    const value = await this.publicRequest('/api/v2/auth/login', {
      email: email.trim(),
      password,
    });
    if (generation !== this.generation)
      throw new Error('Sign-in was cancelled.');
    if (value.totp_challenge_id) return string(value.totp_challenge_id);
    await this.store(value, generation);
    return null;
  }
  async totp(challenge: string, code: string): Promise<void> {
    const generation = ++this.generation;
    await this.store(
      await this.publicRequest('/api/v2/auth/totp', {
        client: 'mobile',
        challenge_id: challenge,
        code: code.trim(),
      }),
      generation,
    );
  }
  private publicRequest(path: string, body: Json): Promise<Json> {
    return request(
      this.origin + path,
      {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-lumen-api-version': '2',
        },
        body: JSON.stringify(body),
      },
      this.fetcher,
    );
  }
  async token(force = false, failed?: string): Promise<string> {
    if (!(await this.restore())) throw new ApiError(401);
    const generation = this.generation;
    let token = await this.credentials.read('lumen_access_token');
    if ((force && (!failed || failed === token)) || !token) {
      this.refreshing ??= this.refresh(generation).finally(() => {
        this.refreshing = undefined;
      });
      await this.refreshing;
      token = await this.credentials.read('lumen_access_token');
    }
    if (generation !== this.generation) throw new ApiError(401);
    return string(token);
  }
  private async refresh(generation: number): Promise<void> {
    const refresh = string(await this.credentials.read('lumen_refresh_token'));
    await this.store(
      await this.publicRequest('/api/v2/auth/refresh', {
        refresh_token: refresh,
      }),
      generation,
    );
  }
  async call(
    method: string,
    path: string,
    home?: string,
    body?: Json,
  ): Promise<Json> {
    const generation = this.generation,
      key = method === 'GET' ? undefined : await this.id();
    let token = await this.token();
    for (let attempt = 0; ; attempt++) {
      if (generation !== this.generation) throw new ApiError(401);
      try {
        return await request(
          this.origin + path,
          {
            method,
            headers: {
              authorization: `Bearer ${token}`,
              'content-type': 'application/json',
              'x-lumen-api-version': '2',
              ...(home ? {'x-lumen-home-id': home} : {}),
              ...(key ? {'idempotency-key': key} : {}),
            },
            ...(body ? {body: JSON.stringify(body)} : {}),
          },
          this.fetcher,
        );
      } catch (error) {
        if (!(error instanceof ApiError) || error.status !== 401 || error.code === 'invalid_invitation' || attempt > 0)
          throw error;
        token = await this.token(true, token);
      }
    }
  }
  async account(): Promise<AccountOverview> {
    return parseAccount(fromWire(await this.call('GET', '/api/v2/auth/account')));
  }
  async exportAccount(reviewed: AccountOverview): Promise<string> {
    const generation = this.generation;
    const account = await this.account();
    if (generation !== this.generation) throw new ApiError(401);
    if (account.id !== reviewed.id || account.review !== reviewed.review)
      throw new Error('Your account changed. Refresh it before exporting again.');
    return personalExport(account, async path => {
      if (generation !== this.generation) throw new ApiError(401);
      const page = await this.call('GET', '/api/v2' + path);
      if (generation !== this.generation) throw new ApiError(401);
      return fromWire(page);
    });
  }
  async revokeSession(id: string): Promise<void> {
    const result = await this.call('POST', '/api/v2/auth/sessions/revoke', undefined, {session_id: id});
    if (result.revoked !== true) throw new Error('Sign-out was not confirmed. Refresh active sessions.');
  }
  async inviteOwner(householdId: string, email: string): Promise<string> {
    const reply = await this.call('POST', '/api/v2/households/' + encodeURIComponent(householdId) + '/invitations',
      undefined, {email: email.trim(), role: 'owner'});
    return string(reply.invitation_code);
  }
  async acceptInvitation(code: string): Promise<void> {
    const result = await this.call('POST', '/api/v2/invitations/accept', undefined,
      {invitation_code: code.trim(), accept_ownership: true});
    string(result.household_id);
  }
  async deleteAccount(review: string, email: string, password: string, code: string): Promise<void> {
    const result = await this.call('POST', '/api/v2/auth/account/delete', undefined,
      {review, email: email.trim(), password, code: code.trim()});
    if (result.deleted !== true) throw new Error('Deletion was not confirmed. Refresh your account before retrying.');
  }
  // False means remote revocation is unconfirmed; rejection means local cleanup failed.
  async logout(alreadyRevoked = false): Promise<boolean> {
    ++this.generation;
    let remoteConfirmed = true;
    try {
      if (!alreadyRevoked && await this.restore())
        await this.call('POST', '/api/v2/auth/logout');
    } catch {
      remoteConfirmed = false;
    } finally {
      ++this.generation;
      await this.changes.run(async () => {
        let failed = false;
        for (const key of [
          'lumen_session_endpoint',
          'lumen_access_token',
          'lumen_refresh_token',
          'lumen_selected_home_id',
        ]) {
          try {
            await this.credentials.delete(key);
          } catch {
            failed = true;
          }
        }
        if (failed)
          throw new Error('Account credentials could not be fully removed.');
      });
    }
    return remoteConfirmed;
  }
  async homes() {
    const v = await this.call('GET', '/api/v2/homes');
    return list(v.homes ?? v.items).map(parseHome);
  }
  async runtime(home: string) {
    const v = parseRuntime(
      await this.call(
        'GET',
        `/api/v2/homes/${encodeURIComponent(home)}/runtime`,
        home,
      ),
    );
    if (v.homeId !== home)
      throw new Error('Runtime belongs to another property.');
    return v;
  }
  mutation(
    home: string,
    method: string,
    suffix: string,
    body: Json,
  ): Promise<Json> {
    return this.call(
      method,
      `/api/v2/homes/${encodeURIComponent(home)}/${suffix}`,
      home,
      body,
    );
  }
}
