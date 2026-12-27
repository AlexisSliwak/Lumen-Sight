import {createHash} from 'node:crypto';
import type {Component, Operation, ServiceList} from './contracts';

export function record(value: unknown): Record<string, unknown> {
  if (value && typeof value === 'object' && !Array.isArray(value)) return Object.fromEntries(Object.entries(value));
  throw new Error('The provider sent an unexpected response.');
}

function label(value: unknown): string {
  if (typeof value !== 'string' || !value.trim() || value.length > 256 || /[\0-\x1f]/u.test(value)) {
    throw new Error('Missing service information. Refresh the services list.');
  }
  return value;
}

const names = new Map([
  ['coordinator', 'Coordinator'], ['gateway', 'Secure gateway'], ['postgres', 'PostgreSQL'],
  ['redis', 'Redis'], ['minio', 'World archive'], ['edge', 'Lighting controller'], ['worker', 'Inference worker'],
]);

export function privateServices(output: string, identity: string, edge: boolean | 'pending', worker: boolean): ServiceList {
  const rows = output.trim();
  let decoded: unknown;
  try {
    decoded = rows.startsWith('[') ? JSON.parse(rows) : rows ? rows.split(/\r?\n/u).map(line => JSON.parse(line)) : [];
  } catch {
    // Syntax errors may contain part of a container command.
    throw new Error('Docker Compose returned an unreadable service list. Check Docker and refresh.');
  }
  if (!Array.isArray(decoded)) throw new Error('Expected a Docker Compose service list.');
  const seen = new Map<string, Component>();
  for (const row of decoded) {
    const service = record(row);
    const id = label(service.Service);
    const name = names.get(id);
    if (!name) continue;
    if (seen.has(id)) throw new Error('This installation has more than one container for a service. Check Docker.');
    const status = label(service.State);
    const health = service.Health ? label(service.Health) : '';
    const revision = [label(service.ID), status, health, service.CreatedAt ?? ''].join('/');
    seen.set(id, {id, name, status, health, revision, operations: status === 'running'
      ? ['stop', 'restart', 'update'] : ['start', 'update']});
  }
  const components = Array.from(names, ([id, name]): Component => {
    const configured = id === 'edge' ? edge === true : id === 'worker' ? worker : true;
    const current = seen.get(id);
    if (current && id === 'edge' && edge === 'pending') {
      // Start runs Compose with a fresh empty code. A raw restart would reuse the original environment.
      const stopped = ['created', 'exited', 'dead'].includes(current.status);
      return {...current, name: name + ' · setup incomplete', operations: stopped ? ['start'] : ['stop']};
    }
    if (current) return !configured ? {...current, operations: ['stop']} : current;
    return {id, name, status: configured ? 'not started' : 'setup needed', health: '',
      revision: 'absent', operations: configured ? ['start'] : []};
  });
  const base = components.filter(c => c.id !== 'edge' && c.id !== 'worker');
  const running = base.filter(c => c.status === 'running').length;
  const installed = base.length;
  const operations: Operation[] = [];
  if (running < installed) operations.push('start');
  if (running > 0) operations.push('stop');
  const revision = createHash('sha256').update(JSON.stringify(components)).digest('hex');
  const stack: Component = {
    id: 'stack', name: 'Private stack', status: `${running} of ${installed} running`, health: '', revision,
    operations,
  };
  return {provider: 'local', name: 'This computer', connected: true, identity,
    detail: 'Docker Compose · Local coordinator on 127.0.0.1:8787', components: [stack, ...components]};
}

export function verifyTarget(list: ServiceList, identity: string, id: string, revision: string, operation: string) {
  const item = list.components.find(service => service.id === id);
  const action = item?.operations.find(op => op === operation);
  if (list.identity !== identity || !item || !action || item.revision !== revision) {
    throw new Error('The service or its environment changed. Refresh and review it again.');
  }
  return {item, action};
}

export function localCommand(id: string, action: Operation, edgeUsesGateway: boolean): string[] {
  if (id === 'stack') {
    // Stopping the coordination layer must leave local lighting running.
    const group = ['gateway', 'coordinator', 'minio', 'redis', 'postgres'];
    if (action === 'start') return ['up', '-d', '--wait', '--wait-timeout', '180', 'gateway'];
    if (action === 'stop') return ['stop', 'worker', ...group];
  }
  if (!names.has(id)) throw new Error('Unknown service.');
  if (action === 'stop') return ['stop', id];
  if (action === 'restart') return ['restart', '--no-deps', id];
  const pull = action === 'update' ? ['--pull', 'always', '--no-deps'] : [];
  const dependencies = id === 'edge' && edgeUsesGateway && action === 'start' ? ['gateway'] : [];
  return ['up', '-d', '--wait', '--wait-timeout', '180', ...pull, ...dependencies, id];
}

