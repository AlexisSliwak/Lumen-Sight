import {timingSafeEqual} from 'node:crypto';
import {toWire} from './generated/wire.js';
import {isAutoReturn} from './generated/light-overrides.js';
import {parseCalibrationOptions} from './calibration-options.js';
import {parseHomeLifecycle, parseManualLightMode} from './types.js';
import {
  createServer as createHttpServer,
  type IncomingMessage,
  type Server as HttpServer,
  type ServerResponse,
} from 'node:http';
import {
  createServer as createHttpsServer,
  type Server as HttpsServer,
  type ServerOptions as HttpsServerOptions,
} from 'node:https';
import {isPaddedBase64} from './services/base64.js';
import type {CaptureSpool} from './services/capture.js';
import type {CaptureProcessor} from './services/reconstruction.js';
import type {DeviceIdentity} from './services/device-identity.js';
import type {HaLightState} from './services/home-assistant.js';
import {HomeAssistantAuthenticationError} from './services/home-assistant.js';
import type {HomeAssistantSupervisor} from './services/home-assistant-supervisor.js';
import type {MobilePairingAuthority} from './services/mobile-pairing.js';
import {IdempotencyConflictError, WorldOutboxFullError} from './services/store.js';
import {
  InactiveEdgeLeaseError,
  type AuthoredWorldService,
  WorldRevisionConflictError,
  WorldSnapshotUnavailableError,
} from './services/authored-world.js';
import {
  ActivationReadinessError,
  LightTopologyError,
  RevisionConflictError,
  type EdgeRuntime,
} from './runtime.js';

export interface EdgeApiOptions {
  readonly runtime: EdgeRuntime;
  readonly captures: CaptureSpool;
  readonly captureProcessor?: CaptureProcessor;
  readonly identity: DeviceIdentity;
  readonly bearerToken: string;
  readonly pairing?: MobilePairingAuthority;
  readonly worlds?: Pick<AuthoredWorldService, 'current' | 'commit' | 'metadata'>;
  readonly homeAssistant?: Pick<HomeAssistantSupervisor, 'status' | 'configure'>;
  readonly tls?: Pick<HttpsServerOptions, 'cert' | 'key'>;
  readonly host?: string;
  readonly port?: number;
  readonly maxBodyBytes?: number;
}

class HttpError extends Error {
  readonly status: number;
  readonly code: string;

  constructor(status: number, code: string, message: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

interface RequestContext {
  readonly request: IncomingMessage;
  readonly response: ServerResponse;
  readonly method: string;
  readonly url: URL;
  readonly segments: readonly string[];
  readonly authorization:
    | {readonly kind: 'admin'}
    | {readonly kind: 'mobile_capture'; readonly homeId: string};
}

export class EdgeApi {
  readonly #options: EdgeApiOptions & {
    readonly host: string;
    readonly port: number;
    readonly maxBodyBytes: number;
  };
  readonly #server: HttpServer | HttpsServer;

  constructor(options: EdgeApiOptions) {
    this.#options = {
      ...options,
      host: options.host ?? '127.0.0.1',
      port: options.port ?? 7341,
      maxBodyBytes: options.maxBodyBytes ?? 90 * 1024 * 1024,
    };
    const handler = (request: IncomingMessage, response: ServerResponse): void => {
      void this.#handle(request, response);
    };
    this.#server = options.tls
      ? createHttpsServer(options.tls, handler)
      : createHttpServer(handler);
  }

