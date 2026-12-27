import {useEffect, useMemo, useRef, useState} from 'react';
import {ArrowLeft, Box, Cable, ChevronLeft, ChevronRight, CircleHelp, Cloud, Database, ExternalLink, HardDrive, KeyRound, Laptop,
  Pin, PinOff, RefreshCw, Search, Server, ShieldCheck, Unplug, Workflow} from 'lucide-react';
import type {Action, Component, Operation, Provider, ServiceList} from './contracts';
import {message} from './forms';
import {
  changeCounts, changeDescription, checkAdvice, compareServices, dockerLogCommand, inspected, inspectionFailed, matchesService, serviceChecks,
  serviceCondition, serviceStatus, toggleServicePin, type Inspection, type ServiceActivity,
} from './service-inspection';
import './service-inspection.css';

const names: Record<Operation, string> = {start: 'Start', stop: 'Stop', restart: 'Restart', update: 'Update'};
function ServiceIcon({id}: {id: string}) {
  const Icon = id === 'postgres' || id === 'redis' ? Database : id === 'gateway' ? ShieldCheck :
    id === 'minio' ? HardDrive : id === 'worker' ? Workflow : Server;
  return <div className="symbol"><Icon size={19}/></div>;
}

type Job = {kind: 'inspect' | 'change' | 'connect' | 'disconnect'; label: string};
type Jobs = Partial<Record<Provider, Job>>;
const exclusive = (jobs: Jobs) => Object.values(jobs).some(job => job.kind !== 'inspect');

// Only the mounted connection form owns the token field. Keep the last inspection
// for each provider while navigating, and retire pending results on sign-out.
export function useServiceDesk() {
  const pending = useRef<Jobs>({});
  const [jobs, show] = useState(pending.current);
  const [provider, choose] = useState<Provider>('local');
  const [reports, set] = useState<Partial<Record<Provider, Inspection>>>({});
  function working(next: Jobs) {
    pending.current = next;
    show(next);
  }
  function select(next: Provider) {
    if (!exclusive(pending.current)) choose(next);
  }
  function clear() {
    working({});
    choose('local');
    set({});
  }
  function togglePin() {
    const report = reports[provider];
    if (!report || pending.current[provider]) return;
    set(prior => prior[provider] === report ? {...prior, [provider]: toggleServicePin(report)} : prior);
  }
  async function perform(label: string, kind: Job['kind'], operation: () => Promise<ServiceList | void>) {
    // A slow Docker lookup must not prevent working in Railway. A confirmation or
    // credential change owns the controls until it finishes.
    if (pending.current[provider] || exclusive(pending.current)) return;
    const request = {kind, label};
    working({...pending.current, [provider]: request});
    try {
      const result = await operation();
      if (pending.current[provider] !== request) return;
      const at = Date.now();
      // Forgetting Railway is complete as soon as the protected session is retired.
      if (kind === 'disconnect') set(prior => ({...prior, railway: {activity: [], error: '', outcome: ''}}));
      else if (result && result.provider === provider) {
        set(prior => ({...prior, [provider]: inspected(prior[provider], result, at, kind === 'change' ? label : undefined)}));
      } else throw new Error('Could not confirm the service provider. Refresh and review the target.');
    } catch (e) {
      if (pending.current[provider] !== request) return;
      const at = Date.now();
      const error = message(e);
      set(prior => ({...prior, [provider]: inspectionFailed(prior[provider], error, at, label)}));
    } finally {
      if (pending.current[provider] === request) {
        const next = {...pending.current};
        delete next[provider];
        working(next);
      }
    }
  }
  return {provider, select, report: reports[provider], busy: jobs[provider]?.label ?? '', locked: exclusive(jobs),
    clear, perform, togglePin};
}

type Desk = ReturnType<typeof useServiceDesk>;
type Act = (action: Action) => void;

function ServiceActions({desk, list, service}: {desk: Desk; list: ServiceList; service: Component}) {
  const local = list.provider === 'local';
  return service.operations.map(operation => {
    const label = !local && (operation === 'start' || operation === 'update') ? 'Redeploy' : names[operation];
    return <button disabled={!!desk.busy || !!desk.report?.error} key={operation}
      aria-label={label + ' ' + service.name}
      className={local && service.id === 'stack' && operation === 'start' ? 'primary' : 'ghost'}
      onClick={() => void desk.perform(label + ' · ' + service.name, 'change',
        () => window.lumen.operate(list.provider, list.identity, service.id, service.revision, operation))}>{label}</button>;
  });
}

