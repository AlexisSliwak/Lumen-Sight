import {mkdirSync} from 'node:fs';
import {readFile} from 'node:fs/promises';
import {resolve} from 'node:path';
import {CaptureSpool} from './services/capture.js';
import {CloudLink} from './services/cloud.js';
import {DeviceIdentity} from './services/device-identity.js';
import {HomeAssistantSupervisor} from './services/home-assistant-supervisor.js';
import {SecretStore} from './services/secret-store.js';
import {EdgeStore} from './services/store.js';
import {EdgeRuntime} from './runtime.js';
import {EdgeApi} from './server.js';
import {
  verifyPinnedDepthAnything,
  verifyPinnedRtmo,
} from './model.js';
import {RtmoInference, type PoseInference} from './services/inference.js';
import {NativeCoreOracle} from './services/core-oracle.js';
import {CameraSupervisor} from './services/camera-supervisor.js';
import {CloudInferenceClient} from './services/cloud-inference.js';
import {EdgeCommandRouter} from './services/edge-command-router.js';
import {AuthoredWorldService} from './services/authored-world.js';
import {WorldCache} from './services/world-cache.js';
import {resolveEdgeCloudConfiguration} from './services/pairing.js';
import {MobilePairingAuthority} from './services/mobile-pairing.js';
import {assertSecureLocalApiBinding} from './services/local-api-security.js';
import {MappingReconstructionService} from './services/reconstruction.js';
import {loadHomeAssistantConfiguration} from './services/home-assistant-secret.js';
import {
  DepthAnythingV2SmallInference,
  FfmpegJpegDecoder,
  RgbOnlyDepthFallback,
} from './services/depth-anything.js';
import {materializeActiveWorld} from './services/active-world.js';
import {loadActiveWorldConfiguration} from './services/world-configuration.js';