  async listen(): Promise<{readonly host: string; readonly port: number}> {
    await new Promise<void>((resolve, reject) => {
      this.#server.once('error', reject);
      this.#server.listen(this.#options.port, this.#options.host, () => {
        this.#server.off('error', reject);
        resolve();
      });
    });
    const address = this.#server.address();
    return {
      host: this.#options.host,
      port: typeof address === 'object' && address ? address.port : this.#options.port,
    };
  }

  async close(): Promise<void> {
    await new Promise<void>((resolve, reject) => {
      this.#server.close((error) => error ? reject(error) : resolve());
    });
  }

  async #handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
    response.setHeader('content-type', 'application/json; charset=utf-8');
    response.setHeader('cache-control', 'no-store');
    try {
      const url = new URL(request.url ?? '/', 'http://edge.local');
      const method = (request.method ?? 'GET').toUpperCase();
      if (url.pathname === '/health/live') {
        return json(response, 200, {status: 'ok'});
      }
      if (
        method === 'POST' &&
        url.pathname === '/api/v2/mobile-pairings/challenge'
      ) {
        return await this.#mobilePairingChallenge(request, response);
      }
      if (
        method === 'POST' &&
        url.pathname === '/api/v2/mobile-pairings/claim'
      ) {
        return await this.#mobilePairingClaim(request, response);
      }
      const authorization = this.#authorize(request);
      if (url.pathname === '/health/ready') {
        return json(response, 200, {status: 'ready'});
      }
      const context: RequestContext = {
        request,
        response,
        method,
        url,
        segments: url.pathname.split('/').filter(Boolean).map(decodeURIComponent),
        authorization,
      };
      await this.#route(context);
    } catch (error) {
      if (error instanceof WorldOutboxFullError) {
        return json(response, 507, {error: {code: 'world_outbox_full', message: error.message}});
      }
      const status =
        error instanceof HttpError
          ? error.status
          : error instanceof ActivationReadinessError ||
              error instanceof LightTopologyError
            ? 409
          : error instanceof WorldSnapshotUnavailableError
            ? 404
            : error instanceof InactiveEdgeLeaseError ||
                error instanceof WorldRevisionConflictError
              ? 409
          : error instanceof RevisionConflictError || error instanceof IdempotencyConflictError
            ? 409
            : 400;
      const code =
        error instanceof HttpError
          ? error.code
          : error instanceof ActivationReadinessError
            ? 'activation_not_ready'
            : error instanceof LightTopologyError
              ? 'invalid_light_topology'
          : error instanceof WorldSnapshotUnavailableError
            ? 'snapshot_not_found'
            : error instanceof InactiveEdgeLeaseError
              ? 'inactive_edge_lease'
              : error instanceof WorldRevisionConflictError
                ? 'revision_conflict'
          : error instanceof RevisionConflictError
            ? 'revision_conflict'
          : error instanceof IdempotencyConflictError
            ? 'idempotency_conflict'
            : 'invalid_request';
      json(response, status, {
        error: {
          code,
          message: error instanceof Error ? error.message : 'Unknown edge API error.',
          ...(error instanceof ActivationReadinessError ||
              error instanceof LightTopologyError
            ? {blockers: error.blockers}
            : {}),
          ...(error instanceof RevisionConflictError
            ? {expected_revision: error.expected, current_revision: error.actual}
            : error instanceof WorldRevisionConflictError
              ? {
                  expected_world_revision: error.expected,
                  current_world_revision: error.actual,
                }
            : {}),
        },
      });
    }
  }

  async #route(context: RequestContext): Promise<void> {
    const {method, segments, response} = context;
    if (context.authorization.kind === 'mobile_capture') {
      if (!mobileCaptureRouteAllowed(segments, context.authorization.homeId)) {
        throw new HttpError(
          403,
          'mobile_scope_denied',
          'This mobile session is scoped only to captures for its paired home.',
        );
      }
    }
    if (segments.join('/') === 'api/v2/edge/identity' && method === 'GET') {
      return json(response, 200, {
        public_key: this.#options.identity.publicKey,
        fingerprint: this.#options.identity.fingerprint(),
      });
    }
    if (segments.join('/') === 'api/v2/homes' && method === 'GET') {
      return json(response, 200, {
        homes: toWire(this.#options.runtime.listHomes()),
      });
    }
    if (segments.join('/') === 'api/v2/homes' && method === 'POST') {
      const body = await this.#jsonBody(context.request);
      const lifecycle = body.lifecycle === undefined ? undefined : parseHomeLifecycle(body.lifecycle);
      if (lifecycle === 'active') {
        throw new HttpError(
          409,
          'activation_not_ready',
          'Create or synchronize the home in shadow, then use the derived lifecycle activation gate.',
        );
      }
      const home = this.#options.runtime.upsertHome({
        id: requiredString(body, 'home_id'),
        name: requiredString(body, 'name'),
        ...(lifecycle ? {lifecycle} : {}),
      });
      return json(response, 201, toWire(home));
    }
    if (segments.length < 5 || segments[0] !== 'api' || segments[1] !== 'v2' || segments[2] !== 'homes') {
      throw new HttpError(404, 'not_found', 'Edge API route was not found.');
    }
    const homeId = segments[3] ?? '';
    const resource = segments[4] ?? '';
    const tail = segments.slice(5);
    if (resource === 'home-assistant' && tail.length === 0) {
      // Validate the home scope before exposing even redacted adapter status.
      this.#options.runtime.homeStatus(homeId);
      if (!this.#options.homeAssistant) {
        throw new HttpError(
          503,
          'home_assistant_unavailable',
          'Home Assistant configuration is unavailable on this edge.',
        );
      }
      if (method === 'GET') {
        return json(response, 200, toWire(this.#options.homeAssistant.status()));
      }
      if (method === 'PUT') {
        idempotencyKey(context.request);
        const body = await this.#jsonBody(context.request, 32 * 1024);
        try {
          const status = await this.#options.homeAssistant.configure({
            baseUrl: requiredString(body, 'base_url'),
            accessToken: requiredString(body, 'access_token'),
          });
          return json(response, 200, toWire(status));
        } catch (error) {
          if (error instanceof HomeAssistantAuthenticationError) {
            throw new HttpError(
              422,
              'home_assistant_auth_failed',
              'Home Assistant rejected the supplied access token.',
            );
          }
          throw new HttpError(
            422,
            'home_assistant_validation_failed',
            'The local edge could not validate the Home Assistant configuration.',
          );
        }
      }
    }
    if (resource === 'world' && tail.length === 0) {
      if (!this.#options.worlds) {
        throw new HttpError(
          503,
          'world_service_unavailable',
          'The local world transaction service is unavailable.',
        );
      }
      if (method === 'GET' || method === 'HEAD') {
        const snapshot = method === 'GET' ? await this.#options.worlds.current(homeId)
          : this.#options.worlds.metadata(homeId);
        if (!snapshot.digest) throw new WorldSnapshotUnavailableError('No active world snapshot.');
        response.statusCode = 200;
        response.setHeader('content-type', 'application/octet-stream');
        if ('content' in snapshot) response.setHeader('content-length', snapshot.content.byteLength);
        response.setHeader('etag', `"${snapshot.digest}"`);
        response.setHeader(
          'x-lumen-world-revision',
          String(snapshot.worldRevision),
        );
        response.end('content' in snapshot ? snapshot.content : undefined);
        return;
      }
      if (method === 'PUT') {
        const body = await this.#jsonBody(context.request);
        const receipt = await this.#options.worlds.commit({
          homeId,
          ...(body.previous_digest !== undefined
            ? {previousDigest: requiredString(body, 'previous_digest')}
            : {content: strictBase64(requiredString(body, 'content_base64'))}),
          expectedWorldRevision: requiredNonNegativeInteger(
            body,
            'expected_world_revision',
          ),
          idempotencyKey: idempotencyKey(context.request),
        });
        return json(response, 200, toWire(receipt));
      }
    }
    if (
      resource === 'mobile-pairings' &&
      method === 'POST' &&
      tail.length === 0
    ) {
      if (!this.#options.pairing) {
        throw new HttpError(503, 'pairing_unavailable', 'Mobile pairing is unavailable.');
      }
      const body = await this.#jsonBody(context.request);
      const pairing = this.#options.pairing.create(
        homeId,
        requiredString(body, 'advertised_endpoint'),
      );
      return json(response, 201, toWire({
        ...pairing,
        expiresAt: new Date(pairing.expiresAt).toISOString(),
      }));
    }
    if (
      resource === 'mobile-sessions' &&
      method === 'GET' &&
      tail.length === 0
    ) {
      if (!this.#options.pairing) {
        throw new HttpError(503, 'pairing_unavailable', 'Mobile pairing is unavailable.');
      }
      try {
        return json(response, 200, {
          sessions: this.#options.pairing.sessions(homeId).map(mobileSessionWire),
        });
      } catch {
        throw new HttpError(404, 'home_not_found', 'Home was not found.');
      }
    }
    if (
      resource === 'mobile-sessions' &&
      method === 'DELETE' &&
      tail.length === 1
    ) {
      if (!this.#options.pairing) {
        throw new HttpError(503, 'pairing_unavailable', 'Mobile pairing is unavailable.');
      }
      let session;
      try {
        session = this.#options.pairing.revoke(homeId, tail[0] ?? '');
      } catch {
        throw new HttpError(404, 'home_not_found', 'Home was not found.');
      }
      if (!session) {
        throw new HttpError(
          404,
          'mobile_session_not_found',
          'Mobile session was not found.',
        );
      }
      return json(response, 200, mobileSessionWire(session));
    }
    if (
      resource === 'lease' &&
      method === 'POST' &&
      tail.length === 1 &&
      tail[0] === 'release'
    ) {
      const snapshot = this.#options.runtime.homeStatus(homeId);
      // Fence this writer durably before attesting to a replacement controller.
      this.#options.runtime.releaseAuthority(homeId);
      const payload = Buffer.from(
        JSON.stringify({
          version: 1,
          action: 'release',
          home_id: homeId,
          edge_id: snapshot.edgeId,
          expires_at: new Date(Date.now() + 5 * 60_000).toISOString(),
        }),
        'utf8',
      );
      return json(response, 200, {
        active_lease: false,
        release_attestation: {
          payload: payload.toString('base64url'),
          signature: this.#options.identity.signChallenge(payload),
        },
      });
    }

    if (resource === 'runtime' && method === 'GET' && tail.length === 0) {
      return json(response, 200, toWire(this.#options.runtime.snapshot(homeId)));
    }
    if (resource === 'plan' && method === 'GET' && tail.length === 0) {
      const runtime = this.#options.runtime;
      const {home, activeLease} = runtime.homeStatus(homeId);
      if (!activeLease) throw new InactiveEdgeLeaseError();
      const model = runtime.worldConfiguration(homeId);
      // Deliberately omit source bindings, entity addresses and local secrets.
      return json(response, 200, toWire({
        homeId, worldRevision: home.worldRevision, installed: Boolean(model),
        previousDigest: this.#options.worlds?.metadata(homeId).previousDigest ?? null,
        sections: model?.sections ?? [],
        cameras: model?.cameras.map(({id, position}) => ({id, position})) ?? [],
        zones: model?.zones ?? [],
      }));
    }
    if (resource === 'sight' && method === 'GET' && tail.length === 0) {
      if (this.#options.runtime.authorityReleased) throw new InactiveEdgeLeaseError();
      return json(response, 200, toWire({homeId, ...this.#options.runtime.latestSight(homeId)}));
    }
    if (resource === 'readiness' && method === 'GET' && tail.length === 0) {
      const {activeLease, home} = this.#options.runtime.homeStatus(homeId);
      return json(response, 200, toWire({
        homeId, activeLease, worldRevision: home.worldRevision, configRevision: home.configRevision,
        ...this.#options.runtime.activationReadiness(homeId),
      }));
    }
    if (resource === 'lifecycle' && method === 'PUT' && tail.length === 0) {
      const body = await this.#jsonBody(context.request);
      if (parseHomeLifecycle(body.lifecycle) !== 'shadow') {
        throw new HttpError(409, 'coordinator_required', 'Use the coordinator to activate automation.');
      }
      const runtime = this.#options.runtime;
      const {edgeId, activeLease} = runtime.homeStatus(homeId);
      if (!activeLease) throw new InactiveEdgeLeaseError();
      if (body.edge_id !== undefined && body.edge_id !== edgeId) {
        throw new HttpError(409, 'controller_changed', 'Reconnect the controller assigned to this property.');
      }
      try {
        const result = await runtime.pauseLocally(
          homeId, expectedRevision(context.request), idempotencyKey(context.request),
        );
        return json(response, 200, toWire({...result, edgeId, activeLease}));
      } catch (error) {
        if (!(error instanceof RevisionConflictError)) throw error;
        // A bound Owner can review a fresh revision during an outage. This
        // response must never be treated as proof that a pause was applied.
        const {home, activeLease} = runtime.homeStatus(homeId);
        if (!activeLease) throw new InactiveEdgeLeaseError();
        return json(response, 409, toWire({error: {
          code: 'revision_conflict', message: error.message,
          current: {id: home.id, edgeId, activeLease, configRevision: home.configRevision},
        }}));
      }
    }
    if (resource === 'cameras') {
      if (method === 'GET' && tail.length === 0) {
        return json(response, 200, {
          cameras: toWire(this.#options.runtime.cameras(homeId)),
        });
      }
      if (method === 'GET' && tail.length === 2 && tail[1] === 'calibration-frame') {
        // Only an authenticated local administrator can get here. Never pass
        // a still to the coordinator, a capture session or an event stream.
        const runtime = this.#options.runtime;
        if (!runtime.homeStatus(homeId).activeLease) throw new InactiveEdgeLeaseError();
        const generation = runtime.authorityGeneration;
        const cancel = new AbortController();
        response.once('close', () => cancel.abort());
        const {width, height, rgb} = await runtime.calibrationFrame(
          homeId, tail[0] ?? '', cancel.signal,
        );
        if (cancel.signal.aborted) return;
        if (generation !== runtime.authorityGeneration || !runtime.homeStatus(homeId).activeLease) {
          throw new InactiveEdgeLeaseError();
        }
        if (width !== 640 || height !== 640 || rgb.byteLength !== width * height * 3) {
          throw new HttpError(502, 'invalid_frame', 'The camera did not deliver a complete frame.');
        }
        response.setHeader('content-type', 'application/octet-stream');
        response.setHeader('x-content-type-options', 'nosniff');
        response.setHeader('x-lumen-image-space', 'rtmo_640');
        response.setHeader('content-length', rgb.byteLength);
        response.end(rgb);
        return;
      }
      if (method === 'POST' && tail.length === 1 && tail[0] === 'discover') {
        this.#options.runtime.homeStatus(homeId);
        const cameras = await this.#options.runtime.discoverCameras();
        return json(response, 200, {cameras: toWire(cameras)});
      }
      if (method === 'POST' && tail[0] === 'connect') {
        const body = await this.#jsonBody(context.request);
        const cameraId = optionalString(body, 'camera_id');
        const username = optionalString(body, 'username');
        const password = optionalString(body, 'password');
        const profileToken = optionalString(body, 'profile_token');
        const cloudFallbackAllowed = optionalBoolean(body, 'cloud_fallback_allowed');
        const camera = await this.#options.runtime.connectCamera(
          homeId,
          {
            ...(cameraId ? {cameraId} : {}),
            name: requiredString(body, 'name'),
            kind: requiredString(body, 'source_kind') as 'onvif' | 'rtsp',
            address: requiredString(body, 'source_address'),
            ...(username ? {username} : {}),
            ...(password !== undefined ? {password} : {}),
            ...(profileToken ? {profileToken} : {}),
            ...(cloudFallbackAllowed !== undefined ? {cloudFallbackAllowed} : {}),
          },
          idempotencyKey(context.request),
          expectedRevision(context.request),
        );
        return json(response, 201, toWire(camera));
      }
      if (method === 'POST' && tail.length === 2 && tail[1] === 'calibrate') {
        const body = await this.#jsonBody(context.request, 128 * 1024);
        if (!Array.isArray(body.correspondences) || body.correspondences.length < 4 ||
            body.correspondences.length > 256) {
          throw new HttpError(400, 'invalid_calibration', 'Use 4 to 256 calibration points.');
        }
        const options = parseCalibrationOptions(body);
        const correspondences = body.correspondences.map((value: unknown) => {
          const point = record(value);
          if (!point) {
            throw new HttpError(
              400,
              'invalid_calibration',
              'Each calibration correspondence must be an object.',
            );
          }
          return {
            imageX: requiredNumber(point, 'image_x'),
            imageY: requiredNumber(point, 'image_y'),
            worldX: requiredNumber(point, 'world_x'),
            ...(point.world_y !== undefined ? {worldY: requiredNumber(point, 'world_y')} : {}),
            worldZ: requiredNumber(point, 'world_z'),
          };
        });
        const forward: unknown = body.forward_world;
        if (!isFiniteVector(forward)) {
          throw new HttpError(
            400,
            'invalid_calibration',
            'forward_world must contain three finite numbers.',
          );
        }
        const camera = await this.#options.runtime.calibrateCamera(
          homeId,
          tail[0] ?? '',
          correspondences,
          requiredNumber(body, 'floor_y'),
          forward,
          idempotencyKey(context.request),
          expectedRevision(context.request),
          options,
        );
        return json(response, 200, toWire(camera));
      }
      if (method === 'DELETE' && tail.length === 1) {
        const result = await this.#options.runtime.removeCamera(
          homeId,
          tail[0] ?? '',
          idempotencyKey(context.request),
          expectedRevision(context.request),
        );
        return json(response, 200, result);
      }
    }
    if (resource === 'lights') {
      if (method === 'GET' && tail.length === 0) {
        return json(response, 200, {
          lights: toWire(this.#options.runtime.lights(homeId)),
        });
      }
      if (method === 'GET' && tail[0] === 'candidates') {
        const candidates = await this.#options.runtime.lightCandidates();
        return json(response, 200, {
          lights: toWire(
            candidates.map((candidate) => ({
              ...candidate,
              selectionAttestation: this.#lightSelectionAttestation(
                homeId,
                candidate,
              ),
            })),
          ),
        });
      }
      if (method === 'POST' && tail.length === 0) {
        const body = await this.#jsonBody(context.request);
        const rawLights = Array.isArray(body.lights) ? body.lights : [];
        const lights = await this.#options.runtime.addLights(
          homeId,
          rawLights.map((value) => {
            const input = record(value);
            if (!input) throw new HttpError(400, 'invalid_body', 'Each light must be an object.');
            const name = optionalString(input, 'name');
            return {
              entityId: requiredString(input, 'entity_id'),
              ...(name ? {name} : {}),
            };
          }),
          idempotencyKey(context.request),
          expectedRevision(context.request),
        );
        return json(response, 201, {lights: toWire(lights)});
      }
      if (method === 'PATCH' && tail.length === 1) {
        const body = await this.#jsonBody(context.request);
        const zoneIds = Array.isArray(body.zone_ids)
          ? body.zone_ids.map((value) => String(value))
          : undefined;
        if (body.wall_switch_return !== undefined && !isAutoReturn(body.wall_switch_return)) {
          throw new Error('Invalid wall-switch setting.');
        }
        const light = await this.#options.runtime.updateLight(
          homeId,
          tail[0] ?? '',
          {
            ...(zoneIds ? {zoneIds} : {}),
            ...(body.wall_switch_return !== undefined && {wallSwitchReturn: body.wall_switch_return}),
            ...(typeof body.outside === 'boolean' ? {outside: body.outside} : {}),
            ...(typeof body.allow_inferred_occupancy === 'boolean'
              ? {allowInferredOccupancy: body.allow_inferred_occupancy}
              : {}),
            ...(typeof body.managed === 'boolean' ? {managed: body.managed} : {}),
          },
          idempotencyKey(context.request),
          expectedRevision(context.request),
        );
        return json(response, 200, toWire(light));
      }
      if (method === 'POST' && (tail[1] === 'set' || tail[1] === 'hold')) {
        const body = await this.#jsonBody(context.request);
        const mode = parseManualLightMode(body.mode);
        const policy = body.return_to_auto;
        if (tail[1] === 'hold' ? (!isAutoReturn(policy) || policy === 'manual' || mode === 'auto')
          : policy !== undefined) throw new Error('Choose a valid duration for a forced light.');
        const light = await this.#options.runtime.setManualMode(
          homeId,
          tail[0] ?? '',
          mode,
          idempotencyKey(context.request),
          isAutoReturn(policy) ? {returnToAuto: policy} : undefined,
        );
        return json(response, 200, toWire(light));
      }
      if (method === 'POST' && tail[1] === 'resume-auto') {
        const light = await this.#options.runtime.setManualMode(
          homeId,
          tail[0] ?? '',
          'auto',
          idempotencyKey(context.request),
        );
        return json(response, 200, toWire(light));
      }
    }
    if (resource === 'occupancy') {
      if (method === 'GET') {
        return json(response, 200, {
          sections: toWire(this.#options.runtime.occupancy(homeId)),
        });
      }
      if (method === 'DELETE') {
        const sectionId = context.url.searchParams.get('section_id') ?? undefined;
        await this.#options.runtime.clearOccupancy(homeId, sectionId);
        return json(response, 200, {cleared: true});
      }
    }
    if (resource === 'captures') {
      await this.#captureRoute(context, homeId, tail);
      return;
    }
    throw new HttpError(404, 'not_found', 'Edge API route was not found.');
  }

  #lightSelectionAttestation(
    homeId: string,
    candidate: HaLightState,
    now = Date.now(),
  ): {
    readonly payload: string;
    readonly signature: string;
  } {
    const payload = Buffer.from(
      JSON.stringify({
        version: 1,
        home_id: homeId,
        entity_id: candidate.entityId,
        name: candidate.name,
        reported_state: candidate.reportedState,
        connected: candidate.connected,
        observed_at: candidate.observedAt,
        expires_at: new Date(now + 5 * 60_000).toISOString(),
      }),
      'utf8',
    );
    return {
      payload: payload.toString('base64url'),
      signature: this.#options.identity.signChallenge(payload),
    };
  }

  async #captureRoute(
    context: RequestContext,
    homeId: string,
    tail: readonly string[],
  ): Promise<void> {
    const {method, response, request} = context;
    const {captures, captureProcessor} = this.#options;
    if (method === 'GET' && tail.length === 0) {
      const status = captureProcessor?.capabilities?.(homeId);
      if (!status) throw new HttpError(503, 'mapping_unavailable', 'Mapping status is unavailable.');
      response.setHeader('Cache-Control', 'no-store');
      return json(response, 200, toWire(status));
    }
    if (method === 'POST' && tail.length === 0) {
      const body = await this.#jsonBody(request);
      return json(response, 201, toWire(captures.start(requiredString(body, 'capture_id'), homeId)));
    }
    const captureId = tail[0] ?? '';
    if (method === 'POST' && tail.length === 2 && tail[1] === 'start') {
      const body = await this.#jsonBody(request);
      if (requiredString(body, 'capture_id') !== captureId ||
          (body.first_sequence !== undefined && body.first_sequence !== 0)) {
        throw new HttpError(400, 'capture_mismatch', 'Capture ID or first sequence does not match.');
      }
      const prefix = body.acknowledged_frames ?? 0;
      if (typeof prefix !== 'number' || !Number.isSafeInteger(prefix) || prefix < 0) {
        throw new HttpError(400, 'invalid_body', 'The acknowledged frame count is invalid.');
      }
      const completed = captureProcessor?.completedResult?.(homeId, captureId);
      if (completed) {
        return json(response, 200, toWire({captureId, homeId, state: 'complete',
          nextSequence: completed.finalSequence, reconstruction: completed}));
      }
      // Never recreate an expired pass whose first frames were already deleted
      // from the phone. An interrupted finish may still own an immutable upload.
      captures.prune();
      const retained = captures.findSession(captureId);
      if (retained) this.#captureForHome(captureId, homeId);
      if (!retained && prefix > 0) {
        throw new HttpError(410, 'capture_expired', 'The controller no longer has the acknowledged frames.');
      }
      if (!retained) captures.open(captureId, homeId);
      if (retained?.state === 'cancelled') {
        throw new HttpError(400, 'capture_cancelled', 'Capture was cancelled.');
      }
      const checkpoint = captures.checkpoint(captureId);
      if (checkpoint.nextSequence < prefix) {
        throw new HttpError(409, 'capture_gap', 'The controller is missing acknowledged frames.');
      }
      return json(response, retained?.state === 'complete' ? 200 : 201, toWire(checkpoint));
    }
    if (method === 'POST' && tail.length === 2 && tail[1] === 'finish') {
      if (!captureProcessor?.completedResult?.(homeId, captureId)) this.#captureForHome(captureId, homeId);
      const body = await this.#jsonBody(request);
      if (requiredString(body, 'capture_id') !== captureId) {
        throw new HttpError(400, 'capture_mismatch', 'Path and body capture_id differ.');
      }
      const digest = body.review_digest;
      const review = context.authorization.kind === 'mobile_capture' || body.review === true || digest !== undefined;
      if (digest !== undefined && (typeof digest !== 'string' || !/^[a-f0-9]{64}$/u.test(digest))) {
        throw new HttpError(400, 'invalid_body', 'Review digest is invalid.');
      }
      const finalSequence = body.final_sequence;
      if ((finalSequence !== undefined || review) &&
          (typeof finalSequence !== 'number' || !Number.isSafeInteger(finalSequence) || finalSequence < 1)) {
        throw new HttpError(400, 'capture_empty', 'Finish requires a positive frame count.');
      }
      const completed = captureProcessor?.completedResult?.(homeId, captureId);
      if (completed && captureProcessor) {
        if (finalSequence !== undefined && completed.finalSequence !== finalSequence) {
          throw new HttpError(409, 'capture_gap', 'This finish differs from the stored receipt.');
        }
        const reconstruction = await captureProcessor.finish(homeId, captureId);
        return json(response, 200, toWire({captureId, homeId, state: 'complete',
          finalSequence: reconstruction.finalSequence, reconstruction}));
      }
      this.#captureForHome(captureId, homeId);
      const count = typeof finalSequence === 'number' ? finalSequence : captures.checkpoint(captureId).frameCount;
      const capture = captures.finishUpload(captureId, count);
      if (!capture) throw new HttpError(409, 'capture_gap', 'The capture is missing finalized frames.');
      const reconstruction = await captureProcessor?.finish(homeId, captureId,
        review ? (digest ? {digest} : {}) : undefined);
      return json(response, 200, toWire({...capture, finalSequence: count,
        state: reconstruction?.reviewDigest ? 'review' : 'complete', reconstruction}));
    }
    this.#captureForHome(captureId, homeId);
    if (method === 'GET' && tail.length === 1) {
      return json(response, 200, toWire(this.#options.captures.resume(captureId)));
    }
    if (
      method === 'PUT' &&
      tail[1] === 'frames' &&
      tail[3] === 'chunks' &&
      tail.length === 5
    ) {
      const data = await readBody(request, this.#options.maxBodyBytes);
      this.#captureForHome(captureId, homeId);
      const classicChunkCount = optionalIntegerHeader(request, 'x-chunk-count');
      const acknowledgement = this.#options.captures.acceptChunk({
        captureId,
        frameId: tail[2] ?? '',
        frameSequence:
          optionalIntegerHeader(request, 'x-lumen-frame-sequence') ??
          integerHeader(request, 'x-frame-sequence'),
        chunkIndex: Number(tail[4]),
        ...(classicChunkCount !== undefined ? {chunkCount: classicChunkCount} : {}),
        sha256:
          optionalHeader(request, 'x-lumen-chunk-sha256') ??
          requiredHeader(request, 'x-content-sha256'),
        data,
      });
      return json(response, 200, toWire(acknowledgement));
    }
    if (
      method === 'POST' &&
      tail[1] === 'frames' &&
      tail[3] === 'complete' &&
      tail.length === 4
    ) {
      const body = await this.#jsonBody(request);
      this.#captureForHome(captureId, homeId);
      if ((body.capture_id !== undefined && body.capture_id !== captureId) ||
          (body.frame_id !== undefined && body.frame_id !== tail[2])) {
        throw new HttpError(400, 'capture_mismatch', 'Frame completion does not match the upload.');
      }
      const hashes = Array.isArray(body.chunk_hashes)
        ? body.chunk_hashes.map(String)
        : [];
      const acknowledgement = this.#options.captures.completeFrame({
        captureId,
        frameId: tail[2] ?? '',
        frameSequence: requiredNumber(body, 'sequence'),
        chunkSha256: hashes,
        metadata:
          body.metadata !== null &&
          typeof body.metadata === 'object' &&
          !Array.isArray(body.metadata)
            ? body.metadata as Record<string, unknown>
            : {},
      });
      return json(response, 200, {
        ...toWire(acknowledgement) as Record<string, unknown>,
        home_id: homeId,
        sequence: acknowledgement.frameSequence,
        chunk_hashes: acknowledgement.chunkSha256,
      });
    }
    if (method === 'POST' && tail.length === 2 && tail[1] === 'discard' && captureProcessor?.discardPreview) {
      captureProcessor.discardPreview(homeId, captureId);
      return json(response, 200, toWire({homeId, captureId, state: 'discarded'}));
    }
    if (method === 'POST' && tail.length === 2 && tail[1] === 'cancel') {
      return json(response, 200, toWire(this.#options.captures.cancel(captureId)));
    }
    throw new HttpError(404, 'not_found', 'Capture API route was not found.');
  }

  #captureForHome(
    captureId: string,
    homeId: string,
  ): void {
    try {
      const capture = this.#options.captures.session(captureId);
      if (capture.homeId === homeId) return;
    } catch {
      // Capture existence and ownership intentionally share one response.
    }
    throw new HttpError(404, 'not_found', 'Capture was not found.');
  }

  async #mobilePairingChallenge(
    request: IncomingMessage,
    response: ServerResponse,
  ): Promise<void> {
    if (!this.#options.pairing) {
      throw new HttpError(503, 'pairing_unavailable', 'Mobile pairing is unavailable.');
    }
    const body = await this.#jsonBody(request);
    try {
      const challenge = this.#options.pairing.challenge(
        requiredString(body, 'home_id'),
        requiredString(body, 'pairing_code'),
        requiredString(body, 'device_public_key'),
      );
      return json(response, 200, toWire({
        ...challenge,
        expiresAt: new Date(challenge.expiresAt).toISOString(),
      }));
    } catch {
      throw new HttpError(
        401,
        'invalid_mobile_pairing',
        'Mobile pairing code is invalid or expired.',
      );
    }
  }

  async #mobilePairingClaim(
    request: IncomingMessage,
    response: ServerResponse,
  ): Promise<void> {
    if (!this.#options.pairing) {
      throw new HttpError(503, 'pairing_unavailable', 'Mobile pairing is unavailable.');
    }
    const body = await this.#jsonBody(request);
    try {
      const result = this.#options.pairing.claim({
        pairingId: requiredString(body, 'pairing_id'),
        homeId: requiredString(body, 'home_id'),
        devicePublicKey: requiredString(body, 'device_public_key'),
        signature: requiredString(body, 'signature'),
      });
      return json(response, 201, toWire({
        ...result,
        expiresAt: new Date(result.expiresAt).toISOString(),
      }));
    } catch {
      throw new HttpError(
        401,
        'invalid_mobile_proof',
        'Mobile pairing proof is invalid, expired, or already consumed.',
      );
    }
  }

  #authorize(request: IncomingMessage): RequestContext['authorization'] {
    const value = request.headers.authorization;
    if (!value?.startsWith('Bearer ')) {
      throw new HttpError(401, 'unauthorized', 'A local edge bearer token is required.');
    }
    const supplied = Buffer.from(value.slice(7));
    const expected = Buffer.from(this.#options.bearerToken);
    if (supplied.length === expected.length && timingSafeEqual(supplied, expected)) {
      return {kind: 'admin'};
    }
    const homeId = this.#options.pairing?.authorize(value.slice(7));
    if (homeId) return {kind: 'mobile_capture', homeId};
    throw new HttpError(401, 'unauthorized', 'The local edge bearer token is invalid.');
  }

  async #jsonBody(
    request: IncomingMessage,
    maximumBytes = this.#options.maxBodyBytes,
  ): Promise<Record<string, unknown>> {
    const bytes = await readBody(request, maximumBytes);
    try {
      const value = JSON.parse(bytes.toString('utf8')) as unknown;
      const body = record(value);
      if (!body) throw new Error();
      return body;
    } catch {
      throw new HttpError(400, 'invalid_json', 'Request body must be a JSON object.');
    }
  }
}