const localGuidance = new Map([
  ['coordinator', 'The coordinator needs PostgreSQL, Redis and the world archive. Check those services first and keep port 8787 free.'],
  ['gateway', 'The gateway needs a healthy coordinator and ports 8789 and 8790. Wait for a healthy gateway before pairing a local controller.'],
  ['postgres', 'PostgreSQL stores account and property records. Check storage space and the database volume before restarting.'],
  ['redis', 'Redis supports coordination. Check its volume and available memory if it keeps restarting.'],
  ['minio', 'The world archive stores property files. Verify the storage volume and free space. Keep a backup before updating.'],
  ['edge', 'Controller changes can interrupt lighting. An Owner can finish setup from Controller with the pinned model and a trusted TLS key pair.'],
  ['worker', 'The optional worker needs a local controller, the pinned model and a healthy gateway. Inference requires separate Owner approval per camera.'],
]);

function ServiceDetails({list, service, stale, expanded}: {
  list: ServiceList; service: Component; stale: boolean; expanded: boolean;
}) {
  const local = list.provider === 'local';
  const command = !stale && dockerLogCommand(list, service);
  const deployed = service.revision !== 'absent';
  return <details className="service-details" open={expanded}>
    <summary aria-label={'Details and logs for ' + service.name}><ChevronRight size={14}/> Details & logs</summary>
    {local ? <>
      <small>{localGuidance.get(service.id)}</small>
      {command ? <label>Last 50 log lines · Select and copy to your terminal
        <textarea rows={2} readOnly spellCheck={false} aria-label={'Docker log command for ' + service.name}
          onFocus={event => event.currentTarget.select()} onClick={event => event.currentTarget.select()} value={command}/>
      </label> : <small>{stale ? 'Refresh to confirm the log target.' : deployed ?
        'Inspect this container’s logs in Docker.' : 'No container was listed for this service.'}</small>}
    </> : <>
      <small>Project / environment · {list.identity}</small>
      <small>Service ID · {service.id}</small>
      {deployed ? <>
        <small>{stale ? 'Last known deployment' : 'Deployment'} · {service.revision}</small>
        <small>Open Railway and select this deployment in {list.name}. Check Build Logs for build failures and Deploy Logs for crashes.</small>
      </> : <small>No deployment was reported. Open Railway to check the environment and deploy this service.</small>}
    </>}
    {deployed && <small>Logs can contain private data. Remove credentials and identifiers before sharing.</small>}
  </details>;
}

function Activity({events}: {events: ServiceActivity[]}) {
  const rows = useMemo(() => events.map(({at, title, detail}, index) => {
    const time = new Date(at);
    return <li key={index}><time dateTime={time.toISOString()}>{time.toLocaleTimeString()}</time>
      <div>{title}<small>{detail}</small></div></li>;
  }), [events]);
  return <details className="service-activity">
    <summary><ChevronRight size={15}/>Recent activity · {events.length}</summary>
    <small>Last 20 checks and actions in this session. Refresh to compare service states.</small>
    <ol tabIndex={0} aria-label="Recent checks and actions">{rows}</ol>
  </details>;
}

const pageSize = 25;

function ReviewChecks({desk, selected, flagged, show, refresh}: {
  desk: Desk; selected: Component | undefined; flagged: Component[]; show: (item?: Component) => void; refresh: () => void;
}) {
  const stale = !!desk.report?.error;
  const index = flagged.findIndex(item => item.id === selected?.id);
  const previous = flagged[index - 1];
  const next = flagged[index + 1];
  // The inspection receipt distinguishes an accepted action from an uncertain
  // one, even when the full notice is above the visible part of the list.
  const event = desk.report?.activity[0];
  const title = stale ? (event ? event.title + ' · ' + event.detail : 'Status check failed') : !selected ? 'Service no longer listed' :
    index < 0 ? 'No longer flagged' : 'Check ' + (index + 1) + ' of ' + flagged.length + ' · ' + selected.name;
  const advice = stale ? 'Showing the last known status. Check again to refresh without repeating an action.' :
    !selected ? 'The latest inspection did not include this service.' :
    index < 0 ? 'Review the latest status below.' : checkAdvice(desk.provider, selected);
  return <div className="service-checks" data-step={stale || !selected ? 'refresh' : index < 0 ? 'done' : 'review'}>
    <div role="status">
      <h3 tabIndex={-1}>{title}</h3>
      <small>{advice}</small>
    </div>
    <div className="row wrap spread">
      <button className="plain" aria-label="Back to service list" onClick={() => show()}><ArrowLeft size={15}/>Back to service list</button>
      <div className="row wrap" role="group" aria-label="Review navigation">
        <button disabled={!!desk.busy} onClick={refresh}><RefreshCw size={15}/>{desk.busy ? 'Working…' : 'Check again'}</button>
        {!stale && (previous || next) && <>
          <button className="ghost" disabled={!previous} aria-label="Previous check" onClick={() => show(previous)}>
            <ChevronLeft size={15}/> Previous
          </button>
          <button className="ghost" disabled={!next} aria-label="Next check" onClick={() => show(next)}>
            Next <ChevronRight size={15}/>
          </button>
        </>}
      </div>
    </div>
  </div>;
}

