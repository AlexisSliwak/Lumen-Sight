import {randomBytes} from 'node:crypto';

export interface ServerConfig {
  readonly host: string;
  readonly port: number;
  readonly publicUrl: string;
  readonly signingSecret: string;
  readonly environment: 'development' | 'test' | 'production';
  readonly allowInMemoryDependencies: boolean;
  readonly trustedProxies?: string;
  readonly inferenceWorkerSecret?: string;
  readonly databaseUrl?: string;
  readonly redisUrl?: string;
  readonly s3?: {
    readonly endpoint?: string;
    readonly region: string;
    readonly bucket: string;
    readonly accessKeyId: string;
    readonly secretAccessKey: string;
    readonly forcePathStyle: boolean;
  };
}

function serverEnvironment(
  environment: NodeJS.ProcessEnv,
): ServerConfig['environment'] {
  const value = environment.NODE_ENV ?? 'development';
  if (value === 'development' || value === 'test' || value === 'production') {
    return value;
  }
  throw new Error('NODE_ENV must be development, test, or production.');
}

function explicitBoolean(
  environment: NodeJS.ProcessEnv,
  name: string,
): boolean {
  const value = environment[name];
  if (value === undefined || value === 'false') return false;
  if (value === 'true') return true;
  throw new Error(`${name} must be "true" or "false".`);
}

function requiredProductionSecret(
  environment: NodeJS.ProcessEnv,
  name: string,
): string {
  const value = environment[name];
  if (value) {
    if (
      environment.NODE_ENV === 'production' &&
      Buffer.byteLength(value, 'utf8') < 32
    ) {
      throw new Error(`${name} must contain at least 32 bytes in production.`);
    }
    return value;
  }
  if (environment.NODE_ENV === 'production') {
    throw new Error(`${name} is required in production.`);
  }
  return randomBytes(32).toString('base64url');
}

export function loadServerConfig(
  environment: NodeJS.ProcessEnv = process.env,
): ServerConfig {
  const runtimeEnvironment = serverEnvironment(environment);
  const allowInMemoryDependencies = explicitBoolean(
    environment,
    'LUMEN_ALLOW_IN_MEMORY_DEPENDENCIES',
  );
  if (runtimeEnvironment === 'production' && allowInMemoryDependencies) {
    throw new Error(
      'LUMEN_ALLOW_IN_MEMORY_DEPENDENCIES is restricted to development and test.',
    );
  }
  const port = Number(environment.PORT ?? '8787');
  if (!Number.isInteger(port) || port < 0 || port > 65_535) {
    throw new Error('PORT must be an integer between 0 and 65535.');
  }
  const bucket = environment.S3_BUCKET;
  const accessKeyId = environment.S3_ACCESS_KEY_ID;
  const secretAccessKey = environment.S3_SECRET_ACCESS_KEY;
  const anyS3Configuration = [
    environment.S3_ENDPOINT,
    environment.S3_REGION,
    bucket,
    accessKeyId,
    secretAccessKey,
    environment.S3_FORCE_PATH_STYLE,
  ].some((value) => value !== undefined);
  if (anyS3Configuration && (!bucket || !accessKeyId || !secretAccessKey)) {
    throw new Error(
      'S3_BUCKET, S3_ACCESS_KEY_ID, and S3_SECRET_ACCESS_KEY must be configured together.',
    );
  }
  const s3 =
    bucket && accessKeyId && secretAccessKey
      ? {
          ...(environment.S3_ENDPOINT
            ? {endpoint: environment.S3_ENDPOINT}
            : {}),
          region: environment.S3_REGION ?? 'auto',
          bucket,
          accessKeyId,
          secretAccessKey,
          forcePathStyle: environment.S3_FORCE_PATH_STYLE !== 'false',
        }
      : undefined;
  const config: ServerConfig = {
    host: environment.HOST ?? '0.0.0.0',
    port,
    publicUrl:
      environment.PUBLIC_URL ?? `http://127.0.0.1:${String(port || 8787)}`,
    signingSecret: requiredProductionSecret(environment, 'LUMEN_SIGNING_SECRET'),
    environment: runtimeEnvironment,
    allowInMemoryDependencies,
    ...(environment.LUMEN_TRUSTED_PROXIES
      ? {trustedProxies: environment.LUMEN_TRUSTED_PROXIES}
      : {}),
    ...(environment.LUMEN_INFERENCE_WORKER_SECRET
      ? {inferenceWorkerSecret: environment.LUMEN_INFERENCE_WORKER_SECRET}
      : {}),
    ...(environment.DATABASE_URL
      ? {databaseUrl: environment.DATABASE_URL}
      : {}),
    ...(environment.REDIS_URL ? {redisUrl: environment.REDIS_URL} : {}),
    ...(s3 ? {s3} : {}),
  };
  assertDependencyConfiguration(config);
  return config;
}

export function assertDependencyConfiguration(config: ServerConfig): void {
  if (
    config.environment === 'production' &&
    config.allowInMemoryDependencies
  ) {
    throw new Error(
      'In-memory dependencies are not permitted in production.',
    );
  }
  if (config.environment === 'production') {
    if (Buffer.byteLength(config.signingSecret, 'utf8') < 32) {
      throw new Error(
        'LUMEN_SIGNING_SECRET must contain at least 32 bytes in production.',
      );
    }
    if (
      config.inferenceWorkerSecret &&
      Buffer.byteLength(config.inferenceWorkerSecret, 'utf8') < 32
    ) {
      throw new Error(
        'LUMEN_INFERENCE_WORKER_SECRET must contain at least 32 bytes in production.',
      );
    }
    if (!config.publicUrl.startsWith('https://')) {
      throw new Error('PUBLIC_URL must use HTTPS in production.');
    }
  }
  const missing = [
    ...(config.databaseUrl ? [] : ['DATABASE_URL']),
    ...(config.redisUrl ? [] : ['REDIS_URL']),
    ...(config.s3
      ? []
      : ['S3_BUCKET/S3_ACCESS_KEY_ID/S3_SECRET_ACCESS_KEY']),
  ];
  if (missing.length > 0 && !config.allowInMemoryDependencies) {
    throw new Error(
      `Missing required control-plane dependencies: ${missing.join(
        ', ',
      )}. For development or tests only, explicitly set LUMEN_ALLOW_IN_MEMORY_DEPENDENCIES=true.`,
    );
  }
}