export function mobileCaptureRouteAllowed(
  segments: readonly string[],
  homeId: string,
): boolean {
  return (
    segments.length >= 5 &&
    segments[0] === 'api' &&
    segments[1] === 'v2' &&
    segments[2] === 'homes' &&
    segments[3] === homeId &&
    segments[4] === 'captures'
  );
}

function mobileSessionWire(session: {
  readonly sessionId: string;
  readonly deviceFingerprint: string;
  readonly createdAt: number;
  readonly expiresAt: number;
  readonly revokedAt?: number;
  readonly active: boolean;
}): Record<string, unknown> {
  return toWire({
    ...session,
    createdAt: new Date(session.createdAt).toISOString(),
    expiresAt: new Date(session.expiresAt).toISOString(),
    ...(session.revokedAt === undefined
      ? {}
      : {revokedAt: new Date(session.revokedAt).toISOString()}),
  }) as Record<string, unknown>;
}

async function readBody(request: IncomingMessage, maximum: number): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let length = 0;
  for await (const chunk of request) {
    const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    length += bytes.length;
    if (length > maximum) {
      throw new HttpError(413, 'body_too_large', 'Request body exceeds the edge limit.');
    }
    chunks.push(bytes);
  }
  return chunks.length === 1 ? chunks[0]! : Buffer.concat(chunks, length);
}