function Inventory({list, desk, act, setup, refresh}: {
  list: ServiceList; desk: Desk; act: Act; setup: (() => void) | undefined; refresh: () => void;
}) {
  const [query, search] = useState('');
  const [filter, setFilter] = useState<'all' | 'review' | 'changes'>('all');
  const [page, select] = useState(0);
  // Keep the reviewed service stable if refresh reorders or resolves other checks.
  const [target, setTarget] = useState('');
  const inventory = useRef<HTMLElement>(null);
  const local = list.provider === 'local';
  const stale = !!desk.report?.error;
  const {all, flagged, title, advice, step, stopped} = useMemo(() => serviceChecks(list), [list]);
  const pinned = desk.report?.pinned;
  const changes = useMemo(() => pinned && compareServices(pinned.list, list), [pinned, list]);
  const counts = useMemo(() => changes && changeCounts(changes), [changes]);
  const selected = target ? all.find(item => item.id === target) : undefined;
  function applyFilter(next: typeof filter) {
    setFilter(next === filter ? 'all' : next);
    select(0);
  }
  function showCheck(item?: Component) {
    setTarget(item?.id ?? '');
    requestAnimationFrame(() => {
      const element = inventory.current?.querySelector<HTMLElement>(item ? '.service-checks h3' : '.service-checks button, input');
      (element ?? inventory.current)?.focus({preventScroll: true});
      inventory.current?.scrollIntoView({block:'start'});
    });
  }
  const matches = useMemo(() => {
    const rows = filter === 'review' ? flagged : filter === 'changes' && changes ?
      Array.from(changes.values(), change => change.service) : all;
    if (!query.trim()) return rows;
    return rows.filter(item => {
      const change = filter === 'changes' && changes?.get(item.id);
      return matchesService(item, query) || (change && change.kind === 'changed' && matchesService(change.previous, query));
    });
  }, [all, flagged, changes, filter, query]);
  const pages = Math.ceil(matches.length / pageSize);
  const current = Math.max(0, Math.min(page, pages - 1));
  const visible = target ? (selected ? [selected] : []) : matches.slice(current * pageSize, (current + 1) * pageSize);
  const awaitingCheck = pinned?.list === list && pinned.checkedAt === desk.report?.checkedAt;
  let empty = 'No services match these filters.';
  if (!query.trim() && filter === 'changes') {
    empty = awaitingCheck ? 'Refresh to compare another check.' :
      stale ? 'The last known check matches the pin.' : 'No changes since the pinned check.';
  } else if (!all.length) empty = 'No services were reported in this inspection.';
  else if (!query.trim() && filter === 'review') empty = 'No services flagged in this inspection.';
  const pinButton = <button className="plain" disabled={!!desk.busy || (stale && !pinned)}
    aria-label={pinned ? 'Clear pin' : 'Pin check'}
    title={pinned ? 'Forget this comparison' : 'Compare this check with later results in this session'}
    onClick={() => {if (filter === 'changes') applyFilter('all'); desk.togglePin();}}>
    {pinned ? <><PinOff size={15}/>Clear pin</> : <><Pin size={15}/>Pin check</>}
  </button>;
  if (!all.length && !target && !pinned) return <section ref={inventory} tabIndex={-1} aria-label="Service status">
    <p role="status">{local ? 'No services were reported.' : 'This environment returned no services. Check the project and environment in Railway.'}</p>
    {!local && pinButton}
  </section>;
  return <section className="service-inventory" aria-label="Service status" ref={inventory}
    onKeyDown={event => {
      if (target && event.key === 'Escape' && !event.nativeEvent.isComposing) showCheck();
    }}>
    {target ? <ReviewChecks desk={desk} selected={selected} flagged={flagged} show={showCheck} refresh={refresh}/>
      : !stale && <div className="service-checks row wrap spread" data-step={step}>
      <div className="grow" role="status">
        <h3>{title}</h3>
        <small>{advice}</small>
      </div>
      {step === 'review' && <button onClick={() => showCheck(flagged[0])}>Review checks <ChevronRight size={15}/></button>}
      {step === 'refresh' && <button disabled={!!desk.busy} onClick={refresh}><RefreshCw size={15}/>Check again</button>}
      {step === 'account' && <button disabled={!!desk.busy} onClick={() => act({key:'account', label:'Account'})}>Open Account <ChevronRight size={15}/></button>}
      {step === 'guide' && <button onClick={() => act({key:'guide', label:'Guide'})}>Setup guide <ChevronRight size={15}/></button>}
    </div>}
    {!target && <div className="row wrap">
      <label className="search grow"><Search size={16}/>
        <input type="search" value={query} maxLength={256}
          placeholder={filter === 'changes' ? 'Filter current or pinned results' : 'Filter by service, ID or status'}
          aria-label="Filter services" onChange={event => {search(event.currentTarget.value); select(0);}}/>
      </label>
      <button className="ghost" aria-pressed={filter === 'review'} onClick={() => applyFilter('review')}>Needs review · {flagged.length}</button>
      {pinButton}
      <small role="status">{matches.length} of {filter === 'changes' && changes ? changes.size : all.length} {pages > 1 ? 'matched' : 'shown'}</small>
    </div>}
    {!target && pinned && changes && <div className="service-comparison row wrap" aria-label="Pinned service check" role="group">
      <div className="grow" role="status">
        <strong>Pinned check · {new Date(pinned.checkedAt).toLocaleString()}</strong>
        <small>{stale && 'Last known · '}{counts || (awaitingCheck ?
          'Refresh after a change to compare results.' : 'No differences from the pinned check.')}</small>
      </div>
      <button className="ghost" aria-pressed={filter === 'changes'} onClick={() => applyFilter('changes')}>
        Changes only · {changes.size}
      </button>
    </div>}
    {!target && pages > 1 && <div className="row wrap" role="group" aria-label="Service pages">
      <button disabled={!current} onClick={() => select(current - 1)}>Previous</button>
      <small role="status">Page {current + 1} of {pages}</small>
      <button disabled={current + 1 === pages} onClick={() => select(current + 1)}>Next</button>
    </div>}
    {visible.length ? <div className="list">
      {visible.map(service => {
        const change = changes?.get(service.id);
        if (change?.kind === 'missing') return <div key={service.id} className="service-entry service-missing">
          <div className="service line">
            <ServiceIcon id={local ? service.id : ''}/>
            <div className="grow">
              <h3>{service.name}</h3>
              <small>{stale && 'Last known · '}No longer listed · Pinned status was {serviceStatus(service)}</small>
            </div>
          </div>
        </div>;
        const condition = serviceCondition(list.provider, service, stopped);
        const tone = stale ? '' : condition === 'review' ? 'amber' : condition === 'healthy' || condition === 'deployed' ? 'mint' : '';
        return <div key={service.id} className="service-entry">
          <div className="service line">
            <ServiceIcon id={local ? service.id : ''}/>
            <div className="grow">
              <h3>{service.name}</h3>
              <small className={tone}>{stale && 'Last known · '}{serviceStatus(service)}
                {local && condition === 'review' && service.status === 'running' && !service.health && ' · health not reported'}
                {condition === 'optional' && ' · optional'}</small>
              {change && <small className="service-change">Since pin · {changeDescription(list.provider, change)}</small>}
            </div>
            <div className="row wrap">
              {local && service.id === 'edge' && setup && <button disabled={!!desk.busy || stale} onClick={setup}>
                <Cable size={15}/> Setup
              </button>}
              <ServiceActions desk={desk} list={list} service={service}/>
            </div>
          </div>
          <ServiceDetails list={list} service={service} stale={stale} expanded={!!target}/>
        </div>;
      })}
    </div> : !target && <div className="row wrap spread card">
      <p>{empty}</p>
      {(filter !== 'all' || query.trim()) && <button onClick={() => {search(''); applyFilter('all');}}>Clear filters</button>}
    </div>}
  </section>;
}

