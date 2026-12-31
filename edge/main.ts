import {mkdirSync} from 'node:fs';
import {readFile} from 'node:fs/promises';
import {resolve} from 'node:path';
import {createSecureContext} from 'node:tls';
import {CaptureSpool} from './services/capture.js';
import {CloudLink} from './services/cloud.js';
import {DeviceIdentity} from './services/device-identity.js';
import {HomeAssistantSupervisor} from './services/home-assistant-supervisor.js';
import {SecretStore} from './services/secret-store.js';
import {EdgeStore} from './services/store.js';
import {EdgeRuntime} from './runtime.js';
import {EdgeApi} from './server.js';
import {
  PINNED_DEPTH_ANYTHING_MODEL_ID,
  PINNED_RTMO_MODEL_ID,
  readExecutionProviders,
  readPinnedModelSha256,
} from './model.js';
import {RtmoInference, type PoseInference} from './services/inference.js';
import {NativeCoreOracle} from './services/core-oracle.js';
import {CameraSupervisor} from './services/camera-supervisor.js';
import {CloudInferenceClient} from './services/cloud-inference.js';
import {EdgeCommandRouter} from './services/edge-command-router.js';
import {AuthoredWorldService} from './services/authored-world.js';
import {WorldCache} from './services/world-cache.js';
import {pruneInterruptedWorldWrites} from './services/world-recovery.js';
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
import {prepareActiveWorld, type PreparedWorldActivation} from './services/active-world.js';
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
  const cleanup: Array<() => void | Promise<void>> = [];
  const quiesce: Array<() => void> = [];
  let stopping: Promise<void> | undefined;
  const stop = (): Promise<void> => {
    stopping ??= (async () => {
      const failures: unknown[] = [];
      // Stop producers before waiting for API requests to drain; their stores
      // remain open until request shutdown and all resource cleanup complete.
      for (const halt of quiesce.reverse()) {
        try { halt(); } catch (error) { failures.push(error); }
      }
      for (const dispose of cleanup.reverse()) {
        try { await dispose(); } catch (error) { failures.push(error); }
      }
      if (failures.length > 0) throw new AggregateError(failures, 'Edge shutdown failed.');
    })();
    return stopping;
  };
  try {
  const initialLease = process.env.LUMEN_EDGE_ACTIVE_LEASE;
  const simulation = process.env.LUMEN_EDGE_SIMULATION === 'true';
  if (initialLease && initialLease !== 'true' && initialLease !== 'false') {
    throw new Error('LUMEN_EDGE_ACTIVE_LEASE must be empty, false, or true for simulation only.');
  }
  if (initialLease === 'true' && !simulation) {
    throw new Error(
      'LUMEN_EDGE_ACTIVE_LEASE=true is simulation-only; production leases are granted by the control plane.',
    );
  }
  const dataDirectory = resolve(process.env.LUMEN_EDGE_DATA_DIR ?? './data');
  const modelManifest =
    process.env.LUMEN_MODEL_MANIFEST ??
    resolve(process.cwd(), 'models', 'manifest.json');
  mkdirSync(dataDirectory, {recursive: true, mode: 0o700});
  let inference: PoseInference | undefined;
  if (!simulation) {
    const modelPath = requiredEnvironment('LUMEN_RTMO_MODEL_PATH');
    const pose = await RtmoInference.create({
      modelPath,
      expectedSha256: await readPinnedModelSha256(modelManifest, PINNED_RTMO_MODEL_ID),
      providers: await readExecutionProviders(modelManifest),
    });
    await pose.warmUp();
    inference = pose;
  }
  let rgbDepthFallback: RgbOnlyDepthFallback | undefined;
  const depthAnythingModelPath = process.env.LUMEN_DEPTH_ANYTHING_MODEL_PATH;
  if (depthAnythingModelPath) {
    const depthInference = await DepthAnythingV2SmallInference.create(
      depthAnythingModelPath,
      await readPinnedModelSha256(modelManifest, PINNED_DEPTH_ANYTHING_MODEL_ID),
      await readExecutionProviders(modelManifest),
    );
    await depthInference.warmUp();
    rgbDepthFallback = new RgbOnlyDepthFallback(
      new FfmpegJpegDecoder(process.env.LUMEN_FFMPEG_PATH ?? 'ffmpeg'),
      depthInference,
    );
  }
  // Check the mounted files as the container user before consuming a code.
  const tls = await localApiTls();
  if (tls) {
    try { createSecureContext(tls); }
    catch { throw new Error('Check the controller TLS certificate and private key.'); }
  }
  const localApiHost = process.env.LUMEN_EDGE_HOST ?? '127.0.0.1';
  assertSecureLocalApiBinding(localApiHost, tls !== undefined);
  const bearerToken = requiredEnvironment('LUMEN_EDGE_LOCAL_TOKEN');
  const secrets = new SecretStore(
    resolve(dataDirectory, 'secrets'),
    requiredEnvironment('LUMEN_EDGE_SECRET_KEY'),
  );
  const identity = await DeviceIdentity.loadOrCreate(secrets);
  const store = new EdgeStore(resolve(dataDirectory, 'edge.sqlite'));
  cleanup.push(() => store.close());
  const seedHomeId = process.env.LUMEN_EDGE_HOME_ID;
  const worldPath = process.env.LUMEN_WORLD_PATH;
  const expectedHomeId = process.env.LUMEN_EDGE_EXPECTED_HOME_ID;
  if (Boolean(seedHomeId) !== Boolean(worldPath)) {
    throw new Error('A standalone seed requires both LUMEN_EDGE_HOME_ID and LUMEN_WORLD_PATH.');
  }
  if (worldPath && (expectedHomeId || process.env.LUMEN_EDGE_PAIRING_CODE)) {
    throw new Error('Remove the standalone world seed before pairing a managed controller.');
  }
  if (expectedHomeId && store.listHomes().some(home => home.id !== expectedHomeId)) {
    throw new Error('The selected property needs a separate local edge data directory.');
  }
  const releasedEdgeId = store.releasedEdgeId();
  const cloudConfiguration = await resolveEdgeCloudConfiguration({
    ...(releasedEdgeId ? {releasedEdgeId} : {}),
    secrets,
    identity,
    ...(process.env.LUMEN_CONTROL_PLANE_URL
      ? {controlPlaneUrl: process.env.LUMEN_CONTROL_PLANE_URL}
      : {}),
    ...(process.env.LUMEN_CLOUD_EDGE_URL
      ? {eventsEndpoint: process.env.LUMEN_CLOUD_EDGE_URL}
      : {}),
    ...(expectedHomeId ? {expectedHomeId} : {}),
    ...(process.env.LUMEN_EDGE_PAIRING_CODE
      ? {pairingCode: process.env.LUMEN_EDGE_PAIRING_CODE}
      : {}),
    ...(process.env.LUMEN_EDGE_ID ? {edgeId: process.env.LUMEN_EDGE_ID} : {}),
    ...(process.env.LUMEN_EDGE_SESSION_TOKEN
      ? {edgeCredential: process.env.LUMEN_EDGE_SESSION_TOKEN}
      : {}),
  });
  if (seedHomeId && (cloudConfiguration || releasedEdgeId || store.listHomes().some(home => home.id !== seedHomeId))) {
    throw new Error('A standalone world seed needs its own unpaired controller data directory.');
  }
  const edgeId =
    cloudConfiguration?.edgeId ??
    process.env.LUMEN_EDGE_ID ??
    `local-${identity.fingerprint()}`;
  if (cloudConfiguration?.homeId) {
    for (const reference of store.acceptPairing(edgeId, cloudConfiguration.homeId)) {
      if (reference.startsWith('camera-')) await secrets.remove(reference).catch(() => {
        console.warn('A detached camera credential could not be removed from the local secret store.');
      });
    }
  }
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
  cleanup.push(() => captures.close());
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
  quiesce.push(() => clearInterval(capturePruneTimer));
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
    leaseDisabled: initialLease === 'false',
    ...(cloudConfiguration?.homeId ? {pairedHomeId: cloudConfiguration.homeId} : {}),
    store,
    secrets,
    ...(process.env.LUMEN_FFMPEG_PATH ? {ffmpegPath: process.env.LUMEN_FFMPEG_PATH} : {}),
    ...(homeAssistant ? {homeAssistant} : {}),
    ...(cloud ? {cloud} : {}),
  });
  quiesce.push(() => runtime.stop());
  if (initialLease === 'true') runtime.setActiveLease(true);

  let oracle: NativeCoreOracle | undefined;
  let cameraSupervisor: CameraSupervisor | undefined;
  quiesce.push(() => { cameraSupervisor?.stop(); oracle?.stop(); });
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
  const prepareWorldActivation = async (homeId: string, path: string): Promise<PreparedWorldActivation> => {
    // Validate the candidate while the previous world continues serving.
    const configuration = await loadActiveWorldConfiguration(path);
    const prepared = await prepareActiveWorld(dataDirectory, homeId, path);
    const candidate = new NativeCoreOracle({
      homeId,
      executable: process.env.LUMEN_EDGE_ORACLE_PATH ?? 'lumen_edge_oracle',
      worldPath: prepared.path,
      store,
      runtime,
    });
    try {
      await candidate.start();
      return {
        configuration,
        rollback: async () => {
          candidate.stop();
          await prepared.rollback();
        },
        commit: async () => {
          cameraSupervisor?.stop();
          oracle?.stop();
          oracle = candidate;
          runtime.setWorldConfiguration(homeId, configuration);
          runtime.attachCore(oracle);
          reconstruction.setWorld(homeId, prepared.path);
          if (inference) {
            cameraSupervisor = new CameraSupervisor({
              homeId,
              runtime,
              secrets,
              inference,
              calibrations: {
                calibration: async (homeId, cameraId) => runtime.calibration(homeId, cameraId),
              },
              sink: oracle,
              ...(cloudInference ? {cloudInference} : {}),
              ...(process.env.LUMEN_FFMPEG_PATH ? {ffmpegPath: process.env.LUMEN_FFMPEG_PATH} : {}),
            });
            cameraSupervisor.start();
          }
          await prepared.commit();
        },
      };
    } catch (error) {
      candidate.stop();
      await prepared.rollback();
      throw error;
    }
  };
  const activateWorld = async (homeId: string, path: string): Promise<void> => {
    const prepared = await prepareWorldActivation(homeId, path);
    try {
      store.transaction(() => {
        // Only a validated standalone seed may create a local property at startup.
        if (homeId === seedHomeId && !store.home(homeId)) {
          runtime.upsertHome({id: homeId, name: homeId, lifecycle: 'shadow'});
        }
        if (prepared.configuration) store.pruneWorldRuntime(homeId,
          prepared.configuration.zones.map((zone) => zone.id),
          prepared.configuration.sections.map((section) => section.id));
      });
    } catch (error) {
      await prepared.rollback();
      throw error;
    }
    await prepared.commit();
  };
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
  store.manageWorldCache(worldCache);
  await store.maintainWorldCache();
  reconstruction = new MappingReconstructionService({
    executable:
      process.env.LUMEN_RECONSTRUCT_PATH ?? 'lumen_reconstruct',
    workingDirectory: resolve(dataDirectory, 'reconstruction'),
    captures,
    store,
    worldCache,
    ...(rgbDepthFallback ? {rgbDepthFallback} : {}),
    ...(cloud ? {cloud} : {}),
    onWorldUpdated: async (homeId, path) => {
      const candidate = await prepareWorldActivation(homeId, path);
      // The reconstruction service calls this once inside the publication
      // transaction. Authored edits and coordinator sync have their own gates.
      return {...candidate, validate: () => runtime.assertWorldPublication(homeId, candidate.configuration)};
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
  if (seedHomeId && worldPath && !store.worldDigest(seedHomeId)) {
    if (runtime.authorityReleased) throw new Error('A standalone seed requires an unpaired controller.');
    await activateWorld(seedHomeId, worldPath);
  } else {
    for (const home of runtime.listHomes()) {
      const digest = store.worldDigest(home.id);
      const cached = digest ? await worldCache.cached(digest) : undefined;
      if (cached) {
        await activateWorld(home.id, cached);
        await pruneInterruptedWorldWrites(dataDirectory, home.id, store, worldCache).catch(() => {
          console.warn('Interrupted world cleanup will retry at the next restart.');
        });
        break;
      }
    }
  }
  if (cloud) {
    // The router owns leases, sequence resync, cloud commands, and atomic worlds.
    new EdgeCommandRouter(cloud, runtime, store, {
      worldCache,
      onWorldInstalled: prepareWorldActivation,
    });
  }

  homeAssistant?.on('diagnostic', (message: string) => {
    process.stderr.write(`[home-assistant] ${message}\n`);
  });
  cloud?.on('diagnostic', (message: string) => {
    process.stderr.write(`[cloud] ${message}\n`);
  });

  const authoredWorlds = new AuthoredWorldService({
    root: resolve(dataDirectory, 'world-outbox', 'authored'),
    runtime,
    store,
    cache: worldCache,
    onWorldInstalled: prepareWorldActivation,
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
    bearerToken,
    host: localApiHost,
    port: Number(process.env.LUMEN_EDGE_PORT ?? 7341),
    ...(tls ? {tls} : {}),
  });
  cleanup.push(() => api.close());
  const address = await api.listen();
  // Do not launch reconnect or world-sync work until startup can serve requests.
  runtime.start();
  if (cloud && !runtime.authorityReleased) {
    void reconstruction.flushPending().catch((error: unknown) => {
      process.stderr.write(
        `[reconstruction] ${
          error instanceof Error ? error.message : 'world sync failed'
        }\n`,
      );
    });
  }

  homeAssistant.start();
  process.stdout.write(
    `LumenSight edge ${edgeId} listening on ${tls ? 'https' : 'http'}://${address.host}:${address.port} (device ${identity.fingerprint()}).\n`,
  );

  const shutdown = (): void => {
    void stop().then(() => process.exit(0), (error: unknown) => {
      process.stderr.write(`LumenSight edge shutdown failed: ${String(error)}\n`);
      process.exit(1);
    });
  };
  process.once('SIGINT', shutdown);
  process.once('SIGTERM', shutdown);
  } catch (error) {
    try { await stop(); } catch (cleanupError) {
      throw new AggregateError([error, cleanupError],
        error instanceof Error ? error.message : 'Edge startup failed.');
    }
    throw error;
  }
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