function json(response: ServerResponse, status: number, value: unknown): void {
  if (response.headersSent) return;
  response.statusCode = status;
  response.end(JSON.stringify(value));
}

function record(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}

function requiredString(body: Record<string, unknown>, key: string): string {
  const value = body[key];
  if (typeof value !== 'string' || value.length === 0) {
    throw new HttpError(400, 'invalid_body', `${key} is required.`);
  }
  return value;
}

function optionalString(
  body: Record<string, unknown>,
  key: string,
): string | undefined {
  const value = body[key];
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

function requiredNumber(body: Record<string, unknown>, key: string): number {
  const value = body[key];
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new HttpError(400, 'invalid_body', `${key} must be a number.`);
  }
  return value;
}

function isFiniteVector(value: unknown): value is [number, number, number] {
  return Array.isArray(value) && value.length === 3 && value.every(Number.isFinite);
}

function requiredNonNegativeInteger(
  body: Record<string, unknown>,
  key: string,
): number {
  const value = body[key];
  if (
    typeof value !== 'number' ||
    !Number.isSafeInteger(value) ||
    value < 0
  ) {
    throw new HttpError(
      400,
      'invalid_body',
      `${key} must be a non-negative integer.`,
    );
  }
  return value;
}

function strictBase64(value: string): Buffer {
  if (
    value.length === 0 ||
    value.length > 88 * 1024 * 1024 ||
    !isPaddedBase64(value)
  ) {
    throw new HttpError(
      400,
      'invalid_snapshot',
      'World snapshot content_base64 is malformed.',
    );
  }
  const content = Buffer.from(value, 'base64');
  if (content.length === 0 || content.length > 64 * 1024 * 1024) {
    throw new HttpError(
      400,
      'invalid_snapshot',
      'World snapshot size is invalid.',
    );
  }
  return content;
}

