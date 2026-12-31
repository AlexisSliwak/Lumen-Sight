import {
  parseAccount, parseAuthenticatorReplaced, parseAuthenticatorReplacement, parseAuthenticatorReplacementStatus,
  parseAcceptedInvitation, parseHouseholdAccess, parseInvitationWithdrawn, parseIssuedInvitation, parseMemberRemoved,
  personalExport, type AccountOverview, type AuthenticatorReplacement, type HouseholdAccess,
  type AccountHousehold, type AcceptedInvitation, type IssuedInvitation,
} from '../../shared/account';
import {parseOccupancyReceipt} from '../../shared/occupancy';
import {matchesLightMode} from '../../shared/light-overrides';
import {confirmRetiredSelection} from '../../shared/light-selection';
import {activationExamples} from '../../shared/activation';
import {fromWire} from '../../shared/wire';
import {boolean, coordinatorEndpoint, integer, object, string, Serial, list, type Json} from './validation';
import {parseHome, parseRuntime} from './models';
import {platform, encode, checkedBase64, hash, utf8, type EncodedChunk, type Credentials, type Platform} from './platform';
import {Buffer} from 'buffer';
const remedies: Readonly<Record<string, string>> = {
  invalid_credentials: 'Check your email and password, then try again.',
  invalid_totp_challenge: 'This sign-in request expired. Enter your password again.',
  rate_limited: 'Too many attempts. Wait a moment before trying again.',
  session_revoked: 'This session has ended. Sign in again.',
  invalid_refresh_token: 'Your sign-in has expired. Sign in again.',
  account_disabled: 'This account is unavailable. Contact your coordinator administrator.',
  unauthorized: 'Authorization failed. Check your sign-in or local pairing.',
  mobile_scope_denied: 'Pair this phone with the selected property before mapping.',
  forbidden: 'Check your access to this property with its Owner.',
  home_not_found: 'This property is no longer available. Refresh your properties.',
  account_changed: 'Your properties changed. Refresh account details and review them again.',
  owner_required: 'Release paired controllers or arrange another Owner before deleting your account.',
  confirmation_failed: 'Check your email, password and authenticator or recovery code.',
  invalid_new_totp: 'Enter a fresh six-digit code from the new authenticator.',
  replacement_changed: 'This setup expired or changed. Prepare a new authenticator and save its new codes.',
  export_changed: 'Activity changed. Refresh the account and start a new export.',
  session_missing: 'This session is unavailable. Refresh your active sessions.',
  invalid_invitation: 'Request a new invitation for this account email.',
  invitation_removed: 'The invitation was used, removed or expired. Check household access before requesting a new code.',
  household_changed: 'The household changed. Refresh access and review the current members and invitations.',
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
  commands_pending: 'Wait for pending controller commands to finish, then refresh.',
  corrections_pending: 'Wait for the controller to process pending count corrections.',
  light_in_use: 'Resume Auto, turn off management and clear zone assignments in Studio before retiring this light.',
  light_referenced: 'Remove the old fixture and its zone mappings in the editor, then publish the layout before retiring this light.',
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
export class UnconfirmedChange extends Error {
  constructor() { super('Could not confirm this change. Refresh the property before retrying the same request.'); }
}
export class ReceiptCleanupError extends Error {
  constructor(message: string, readonly correctionId?: string) { super(message); }
}

export class ApiError extends Error {
  constructor(readonly status: number, message = fallback(status), readonly code?: string) {
    super(message);
  }
  get sessionRejected(): boolean {
    return this.status === 401 && (this.code === 'session_revoked' ||
      this.code === 'account_disabled' || this.code === 'invalid_refresh_token');
  }
  get propertyRejected(): boolean {
    return (this.status === 403 && this.code === 'forbidden') ||
      (this.status === 404 && this.code === 'home_not_found');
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
function replacementError(error: ApiError): ApiError {
  if (error.status === 401 && !error.sessionRejected)
    return new ApiError(401, 'Use Refresh account to renew your sign-in. Then prepare a new authenticator.', error.code);
  if (error.code === 'confirmation_failed')
    return new ApiError(error.status, 'Check your password and current authenticator or unused old recovery code.', error.code);
  return error;
}
export interface RequestOptions {
  method?: string;
  headers?: Record<string, string>;
  body?: string | Uint8Array | EncodedChunk;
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
// Transport handles are local to this bridge and unrelated to idempotency keys.
let nextRequest = 0;
export const nativeRequest: Requester = async (url, init) => {
  const signal = init.signal;
  if (signal?.aborted) throw new Error('Request cancelled.');
  const requestId = signal ? String(++nextRequest) : undefined;
  const cancel = () => {
    void platform.invoke('http.cancel', {request_id: requestId}).catch(() => undefined);
  };
  signal?.addEventListener('abort', cancel);
  let value: Json;
  try {
    value = object(await platform.invoke('http.request', {
      request_id: requestId,
      url,
      method: init.method ?? 'GET',
      headers: init.headers ?? {},
      body:
        init.body === undefined
          ? null
          : typeof init.body === 'string' ? encode(utf8(init.body))
          : init.body instanceof Uint8Array ? encode(init.body) : checkedBase64(init.body.base64),
      timeout_ms: init.timeout ?? 30_000,
      maximum_response_bytes: 8 * 1024 * 1024,
    }));
    if (signal?.aborted) throw new Error('Request cancelled.');
  } finally {
    signal?.removeEventListener('abort', cancel);
  }
  const status = value.status;
  if (
    typeof status !== 'number' ||
    !Number.isInteger(status) ||
    status < 100 ||
    status > 599
  )
    throw new Error('Invalid HTTP status.');
  const body = Buffer.from(checkedBase64(value.body), 'base64').toString('utf8');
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
        let response: HttpResponse, body: string;
        try {
          response = await fetcher(url, {...init, signal: abort.signal, timeout});
          body = await response.text();
        } catch {
          throw new Error('Connection failed. Check the address and network, then retry.');
        }
        if (body.length > 8 * 1024 * 1024)
          throw new Error('Response exceeds the mobile limit.');
        if (!response.ok) throw ApiError.response(response.status, body);
        // JSON decoder errors may quote a fragment of a proof or token.
        try {
          return body ? object(JSON.parse(body) as unknown) : {};
        } catch {
          throw new Error('Could not read the response. Check the connection and retry.');
        }
      })(),
    ]);
  } finally {
    clearTimeout(timer);
  }
}
export type CommandKind = 'mode' | 'wallSwitch' | 'resumeAll' | 'lifecycle' | 'cloud' | 'classification' | 'occupancy' | 'retire';
const pendingKey = 'lumen_pending_requests_v1';
const requestId = /^[a-zA-Z0-9_-]{8,128}$/;
export interface AccountAction {
  current: () => boolean;
  delivered?: () => Promise<void>;
}
export interface ReadinessIssue {
  step: string;
  affected: {kind: 'light' | 'camera' | 'section'; id: string}[];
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
    private native: Platform = platform,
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
  private async store(value: Json, generation: number, rotating = false): Promise<void> {
    const access = string(value.access_token),
      refresh = string(value.refresh_token);
    await this.changes.run(async () => {
      if (generation !== this.generation)
        throw new Error('Sign-in was cancelled.');
      await this.credentials.delete('lumen_session_endpoint');
      if (!rotating) await this.credentials.delete(pendingKey);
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
        code: code.trim().toUpperCase(),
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
      true,
    );
  }
  private async call(
    method: string,
    path: string,
    {home, body, requestKey, account, retryAuth = true}: {
      home?: string; body?: Json; requestKey?: string; account?: AccountAction; retryAuth?: boolean;
    } = {},
  ): Promise<Json> {
    const generation = this.generation,
      key = method === 'GET' ? undefined : requestKey ?? await this.id();
    if (account && !account.current()) throw new Error('Account request cancelled.');
    let token = await this.token();
    for (let attempt = 0; ; attempt++) {
      if (generation !== this.generation) throw new ApiError(401);
      if (account && !account.current()) throw new Error('Account request cancelled.');
      try {
        return await request(
          this.origin + path,
          {
            method,
            headers: {
              authorization: `Bearer ${token}`,
              ...(body ? {'content-type': 'application/json'} : {}),
              'x-lumen-api-version': '2',
              ...(home ? {'x-lumen-home-id': home} : {}),
              ...(key ? {'idempotency-key': key} : {}),
            },
            ...(body ? {body: JSON.stringify(body)} : {}),
          },
          this.fetcher,
        );
      } catch (error) {
        if (!retryAuth || !(error instanceof ApiError) || error.status !== 401 || error.sessionRejected ||
            error.code === 'invalid_invitation' || attempt > 0 || (account && !account.current()))
          throw error;
        token = await this.token(true, token);
      }
    }
  }
  private async pending(): Promise<Map<string, string>> {
    try {
      const stored = await this.credentials.read(pendingKey);
      const requests = new Map<string, string>();
      if (stored === null) return requests;
      if (stored.length > 12 * 1024) throw new Error();
      const entries = object(JSON.parse(stored) as unknown);
      for (const [intent, key] of Object.entries(entries)) {
        if (requests.size >= 32 || !/^(?:[a-f0-9]{64}){1,2}$/.test(intent) ||
            typeof key !== 'string' || !requestId.test(key)) throw new Error();
        requests.set(intent, key);
      }
      return requests;
    } catch {
      throw new Error('Could not read pending requests. Unlock this phone or sign out and verify recent changes.');
    }
  }
  // Reserve before sending. A same-session restart can recover the key without
  // storing the invitation, property, or form data or resending automatically.
  private async change<T>(
    method: string, path: string, home: string | undefined, body: Json,
    confirm: (reply: Json, key: string) => T,
    account?: AccountAction,
    scopeRoute?: readonly [string, string],
  ): Promise<T> {
    const generation = this.generation;
    const route = [this.origin, method, path, home];
    const scope = home ? await hash(this.native, utf8(JSON.stringify(
      scopeRoute ? [this.origin, ...scopeRoute, home] : route))) : '';
    const intent = scope + await hash(this.native, utf8(JSON.stringify([...route, body])));
    const key = await this.changes.run(async () => {
      if (generation !== this.generation || !await this.restore()) throw new ApiError(401);
      const pending = await this.pending();
      const saved = pending.get(intent);
      if (saved) {
        // A → B → A is a new decision even when both replies were lost.
        // Invitations have independent recipients and do not supersede one another.
        const latest = scope && [...pending.keys()].reverse().find(candidate => candidate.startsWith(scope));
        if (!scope || latest === intent) return saved;
        pending.delete(intent); // Reinsert the new reservation last, in the same storage write.
      }
      if (account && !account.current()) throw new Error('Account request cancelled.');
      if (pending.size >= 32)
        throw new Error('Too many unconfirmed requests. Check recent changes and retry an earlier request first.');
      try {
        const next = await this.id();
        if (!requestId.test(next)) throw new Error();
        pending.set(intent, next);
        await this.credentials.write(pendingKey, JSON.stringify(Object.fromEntries(pending)));
        return next;
      } catch {
        throw new Error('Request not sent. Its retry key could not be saved. Unlock this phone and check storage.');
      }
    });
    if (generation !== this.generation) throw new ApiError(401);
    const finish = (confirmed: boolean) => this.changes.run(async () => {
      if (generation !== this.generation) return;
      const pending = await this.pending();
      if (pending.get(intent) !== key) return;
      // After a confirmed reversal, another Force On must be a new action.
      // Leave newer unresolved intents and invitations to other people alone.
      if (confirmed && scope) for (const previous of pending.keys()) {
        if (previous === intent) break;
        if (previous.startsWith(scope)) pending.delete(previous);
      }
      pending.delete(intent);
      if (pending.size) await this.credentials.write(pendingKey, JSON.stringify(Object.fromEntries(pending)));
      else await this.credentials.delete(pendingKey);
    });
    let receipt: T;
    try {
      const reply = await this.call(method, path, {home, body, requestKey: key, account});
      if (generation !== this.generation) throw new ApiError(401);
      receipt = confirm(reply, key);
    } catch (error) {
      if (error instanceof ApiError && error.status < 500 && error.status !== 408) {
        if ([400, 403, 404, 409, 422].includes(error.status) || error.code === 'invalid_invitation' ||
            (error.status === 410 && error.code === 'invitation_removed'))
          await finish(false).catch(() => undefined);
        throw error;
      }
      if (home) throw new UnconfirmedChange();
      throw new Error('Could not confirm this change. Check your connection and retry with the same details.');
    }
    const delivered = async () => {
      try {
        await finish(true);
      } catch {
        const correctionId = receipt && typeof receipt === 'object' && 'correction_id' in receipt &&
          typeof receipt.correction_id === 'string' ? receipt.correction_id : undefined;
        throw new ReceiptCleanupError('The coordinator accepted the request. Unlock this phone and retry the same details to recover its confirmation.',
          correctionId);
      }
    };
    // A response received offscreen is not proof that the operator saw the invitation.
    if (account) account.delivered = delivered;
    else await delivered();
    return receipt;
  }
  async account(action?: AccountAction): Promise<AccountOverview> {
    return parseAccount(fromWire(await this.call('GET', '/api/v2/auth/account', {account: action})));
  }
  async exportAccount(reviewed: AccountOverview, action?: AccountAction): Promise<string> {
    const generation = this.generation;
    const account = await this.account(action);
    if (generation !== this.generation) throw new ApiError(401);
    if (account.id !== reviewed.id || account.review !== reviewed.review)
      throw new Error('Your account changed. Refresh it before exporting again.');
    return personalExport(account, async path => {
      if (generation !== this.generation) throw new ApiError(401);
      const page = await this.call('GET', '/api/v2' + path, {account: action});
      if (generation !== this.generation) throw new ApiError(401);
      if (action && !action.current()) throw new Error('Account export cancelled.');
      return fromWire(page);
    });
  }
  // Setup and proof are single attempts. Never queue their contents for replay.
  async prepareAuthenticatorReplacement(action: AccountAction): Promise<AuthenticatorReplacement> {
    try {
      const setup = await this.call('POST', '/api/v2/auth/totp/replacement', {
        body: {}, account: action, retryAuth: false,
      });
      return parseAuthenticatorReplacement(fromWire(setup));
    } catch (error) {
      if (error instanceof ApiError) throw replacementError(error);
      throw new Error('Could not prepare an authenticator. Check your connection and request a new setup.');
    }
  }
  async cancelAuthenticatorReplacement(replacementId: string, action: AccountAction): Promise<boolean> {
    try {
      const result = await this.call('DELETE', '/api/v2/auth/totp/replacement', {
        body: {replacement_id: replacementId}, account: action, retryAuth: false,
      });
      return result.cancelled === true;
    } catch (error) {
      if (error instanceof ApiError && error.sessionRejected) throw error;
      return false;
    }
  }
  async authenticatorReplacementStatus(replacementId: string, action: AccountAction) {
    try {
      const result = await this.call('POST', '/api/v2/auth/totp/replacement/status', {
        body: {replacement_id: replacementId}, account: action, retryAuth: false,
      });
      return parseAuthenticatorReplacementStatus(fromWire(result));
    } catch (error) {
      if (error instanceof ApiError && error.sessionRejected) throw error;
      return 'unavailable' as const;
    }
  }
  async replaceAuthenticator(
    {replacementId, password, code, newCode}: {replacementId: string; password: string; code: string; newCode: string},
    action: AccountAction,
  ) {
    const generation = this.generation;
    try {
      const result = await this.call('POST', '/api/v2/auth/totp/replace', {
        body: {replacement_id: replacementId, password, code: code.trim().toUpperCase(), new_code: newCode.trim()},
        account: action, retryAuth: false,
      });
      parseAuthenticatorReplaced(fromWire(result));
      return 'replaced' as const;
    } catch (error) {
      if (error instanceof ApiError && error.status >= 400 && error.status < 500 && error.status !== 408)
        throw replacementError(error);
      // A timeout or incomplete reply may hide a successful change. Only read its status.
      if (generation !== this.generation || !action.current()) return 'unavailable' as const;
      return this.authenticatorReplacementStatus(replacementId, action);
    }
  }
  async revokeSession(id: string): Promise<void> {
    const result = await this.call('POST', '/api/v2/auth/sessions/revoke', {body: {session_id: id}});
    if (result.revoked !== true) throw new Error('Sign-out was not confirmed. Refresh active sessions.');
  }
  async householdAccess(householdId: string, action?: AccountAction): Promise<HouseholdAccess> {
    const path = '/api/v2/households/' + encodeURIComponent(householdId) + '/access';
    return parseHouseholdAccess(fromWire(await this.call('GET', path, {account: action})), householdId);
  }
  async withdrawInvitation(householdId: string, invitationId: string, review: string, action?: AccountAction): Promise<void> {
    const path = '/api/v2/households/' + encodeURIComponent(householdId) +
      '/invitations/' + encodeURIComponent(invitationId) + '/withdraw';
    return this.change('POST', path, undefined, {review},
      reply => parseInvitationWithdrawn(fromWire(reply), householdId, invitationId), action);
  }
  async removeMember(householdId: string, userId: string, review: string, action?: AccountAction): Promise<void> {
    const path = '/api/v2/households/' + encodeURIComponent(householdId) +
      '/members/' + encodeURIComponent(userId) + '/remove';
    return this.change('POST', path, undefined, {review},
      reply => parseMemberRemoved(fromWire(reply), householdId, userId), action);
  }
  async invite(
    householdId: string, email: string, role: AccountHousehold['role'], action?: AccountAction,
  ): Promise<IssuedInvitation> {
    const target = email.trim().toLowerCase();
    return this.change('POST', '/api/v2/households/' + encodeURIComponent(householdId) + '/invitations',
      undefined, {email: target, role}, reply => {
        const receipt = parseIssuedInvitation(fromWire(reply), householdId, target, role);
        if (Date.parse(receipt.expiresAt) <= Date.now())
          throw new ApiError(410, 'The invitation expired. Review the recipient before creating another.', 'invitation_removed');
        return receipt;
      }, action);
  }
  async acceptInvitation(code: string, action?: AccountAction): Promise<AcceptedInvitation> {
    return this.change('POST', '/api/v2/invitations/accept', undefined,
      {invitation_code: code.trim(), accept_ownership: true}, reply => parseAcceptedInvitation(fromWire(reply)), action);
  }
  async deleteAccount(review: string, email: string, password: string, code: string): Promise<void> {
    const result = await this.call('POST', '/api/v2/auth/account/delete',
      {body: {review, email: email.trim(), password, code: code.trim()}});
    if (result.deleted !== true) throw new Error('Deletion was not confirmed. Refresh your account before retrying.');
  }
  // False means remote revocation is unconfirmed; rejection means local cleanup failed.
  async logout(alreadyRevoked = false): Promise<boolean> {
    ++this.generation;
    let remoteConfirmed = true;
    try {
      if (!alreadyRevoked && await this.restore())
        remoteConfirmed = (await this.call('POST', '/api/v2/auth/logout')).logged_out === true;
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
          pendingKey,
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
        {home},
      ),
    );
    if (v.homeId !== home)
      throw new Error('Runtime belongs to another property.');
    return v;
  }
  async readiness(home: string) {
    const result = await this.call('GET', `/api/v2/homes/${encodeURIComponent(home)}/readiness`, {home});
    if (result.home_id !== home) throw new Error('Readiness belongs to another property.');
    const worldRevision = integer(result.world_revision), configRevision = integer(result.config_revision);
    const lease = boolean(result.active_lease), eligible = boolean(result.can_activate);
    const raw = list(result.blockers);
    const blockers = raw.slice(0, 24).map(string);
    if (!lease) blockers.push('edge_lease_inactive');
    const other = 'Review the remaining activation requirements in Studio.';
    const steps = new Map<string, ReadinessIssue>();
    for (const code of blockers) {
      const step = remedy(code) ?? other;
      steps.set(step, {step, affected: []});
    }
    if (raw.length > 24 || (!eligible && !steps.size)) steps.set(other, {step: other, affected: []});
    for (const {code, kind, id} of activationExamples(result.affected, blockers)) {
      const step = remedy(code);
      if (step && (kind === 'light' || kind === 'camera' || kind === 'section'))
        steps.get(step)?.affected.push({kind, id});
    }
    return {homeId: home, worldRevision, configRevision, issues: [...steps.values()]};
  }
  mutation(home: string, kind: CommandKind, id: string, body: Json): Promise<Json> {
    const target = encodeURIComponent(id);
    const held = kind === 'mode' && body.return_to_auto !== undefined;
    const paths = {
      mode: `lights/${target}/${held ? 'hold' : 'mode'}`,
      wallSwitch: `lights/${target}/wall-switch`,
      resumeAll: 'lights/resume-all',
      lifecycle: 'lifecycle',
      cloud: `cameras/${target}/cloud-inference`,
      classification: `lights/${target}/classification`,
      retire: `lights/${target}/retire`,
      occupancy: `occupancy/${target}/reconcile`,
    };
    const method = (kind === 'mode' && !held) || kind === 'classification' ? 'PATCH' : 'POST';
    const base = `/api/v2/homes/${encodeURIComponent(home)}/`;
    const path = base + paths[kind];
    return this.change(method, path, home, body, (reply, key) => {
      if (kind === 'occupancy') {
        if (typeof body.count !== 'number') throw new Error('Invalid count.');
        parseOccupancyReceipt(fromWire(reply), home, id, key, body.count);
      } else if (kind === 'retire') {
        confirmRetiredSelection(fromWire(reply), home, id, body.expected_entity_id, body.expected_config_revision);
      } else if (kind === 'lifecycle') {
        if (reply.id !== home || reply.lifecycle !== body.lifecycle) throw new Error('Lifecycle mismatch.');
      } else if (kind === 'resumeAll') {
        if (reply.home_id !== home || !Array.isArray(body.expected_overrides) ||
            reply.resumed !== body.expected_overrides.length) throw new Error('Override review mismatch.');
      } else if (reply.home_id !== home || reply.id !== id ||
          (kind === 'mode' && !matchesLightMode({overrideMode: reply.override_mode,
            overrideId: reply.override_id, overrideUntil: reply.override_until}, body.mode, body.return_to_auto)) ||
          (kind === 'wallSwitch' && reply.wall_switch_return !== body.return_to_auto) ||
          (kind === 'cloud' && reply.cloud_inference_enabled !== body.enabled) ||
          (kind === 'classification' && (reply.classification !== body.classification ||
            reply.inferred_occupancy_eligible !== body.inferred_occupancy_eligible))) {
        throw new Error('Device mismatch.');
      }
      return reply;
    // A hold reverses an older force on this fixture, even though it has a distinct endpoint.
    }, undefined, held ? ['PATCH', base + `lights/${target}/mode`] : undefined);
  }
}