export function Services({home, owner, act, desk}: {
  home: string; owner: boolean; act: Act; desk: Desk;
}) {
  const {provider, select, busy, locked, report, perform} = desk;
  const local = provider === 'local';
  const {list, error, outcome, checkedAt, activity} = report ?? {};
  const stack = local && list?.components.find(item => item.id === 'stack');
  function refresh() { void perform('Checking services', 'inspect', () => window.lumen.inspect(provider)); }
  useEffect(() => {
    if (!list || (!error && !outcome)) refresh();
  }, [provider]);
  return <section className="content services-page">
    <div className="row spread">
      <div><span className="eyebrow">Infrastructure</span><h1>Services</h1></div>
      <button className="ghost" onClick={refresh} disabled={!!busy}><RefreshCw size={15}/> Refresh</button>
    </div>
    <div className="row wrap spread">
      <div className="tabs" role="group" aria-label="Service provider">
        <button aria-pressed={local} onClick={() => select('local')} disabled={locked}>
          <Laptop size={16}/> This computer
        </button>
        <button aria-pressed={!local} onClick={() => select('railway')} disabled={locked}>
          <Cloud size={16}/> Railway
        </button>
      </div>
      {checkedAt !== undefined && <small>{error ? 'Last known' : 'Last checked'} · {new Date(checkedAt).toLocaleString()}</small>}
    </div>
    <div className="card provider">
      <div className="row spread wrap">
        <h2 className="row">{local ? <><Box size={19}/> Private stack</> : list?.name ?? 'Railway'}</h2>
        {!local && <button className="plain" onClick={() => act({key: 'railway', label: 'Railway'})}>
          Open Railway <ExternalLink size={15}/>
        </button>}
        {list && stack && <div className="row wrap">
          <strong>{error && 'Last known · '}{stack.status}</strong>
          <ServiceActions desk={desk} list={list} service={stack}/>
        </div>}
      </div>
      <p>{local ? 'Start the coordinator, gateway and storage here. Stop also stops the optional worker. The lighting controller runs independently.'
        : 'Review deployments for one environment. Deployment status alone cannot confirm service health. The lighting controller stays at the property.'}</p>
      {!local && report && !list?.connected && <form className="link-form" autoComplete="off" onSubmit={event => {
        event.preventDefault();
        const field = new FormData(event.currentTarget).get('token');
        if (typeof field !== 'string') return;
        void perform('Connecting to Railway', 'connect', () => window.lumen.connectRailway(field));
      }}>
        <label>Railway project token<input name="token" type="password" disabled={!!busy} required maxLength={4096} autoComplete="off"/></label>
        <button disabled={!!busy} className="primary"><KeyRound size={16}/> Connect</button>
      </form>}
      <div className="row spread wrap">
        <small>{list?.detail ?? (local ? 'Requires Docker with Compose and an unlocked keyring.' : '')}
          {!local && !list?.connected && ' The token stays in memory until you disconnect or quit.'}</small>
        {!local && list?.connected && <button className="ghost" disabled={!!busy} onClick={() => {
          void perform('Disconnecting', 'disconnect', () => window.lumen.forgetRailway());
        }}><Unplug size={15}/> Disconnect</button>}
      </div>
      {activity && activity.length > 0 && <Activity key={provider + '/' + list?.identity} events={activity}/>}
    </div>
    {error && <div className="notice" role="alert">
      {error}
      <div className="row wrap">
        <button onClick={refresh} disabled={!!busy}><RefreshCw size={15}/>Refresh status</button>
        {local && <button className="plain" onClick={() => act({key:'doctor', label:'Installation diagnostics'})}>Installation diagnostics</button>}
      </div>
    </div>}
    {busy && <div className="working" role="status">{busy}…</div>}
    {!busy && outcome && <div className="working" role="status">{outcome}</div>}
    {list?.connected && <Inventory key={provider + '/' + list.identity} list={list} desk={desk} act={act} refresh={refresh}
      setup={home && owner ? () => act({key: 'edge', label: 'Controller'}) : undefined}/>}
    <div className="row service-guide">
      <CircleHelp size={16}/>
      <small>{local ? 'Check that all five stack services are running and the gateway is healthy. The worker needs separate permission per camera.'
        : 'Use a project-scoped token. Redeploy requests another build of the selected deployment.'}</small>
      <button className="plain" onClick={() => act({key: 'guide', label: 'Guide'})}>Setup guide</button>
    </div>
  </section>;
}