function optionalBoolean(
  body: Record<string, unknown>,
  key: string,
): boolean | undefined {
  return typeof body[key] === 'boolean' ? body[key] : undefined;
}

function requiredHeader(request: IncomingMessage, name: string): string {
  const value = request.headers[name];
  if (typeof value !== 'string' || value.length === 0) {
    throw new HttpError(400, 'missing_header', `${name} header is required.`);
  }
  return value;
}

function optionalHeader(
  request: IncomingMessage,
  name: string,
): string | undefined {
  const value = request.headers[name];
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

function integerHeader(request: IncomingMessage, name: string): number {
  const result = Number(requiredHeader(request, name));
  if (!Number.isSafeInteger(result) || result < 0) {
    throw new HttpError(400, 'invalid_header', `${name} must be a non-negative integer.`);
  }
  return result;
}

function optionalIntegerHeader(
  request: IncomingMessage,
  name: string,
): number | undefined {
  const value = optionalHeader(request, name);
  if (value === undefined) return undefined;
  const result = Number(value);
  if (!Number.isSafeInteger(result) || result < 0) {
    throw new HttpError(400, 'invalid_header', `${name} must be a non-negative integer.`);
  }
  return result;
}

function idempotencyKey(request: IncomingMessage): string {
  return requiredHeader(request, 'idempotency-key');
}

function expectedRevision(request: IncomingMessage): number {
  return integerHeader(request, 'if-config-revision');
}
