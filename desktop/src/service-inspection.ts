import type {Component, Provider, ServiceList} from './contracts';

export interface ServiceActivity {
  at: number;
  title: string;
  detail: string;
}

export interface Inspection {
  list?: ServiceList;
  checkedAt?: number;
  pinned?: {list: ServiceList; checkedAt: number};
  activity: ServiceActivity[];
  error: string;
  outcome: string;
}

export function toggleServicePin(report: Inspection): Inspection {
  if (report.pinned) {
    const {pinned, ...rest} = report;
    return rest;
  }
  const {list, checkedAt, error} = report;
  if (error || !list?.connected || checkedAt === undefined) return report;
  return {...report, pinned: {list, checkedAt}};
}

export function servicesIn(list: ServiceList) {
  return list.provider === 'local' ? list.components.filter(item => item.id !== 'stack') : list.components;
}

export function serviceStatus(service: Component) {
  return service.status.toLowerCase() + (service.health ? ' · ' + service.health : '');
}

export function serviceCondition(provider: Provider, service: Component, stackStopped = false) {
  if (provider === 'railway') return service.status === 'SUCCESS' ? 'deployed' : 'review';
  const optional = service.id === 'worker' || service.id === 'edge';
  if ((optional && service.status === 'setup needed') ||
      (service.id === 'worker' && (service.status === 'not started' || (stackStopped && service.status === 'exited')))) return 'optional';
  if (service.status !== 'running' || (optional && !service.operations.includes('restart'))) return 'review';
  if (optional && !service.health) return 'running';
  return service.health === 'healthy' ? 'healthy' : 'review';
}

// Follow the private Compose dependencies. The controller and worker do not
// contribute to the five-service health count.
const storage = ['postgres', 'redis', 'minio'];
const stack = [...storage, 'coordinator', 'gateway'];

function priority(provider: Provider, item: Component, stopped: boolean) {
  if (provider === 'railway') return item.status === 'FAILED' || item.status === 'CRASHED' ? 0 : 1;
  // A controller can use a hosted coordinator while the private stack is off.
  if (stopped && !stack.includes(item.id)) return -1;
  if (storage.includes(item.id)) return item.status === 'running' && item.health === 'starting' ? 1 : 0;
  return item.id === 'coordinator' ? 2 : item.id === 'gateway' ? 3 : item.id === 'edge' ? 4 : 5;
}

export function checkAdvice(provider: Provider, item: Component) {
  if (provider === 'railway') {
    switch (item.status) {
      case 'FAILED': return 'Check Build Logs in Railway, then Deploy Logs if the build succeeded.';
      case 'CRASHED': return 'Check Deploy Logs in Railway before redeploying.';
      case 'not deployed': return 'Open Railway to check this environment and deploy the service.';
      case 'STOPPED': case 'REMOVED': case 'SLEEPING':
        return 'Check whether this service should be running before you redeploy it.';
      default: return 'Check the latest deployment in Railway, then refresh here.';
    }
  }
  if (item.status === 'running' && item.health === 'starting') return 'Wait for the check to finish, then refresh.';
  if (stack.includes(item.id)) {
    if (item.status === 'not started') return 'Use Start on the private stack to include its dependencies.';
    if (item.status === 'running' && !item.health) return 'Docker did not report health. Check again before continuing setup.';
  }
  if (storage.includes(item.id)) return 'Check storage before the coordinator and gateway.';
  if (item.id === 'coordinator') return 'Check the coordinator before the secure gateway.';
  if (item.id === 'gateway') return 'Check the gateway before pairing with the private stack.';
  if (item.id === 'edge') return 'Check the property and controller binding before interrupting local lighting.';
  return 'Check whether the optional inference worker should be running.';
}

interface ServiceChecks {
  all: Component[];
  flagged: Component[];
  stopped: boolean;
  title: string;
  advice: string;
  step: 'refresh' | 'guide' | 'review' | 'account';
}

export function serviceChecks(list: ServiceList): ServiceChecks {
  const all = servicesIn(list);
  const local = list.provider === 'local';
  const base = local ? all.filter(item => stack.includes(item.id)) : [];
  const stopped = local && base.length === stack.length &&
    base.every(item => ['not started', 'created', 'exited'].includes(item.status));
  const flagged = all.filter(item => serviceCondition(list.provider, item, stopped) === 'review')
    .sort((a, b) => priority(list.provider, a, stopped) - priority(list.provider, b, stopped));
  if (!all.length || (local && base.length !== stack.length)) {
    return {all, flagged, stopped, title: 'Incomplete service list', step: 'refresh', advice: 'Refresh to check the missing services.'};
  }
  if (stopped && flagged.length === base.length) {
    const fresh = base.every(item => item.status === 'not started');
    return {all, flagged, stopped, title: fresh ? 'Before you start' : 'Private stack stopped', step: 'guide',
      advice: 'Unlock your keyring, check access to ghcr.io and make sure ports 8787, 8789 and 8790 are available. Start the private stack to launch all five services together.'};
  }
  const healthy = base.filter(item => serviceCondition('local', item) === 'healthy').length;
  const title = local ? healthy + ' of ' + stack.length + ' stack services healthy' :
    'Deployment succeeded for ' + (all.length - flagged.length) + ' of ' + all.length + (all.length === 1 ? ' service' : ' services');
  const first = flagged[0];
  if (first) {
    const advice = first.name + ' · ' + serviceStatus(first) + '. ' + checkAdvice(list.provider, first);
    return {all, flagged, stopped, title, step: 'review', advice};
  }
  return {all, flagged, stopped, title, step: 'account', advice: local ?
    'For local sign-in, check that Account uses http://127.0.0.1:8787.' :
    'For a hosted coordinator, check its public HTTPS address in Account.'};
}