export class Railway {
  readonly #token: string;
  readonly #request: typeof fetch;
  readonly #session = new AbortController();
  constructor(token: string, request = fetch) {
    this.#token = token;
    this.#request = request;
  }

  disconnect() { this.#session.abort(); }

  async #query(query: string, variables: {id?: string} = {}) {
    const ended = this.#session.signal;
    if (ended.aborted) throw new Error('The Railway session has ended.');
    const response = await this.#request('https://backboard.railway.com/graphql/v2', {
      method: 'POST', redirect: 'error', signal: AbortSignal.any([ended, AbortSignal.timeout(15_000)]),
      headers: {'Content-Type': 'application/json', 'Project-Access-Token': this.#token},
      body: JSON.stringify({query, variables}),
    }).catch(() => {
      throw new Error(ended.aborted ? 'The Railway session has ended.' : 'Could not reach Railway. Check your connection.');
    });
    if (ended.aborted) throw new Error('The Railway session has ended.');
    if (!response.ok || !response.body) throw new Error('Railway is unavailable. Check your project token and connection.');
    const output: Uint8Array[] = [];
    let size = 0;
    try {
      for await (const part of response.body) {
        size += part.length;
        if (size > 1024 * 1024 || ended.aborted) break;
        output.push(part);
      }
    } catch {
      throw new Error(ended.aborted ? 'The Railway session has ended.' : 'Railway stopped responding. Check your connection and refresh.');
    }
    if (ended.aborted) throw new Error('The Railway session has ended.');
    if (size > 1024 * 1024) throw new Error('Railway service list is too large.');
    let decoded: unknown;
    try { decoded = JSON.parse(Buffer.concat(output).toString('utf8')); }
    catch { throw new Error('Railway returned an invalid response. Refresh Services.'); }
    const result = record(decoded);
    if (result.errors) throw new Error('Railway refused this request. Check the project token and environment permissions.');
    return record(result.data);
  }

  async inspect(): Promise<ServiceList> {
    const token = record((await this.#query('query { projectToken { projectId environmentId } }')).projectToken);
    const id = label(token.environmentId);
    const data = await this.#query(`query Environment($id: String!) {
      environment(id: $id) { id name serviceInstances {
        edges { node { id serviceName latestDeployment { id status } } }
      } }
    }`, {id});
    const environment = record(data.environment);
    const edges = record(environment.serviceInstances).edges;
    if (environment.id !== id || !Array.isArray(edges)) throw new Error('Railway environment changed. Reconnect first.');
    const seen = new Set<string>();
    const components = edges.map((item: unknown): Component => {
      const service = record(record(item).node);
      const id = label(service.id);
      if (seen.has(id)) throw new Error('Railway returned duplicate service IDs. Refresh before making changes.');
      seen.add(id);
      const deployment = service.latestDeployment ? record(service.latestDeployment) : undefined;
      const status = deployment ? label(deployment.status) : 'not deployed';
      return {name: label(service.serviceName), id, status, health: '',
        revision: deployment ? label(deployment.id) : 'absent',
        operations: status === 'SUCCESS' ? ['restart', 'stop', 'update']
          : ['STOPPED', 'REMOVED', 'CRASHED', 'FAILED', 'SLEEPING'].includes(status) ? ['start'] : []};
    });
    return {provider: 'railway', identity: label(token.projectId) + '/' + id, name: label(environment.name),
      connected: true, components, detail: 'Railway · Project token held in memory until you disconnect or quit'};
  }

  async operate(revision: string, operation: Operation) {
    const method = operation === 'restart' ? 'deploymentRestart' : operation === 'stop' ? 'deploymentStop' : 'deploymentRedeploy';
    const fields = method === 'deploymentRedeploy' ? '{ id status }' : '';
    const data = await this.#query(`mutation Deploy($id: String!) { ${method}(id: $id) ${fields} }`, {id: revision});
    if (!data[method]) throw new Error('Railway did not acknowledge this action. Refresh before trying again.');
  }
}
