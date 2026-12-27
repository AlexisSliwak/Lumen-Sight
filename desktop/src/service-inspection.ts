import type {Component, Provider, ServiceList} from './contracts';

export interface ServiceActivity {
  at: number;
  title: string;
  detail: string;
}

export interface Inspection {
  list?: ServiceList;
  checkedAt?: number;
  activity: ServiceActivity[];
  error: string;
  outcome: string;
}

export function servicesIn(list: ServiceList) {
  return list.provider === 'local' ? list.components.filter(item => item.id !== 'stack') : list.components;
}

export function serviceStatus(service: Component) {
  return service.status.toLowerCase() + (service.health ? ' · ' + service.health : '');
}

export function serviceCondition(provider: Provider, service: Component) {
  if (provider === 'railway') return service.status === 'SUCCESS' ? 'deployed' : 'review';
  const optional = service.id === 'worker' || service.id === 'edge';
  if ((optional && service.status === 'setup needed') ||
      (service.id === 'worker' && service.status === 'not started')) return 'optional';
  if (service.status !== 'running' || (optional && !service.operations.includes('restart'))) return 'review';
  if (optional && !service.health) return 'running';
  return service.health === 'healthy' ? 'healthy' : 'review';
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

function changes(previous: ServiceList | undefined, next: ServiceList) {
  const items = servicesIn(next);
  if (!previous) return items.length + (items.length === 1 ? ' service inspected' : ' services inspected');
  const before = new Map(servicesIn(previous).map(item => [item.id, item]));
  const descriptions: string[] = [];
  let count = 0;
  for (const item of items) {
    const prior = before.get(item.id);
    before.delete(item.id);
    if (prior && prior.revision === item.revision && prior.name === item.name &&
        prior.status === item.status && prior.health === item.health) continue;
    count++;
    if (descriptions.length === 3) continue;
    const change = !prior ? 'appeared' : prior.name !== item.name ? 'was ' + prior.name :
      serviceStatus(prior) !== serviceStatus(item) ? serviceStatus(prior) + ' → ' + serviceStatus(item) :
      next.provider === 'railway' ? 'new deployment' : 'container changed';
    descriptions.push(item.name + ' · ' + change);
  }
  for (const item of before.values()) {
    if (descriptions.length === 3) break;
    descriptions.push(item.name + ' · no longer listed');
  }
  count += before.size;
  if (count > descriptions.length) descriptions.push('+' + (count - descriptions.length) + ' more');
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
  return {list, checkedAt: at, activity, error: '',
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