export function matchesService(service: Component, query: string) {
  const target = service.revision === 'absent' ? '' : service.revision.split('/', 1)[0];
  const text = [service.name, service.id, target, serviceStatus(service)].join(' ').toLowerCase();
  return query.toLowerCase().trim().split(/\s+/u).every(term => text.includes(term));
}

// The local desk prefixes an identity with its Docker context and a revision with
// its container ID. Only expose a command for unambiguous, shell-safe values.
export function dockerLogCommand(list: ServiceList, service: Component) {
  if (list.provider !== 'local' || service.id === 'stack') return;
  const context = /^(\w[\w.-]{0,125})\//u.exec(list.identity)?.[1];
  const container = /^([a-f0-9]{12}|[a-f0-9]{64})\//u.exec(service.revision)?.[1];
  return context && container ? 'docker --context ' + context + ' logs --tail 50 --timestamps ' + container : undefined;
}

type ServiceChange =
  | {kind: 'added'; service: Component}
  | {kind: 'missing'; service: Component}
  | {kind: 'changed'; service: Component; previous: Component};

export function compareServices(previous: ServiceList, next: ServiceList) {
  const changes = new Map<string, ServiceChange>();
  if (previous === next || !previous.connected || !next.connected ||
      previous.provider !== next.provider || previous.identity !== next.identity) return changes;
  const before = new Map(servicesIn(previous).map(item => [item.id, item]));
  for (const item of servicesIn(next)) {
    const prior = before.get(item.id);
    before.delete(item.id);
    if (prior && prior.revision === item.revision && prior.name === item.name &&
        prior.status === item.status && prior.health === item.health) continue;
    changes.set(item.id, prior ? {kind:'changed', service:item, previous:prior} : {kind:'added', service:item});
  }
  for (const item of before.values()) changes.set(item.id, {kind:'missing', service:item});
  return changes;
}

export function changeDescription(provider: Provider, change: ServiceChange) {
  if (change.kind === 'added') return 'newly listed';
  if (change.kind === 'missing') return 'no longer listed';
  const {previous, service} = change;
  const parts = [];
  if (previous.name !== service.name) parts.push('was ' + previous.name);
  const before = serviceStatus(previous);
  const after = serviceStatus(service);
  if (before !== after) parts.push(before + ' → ' + after);
  if (previous.revision !== service.revision) {
    // Docker includes health and state in its revision. A health change alone
    // does not mean the container was replaced.
    if (previous.revision === 'absent') parts.push(provider === 'local' ? 'container now listed' : 'deployment now listed');
    else if (service.revision === 'absent') parts.push(provider === 'local' ? 'container absent' : 'no deployment listed');
    else if (provider === 'railway') parts.push('new deployment');
    else if (previous.revision.split('/', 1)[0] !== service.revision.split('/', 1)[0]) parts.push('container changed');
  }
  return parts.join(' · ') || 'service details changed';
}

export function changeCounts(changes: ReadonlyMap<string, ServiceChange>) {
  const counts = {changed: 0, added: 0, missing: 0};
  for (const change of changes.values()) counts[change.kind]++;
  return [counts.changed && counts.changed + ' changed', counts.added && counts.added + ' newly listed',
    counts.missing && counts.missing + ' no longer listed'].filter(Boolean).join(' · ');
}

function changes(previous: ServiceList | undefined, next: ServiceList) {
  if (!previous) {
    const count = servicesIn(next).length;
    return count + (count === 1 ? ' service inspected' : ' services inspected');
  }
  const compared = compareServices(previous, next);
  const descriptions: string[] = [];
  for (const entry of compared.values()) {
    if (descriptions.length === 3) break;
    descriptions.push(entry.service.name + ' · ' + changeDescription(next.provider, entry));
  }
  if (compared.size > descriptions.length) descriptions.push('+' + (compared.size - descriptions.length) + ' more');
  return descriptions.join('\n') || 'No changes since the previous check';
}

function recent(prior: Inspection | undefined, event: ServiceActivity) {
  return [event, ...(prior?.activity ?? []).slice(0, 19)];
}

export function inspected(prior: Inspection | undefined, list: ServiceList, at: number, action?: string): Inspection {
  if (!list.connected) return {list, activity: [], error: '', outcome: ''};
  const same = prior?.list?.provider === list.provider && prior.list.identity === list.identity ? prior : undefined;
  const activity = recent(same, {at, title: action ? action + ' accepted' : 'Status checked',
    detail: changes(same?.list, list)});
  return {list, checkedAt: at, activity, error: '', ...(same?.pinned && {pinned: same.pinned}),
    outcome: action ? action + ' accepted. Review the latest status below.' : ''};
}

export function inspectionFailed(prior: Inspection | undefined, error: string, at: number, action: string): Inspection {
  // Only the native confirmation dialog produces this exact result, before any mutation.
  if (error === 'Service change cancelled.' && prior?.list?.connected && !prior.error) {
    const activity = recent(prior, {at, title: action, detail: 'Cancelled · No change was sent'});
    return {...prior, activity, outcome: action + ' cancelled. No change was sent.'};
  }
  // Never retain an exception (which may include provider output) in the activity log.
  const accepted = /^(?:Start|Stop|Restart|Redeploy|Update) was accepted, but the status check failed\./u.test(error);
  const detail = accepted ? 'Accepted · Status check failed' : 'Refresh required before making changes';
  const activity = recent(prior, {at, title: action, detail});
  return {...prior, error, activity, outcome: ''};
}
