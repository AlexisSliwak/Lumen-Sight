import {useEffect, useState} from 'react';
import {Box, Cable, CircleHelp, Cloud, Database, ExternalLink, HardDrive, KeyRound, Laptop, RefreshCw,
  Server, ShieldCheck, Unplug, Workflow} from 'lucide-react';
import type {Action, Operation, Provider, ServiceList} from './contracts';
import {message} from './forms';

const names: Record<Operation, string> = {start: 'Start', stop: 'Stop', restart: 'Restart', update: 'Update'};
function ServiceIcon({id}: {id: string}) {
  const Icon = id === 'postgres' || id === 'redis' ? Database : id === 'gateway' ? ShieldCheck :
    id === 'stack' ? Box : id === 'minio' ? HardDrive : id === 'worker' ? Workflow : Server;
  return <div className="symbol"><Icon size={19}/></div>;
}

export function Services({home, owner, act}: {home: string; owner: boolean; act: (a: Action) => void}) {
  const [provider, select] = useState<Provider>('local');
  const [services, set] = useState<ServiceList>();
  const [busy, working] = useState('');
  const [error, fail] = useState('');
  const local = provider === 'local';
  const list = services?.provider === provider ? services : undefined;
  async function perform(label: string, operation: () => Promise<ServiceList>) {
    working(label);
    fail('');
    try { set(await operation()); }
    catch (e) { fail(message(e)); }
    finally { working(''); }
  }
  function refresh() { void perform('Checking services', () => window.lumen.inspect(provider)); }
  useEffect(refresh, [provider]);
  return <section className="content">
    <div className="row spread">
      <div><span className="eyebrow">Infrastructure</span><h1>Services</h1></div>
      <button className="ghost" onClick={refresh} disabled={!!busy}><RefreshCw size={15}/> Refresh</button>
    </div>
    <div className="tabs">
      <button aria-pressed={local} onClick={() => select('local')} disabled={!!busy}>
        <Laptop size={16}/> This computer
      </button>
      <button aria-pressed={!local} onClick={() => select('railway')} disabled={!!busy}>
        <Cloud size={16}/> Railway
      </button>
    </div>
    <div className="card provider">
      <div className="row spread"><h2>{local ? 'Private hosting' : list?.name ?? 'Railway'}</h2>
        {!local && <button className="plain" onClick={() => act({key: 'railway', label: 'Railway'})}>
          Open Railway <ExternalLink size={15}/>
        </button>}
      </div>
      <p>{local ? 'Keep your coordinator and storage on this computer. Starting the private stack leaves camera processing off until you set up the controller.'
        : 'Manage deployments for one environment. The lighting controller stays at the property.'}</p>
      {!local && !list?.connected && <form className="link-form" autoComplete="off" onSubmit={event => {
        event.preventDefault();
        const field = new FormData(event.currentTarget).get('token');
        if (typeof field !== 'string') return;
        event.currentTarget.reset();
        void perform('Connecting to Railway', () => window.lumen.connectRailway(field));
      }}>
        <label>Railway project token<input name="token" type="password" required maxLength={4096} autoComplete="off"/></label>
        <button disabled={!!busy} className="primary"><KeyRound size={16}/> Connect</button>
      </form>}
      <div className="row spread wrap">
        <small>{list?.detail ?? (local ? 'Requires Docker with Compose and an unlocked keyring' : 'The token is kept in memory for this session only.')}</small>
        {!local && list?.connected && <button className="ghost" disabled={!!busy} onClick={() => {
          void perform('Disconnecting', async () => { await window.lumen.forgetRailway(); return window.lumen.inspect('railway'); });
        }}><Unplug size={15}/> Disconnect</button>}
      </div>
    </div>
    {error && <div className="notice" role="alert">{error}</div>}
    {busy && <div className="working" role="status">{busy}…</div>}
    <div className="list">
      {list?.components.map(service => {
        const online = service.status === 'running' || service.status === 'SUCCESS';
        return <div className="service line" key={service.id}>
          <ServiceIcon id={service.id}/>
          <div className="grow">
            <h3>{service.name}</h3>
            <small className={online && service.health !== 'unhealthy' ? 'mint' : ''}>
              {service.status.toLowerCase()}{service.health && ' · ' + service.health}
            </small>
          </div>
          <div className="row wrap">
            {service.id === 'edge' && home && owner && <button disabled={!!busy} onClick={() => act({key: 'edge', label: 'Controller'})}>
              <Cable size={15}/> Setup
            </button>}
            {service.operations.map(operation => {
              const label = !local && ['start', 'update'].includes(operation) ? 'Redeploy' : names[operation];
              return <button disabled={!!busy} key={operation}
                className={service.id === 'stack' && operation === 'start' ? 'primary' : 'ghost'}
                onClick={() => void perform(label + ' · ' + service.name,
                  () => window.lumen.operate(provider, list.identity, service.id, service.revision, operation))}>{label}</button>;
            })}
          </div>
        </div>;
      })}
    </div>
    <div className="row service-guide">
      <CircleHelp size={16}/>
      <small>{local ? 'The stack uses this app’s Docker project. The optional worker needs the pinned model and separate permission per camera.'
        : 'Use a project-scoped token. Redeploy requests another build of the selected deployment.'}</small>
      <button className="plain" onClick={() => act({key: 'guide', label: 'Guide'})}>Setup guide</button>
    </div>
  </section>;
}