function requiredEnvironment(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is required.`);
  return value;
}

function optionalPositiveIntegerEnvironment(name: string): number | undefined {
  const value = process.env[name];
  if (value === undefined || value.length === 0) return undefined;
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed <= 0) {
    throw new Error(`${name} must be a positive safe integer.`);
  }
  return parsed;
}

async function main(): Promise<void> {
  const dataDirectory = resolve(process.env.LUMEN_EDGE_DATA_DIR ?? './data');
  const modelManifest =
    process.env.LUMEN_MODEL_MANIFEST ??
    resolve(process.cwd(), 'models', 'manifest.json');
  mkdirSync(dataDirectory, {recursive: true, mode: 0o700});
  let inference: PoseInference | undefined;
  if (process.env.LUMEN_EDGE_SIMULATION !== 'true') {
    const modelPath = requiredEnvironment('LUMEN_RTMO_MODEL_PATH');
    const verifiedHash = await verifyPinnedRtmo(
      modelPath,
      modelManifest,
    );
    inference = await RtmoInference.create({
      modelPath,
      expectedSha256: verifiedHash,
    });
  }
  let rgbDepthFallback: RgbOnlyDepthFallback | undefined;
  const depthAnythingModelPath = process.env.LUMEN_DEPTH_ANYTHING_MODEL_PATH;
  if (depthAnythingModelPath) {
    const verifiedHash = await verifyPinnedDepthAnything(
      depthAnythingModelPath,
      modelManifest,
    );
    const depthInference = await DepthAnythingV2SmallInference.create(
      depthAnythingModelPath,
      verifiedHash,
    );
    rgbDepthFallback = new RgbOnlyDepthFallback(
      new FfmpegJpegDecoder(process.env.LUMEN_FFMPEG_PATH ?? 'ffmpeg'),
      depthInference,
    );
  }
  const secrets = new SecretStore(
    resolve(dataDirectory, 'secrets'),
    requiredEnvironment('LUMEN_EDGE_SECRET_KEY'),
  );
  const identity = await DeviceIdentity.loadOrCreate(secrets);
  const cloudConfiguration = await resolveEdgeCloudConfiguration({
    secrets,
    identity,
    ...(process.env.LUMEN_CONTROL_PLANE_URL
      ? {controlPlaneUrl: process.env.LUMEN_CONTROL_PLANE_URL}
      : {}),
    ...(process.env.LUMEN_CLOUD_EDGE_URL
      ? {eventsEndpoint: process.env.LUMEN_CLOUD_EDGE_URL}
      : {}),
    ...(process.env.LUMEN_EDGE_PAIRING_CODE
      ? {pairingCode: process.env.LUMEN_EDGE_PAIRING_CODE}
      : {}),
    ...(process.env.LUMEN_EDGE_ID ? {edgeId: process.env.LUMEN_EDGE_ID} : {}),
    ...(process.env.LUMEN_EDGE_SESSION_TOKEN
      ? {edgeCredential: process.env.LUMEN_EDGE_SESSION_TOKEN}
      : {}),
  });
  const edgeId =
    cloudConfiguration?.edgeId ??
    process.env.LUMEN_EDGE_ID ??
    `local-${identity.fingerprint()}`;
  const store = new EdgeStore(resolve(dataDirectory, 'edge.sqlite'));
  const mobilePairing = new MobilePairingAuthority(store, identity);
  const captureMaxBytes = optionalPositiveIntegerEnvironment(
    'LUMEN_CAPTURE_MAX_BYTES',
  );
  const captureTotalMaxBytes = optionalPositiveIntegerEnvironment(
    'LUMEN_CAPTURE_TOTAL_MAX_BYTES',
  );
  const captureMaxSessions = optionalPositiveIntegerEnvironment(
    'LUMEN_CAPTURE_MAX_SESSIONS',
  );
  const captureRetentionSeconds = optionalPositiveIntegerEnvironment(
    'LUMEN_CAPTURE_RETENTION_SECONDS',
  );
  const captureRetentionMs =
    captureRetentionSeconds === undefined
      ? undefined
      : captureRetentionSeconds * 1000;
  if (
    captureRetentionMs !== undefined &&
    !Number.isSafeInteger(captureRetentionMs)
  ) {
    throw new Error('LUMEN_CAPTURE_RETENTION_SECONDS is too large.');
  }
  const captures = new CaptureSpool(
    resolve(dataDirectory, 'captures.sqlite'),
    resolve(dataDirectory, 'captures'),
    {
      ...(captureMaxBytes !== undefined
        ? {maxCaptureBytes: captureMaxBytes}
        : {}),
      ...(captureTotalMaxBytes !== undefined
        ? {maxTotalBytes: captureTotalMaxBytes}
        : {}),
      ...(captureMaxSessions !== undefined
        ? {maxSessions: captureMaxSessions}
        : {}),
      ...(captureRetentionMs !== undefined ? {retentionMs: captureRetentionMs} : {}),
    },
  );
  captures.prune();
  const capturePruneTimer = setInterval(() => {
    try {
      captures.prune();
    } catch (error) {
      process.stderr.write(
        `[capture-spool] Retention cleanup failed: ${
          error instanceof Error ? error.message : 'unknown error'
        }\n`,
      );
    }
  }, 15 * 60 * 1000);
  capturePruneTimer.unref();
  const homeAssistantConfiguration = await loadHomeAssistantConfiguration({
    secrets,
    ...(process.env.LUMEN_HOME_ASSISTANT_URL
      ? {baseUrl: process.env.LUMEN_HOME_ASSISTANT_URL}
      : {}),
    ...(process.env.LUMEN_HOME_ASSISTANT_TOKEN_FILE
      ? {accessTokenFile: process.env.LUMEN_HOME_ASSISTANT_TOKEN_FILE}
      : {}),
  });
  const homeAssistant = new HomeAssistantSupervisor({
    secrets,
    ...(homeAssistantConfiguration
      ? {initialConfiguration: homeAssistantConfiguration}
      : {}),
  });
  const cloud = cloudConfiguration
    ? new CloudLink(store, {
        endpoint: cloudConfiguration.eventsEndpoint,
        edgeId,
        sessionToken: cloudConfiguration.edgeCredential,
      })
    : undefined;
  const runtime = new EdgeRuntime({
    edgeId,
    store,
    secrets,
    ...(homeAssistant ? {homeAssistant} : {}),
    ...(cloud ? {cloud} : {}),
  });
  if (
    process.env.LUMEN_EDGE_ACTIVE_LEASE === 'true' &&
    process.env.LUMEN_EDGE_SIMULATION !== 'true'
  ) {
    throw new Error(
      'LUMEN_EDGE_ACTIVE_LEASE=true is simulation-only; production leases are granted by the control plane.',
    );
  }
  if (process.env.LUMEN_EDGE_ACTIVE_LEASE === 'true') {
    runtime.setActiveLease(true);
  } else if (process.env.LUMEN_EDGE_ACTIVE_LEASE === 'false') {
    runtime.setActiveLease(false);
  }

  let oracle: NativeCoreOracle | undefined;
  let cameraSupervisor: CameraSupervisor | undefined;
  let reconstruction: MappingReconstructionService;
  const cloudInference =
    process.env.LUMEN_CLOUD_INFERENCE_URL &&
    process.env.LUMEN_CLOUD_INFERENCE_PUBLIC_KEY &&
    cloudConfiguration
      ? new CloudInferenceClient({
          endpoint: process.env.LUMEN_CLOUD_INFERENCE_URL,
          workerPublicKeyPem: process.env.LUMEN_CLOUD_INFERENCE_PUBLIC_KEY,
          accessToken: cloudConfiguration.edgeCredential,
          edgeId,
        })
      : undefined;
  const activateWorld = async (homeId: string, path: string): Promise<void> => {
    cameraSupervisor?.stop();
    oracle?.stop();
    const activePath = await materializeActiveWorld(
      dataDirectory,
      homeId,
      path,
    );
    oracle = new NativeCoreOracle({
      homeId,
      executable: process.env.LUMEN_EDGE_ORACLE_PATH ?? 'lumen_edge_oracle',
      worldPath: activePath,
      store,
      runtime,
    });
    await oracle.start();
    runtime.setWorldConfiguration(
      homeId,
      await loadActiveWorldConfiguration(activePath),
    );
    runtime.attachCore(oracle);
    reconstruction.setWorld(homeId, activePath);
    if (inference) {
      cameraSupervisor = new CameraSupervisor({
        runtime,
        secrets,
        inference,
        calibrations: {
          calibration: async (homeId, cameraId) =>
            runtime.calibration(homeId, cameraId),
        },
        sink: oracle,
        ...(cloudInference ? {cloudInference} : {}),
        ...(process.env.LUMEN_FFMPEG_PATH
          ? {ffmpegPath: process.env.LUMEN_FFMPEG_PATH}
          : {}),
      });
      cameraSupervisor.start();
    }
  };
  const managedHomeId = process.env.LUMEN_EDGE_HOME_ID;
  const worldPath = process.env.LUMEN_WORLD_PATH;
  const worldMaxEntries = optionalPositiveIntegerEnvironment(
    'LUMEN_WORLD_MAX_ENTRIES',
  );
  const worldMaxExpandedBytes = optionalPositiveIntegerEnvironment(
    'LUMEN_WORLD_MAX_EXPANDED_BYTES',
  );
  const worldCache = new WorldCache(
    resolve(dataDirectory, 'worlds'),
    cloud ?? {
      fetchWorld: async () => {
        throw new Error('Cloud world download is unavailable.');
      },
    },
    {
      ...(worldMaxEntries !== undefined ? {maxEntries: worldMaxEntries} : {}),
      ...(worldMaxExpandedBytes !== undefined
        ? {maxExpandedBytes: worldMaxExpandedBytes}
        : {}),
    },
  );
  reconstruction = new MappingReconstructionService({
    executable:
      process.env.LUMEN_RECONSTRUCT_PATH ?? 'lumen_reconstruct',
    workingDirectory: resolve(dataDirectory, 'reconstruction'),
    captures,
    store,
    worldCache,
    ...(rgbDepthFallback ? {rgbDepthFallback} : {}),
    ...(cloud ? {cloud} : {}),
    onWorldUpdated: async (homeId, path, revision) => {
      await activateWorld(homeId, path);
      runtime.syncWorldRevision(homeId, revision);
    },
    onResult: (homeId, captureId, result) => {
      runtime.publishReconstruction(homeId, captureId, {
        decision: result.decision,
        worldRevision: result.worldRevision,
        qualifiedFrames: result.qualifiedFrames,
        voxelCount: result.voxelCount,
        previewRevision: result.previewRevision,
        reasons: result.reasons,
        previewPoints: result.previewPoints,
        cloudSync: result.cloudSync,
      });
    },
  });
  if (managedHomeId && worldPath) {
    await activateWorld(managedHomeId, worldPath);
  } else {
    for (const home of runtime.listHomes()) {
      const digest = store.worldDigest(home.id);
      const cached = digest ? await worldCache.cached(digest) : undefined;
      if (cached) {
        await activateWorld(home.id, cached);
        break;
      }
    }
  }
  if (cloud) {
    // The router owns leases, sequence resync, cloud commands, and atomic worlds.
    new EdgeCommandRouter(cloud, runtime, store, {
      worldCache,
      onWorldInstalled: activateWorld,
    });
  }
  runtime.start();
  if (cloud) {
    void reconstruction.flushPending().catch((error: unknown) => {
      process.stderr.write(
        `[reconstruction] ${
          error instanceof Error ? error.message : 'world sync failed'
        }\n`,
      );
    });
  }

  homeAssistant?.on('diagnostic', (message: string) => {
    process.stderr.write(`[home-assistant] ${message}\n`);
  });
  cloud?.on('diagnostic', (message: string) => {
    process.stderr.write(`[cloud] ${message}\n`);
  });
  homeAssistant.start();

  const tls = await localApiTls();
  const localApiHost = process.env.LUMEN_EDGE_HOST ?? '127.0.0.1';
  assertSecureLocalApiBinding(localApiHost, tls !== undefined);
  const authoredWorlds = new AuthoredWorldService({
    root: resolve(dataDirectory, 'world-outbox', 'authored'),
    runtime,
    store,
    cache: worldCache,
    onWorldInstalled: activateWorld,
    flushPending: () => reconstruction.flushPending(),
  });
  const api = new EdgeApi({
    runtime,
    captures,
    captureProcessor: reconstruction,
    identity,
    pairing: mobilePairing,
    worlds: authoredWorlds,
    homeAssistant,
    bearerToken: requiredEnvironment('LUMEN_EDGE_LOCAL_TOKEN'),
    host: localApiHost,
    port: Number(process.env.LUMEN_EDGE_PORT ?? 7341),
    ...(tls ? {tls} : {}),
  });
  const address = await api.listen();
  process.stdout.write(
    `LumenSight edge ${edgeId} listening on ${tls ? 'https' : 'http'}://${address.host}:${address.port} (device ${identity.fingerprint()}).\n`,
  );

  let stopping = false;
  const stop = async (): Promise<void> => {
    if (stopping) return;
    stopping = true;
    cameraSupervisor?.stop();
    oracle?.stop();
    clearInterval(capturePruneTimer);
    runtime.stop();
    await api.close();
    captures.close();
    store.close();
  };
  process.once('SIGINT', () => void stop().then(() => process.exit(0)));
  process.once('SIGTERM', () => void stop().then(() => process.exit(0)));
}

async function localApiTls(): Promise<
  {readonly cert: Buffer; readonly key: Buffer} | undefined
> {
  const certPath = process.env.LUMEN_EDGE_TLS_CERT_PATH;
  const keyPath = process.env.LUMEN_EDGE_TLS_KEY_PATH;
  if (!certPath && !keyPath) return undefined;
  if (!certPath || !keyPath) {
    throw new Error(
      'LUMEN_EDGE_TLS_CERT_PATH and LUMEN_EDGE_TLS_KEY_PATH must be configured together.',
    );
  }
  const [cert, key] = await Promise.all([readFile(certPath), readFile(keyPath)]);
  return {cert, key};
}

main().catch((error: unknown) => {
  process.stderr.write(
    `LumenSight edge failed: ${error instanceof Error ? error.message : String(error)}\n`,
  );
  process.exitCode = 1;
});
