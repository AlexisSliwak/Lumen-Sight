export function workerListener(env: NodeJS.ProcessEnv = process.env): {host: string; port: number} {
  return {
    host: env.LUMEN_WORKER_HOST ?? '0.0.0.0',
    port: Number(env.PORT ?? env.LUMEN_WORKER_PORT ?? 8080),
  };
}
