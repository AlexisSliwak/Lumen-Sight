import type {PoolConfig} from 'pg';

export type DatabaseEnvironment = 'development' | 'test' | 'production';

export function databasePoolConfig(
  connectionString: string,
  environment: DatabaseEnvironment,
): PoolConfig {
  return {
    connectionString,
    connectionTimeoutMillis: 10_000,
    // pg deliberately lets explicit connection-string TLS options override this
    // default. Use sslmode=verify-full&sslrootcert=<mounted CA path> for private
    // CAs; disabling verification must be an explicit sslmode=no-verify choice.
    ...(environment === 'production' ? {ssl: {rejectUnauthorized: true}} : {}),
  };
}
