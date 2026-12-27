import {contextBridge, ipcRenderer, type IpcRendererEvent} from 'electron';
import type {Dashboard, Feed, SettingsState, StudioReply} from './contracts';

async function invoke<T>(channel: string, ...values: unknown[]): Promise<T> {
  const reply: StudioReply<T> = await ipcRenderer.invoke(channel, ...values);
  if (!reply.ok) throw new Error(reply.message);
  return reply.value;
}

const lumen: Dashboard = {
  settings: (action, value) => invoke('settings', action, value),
  watchSettings: listener => {
    const receive = (_event: IpcRendererEvent, state: SettingsState) => listener(state);
    ipcRenderer.on('settings-change', receive);
    return () => { ipcRenderer.removeListener('settings-change', receive); };
  },
  support: kind => invoke('support', kind),
  request: input => invoke('workspace', input),
  watch: listener => {
    const receive = (_event: IpcRendererEvent, feed: Feed) => listener(feed);
    ipcRenderer.on('feed', receive);
    return () => { ipcRenderer.removeListener('feed', receive); };
  },
  plan: home => invoke('plan', home),
  sight: home => invoke('sight', home),
  readiness: (home, local) => invoke(local ? 'local-readiness' : 'readiness', home),
  frame: (home, camera) => invoke('frame', home, camera),
  pause: (home, revision, edgeId) => invoke('pause', home, revision, edgeId),
  restore: (home, revision, digest) => invoke('restore', home, revision, digest),
  inspect: provider => {
    if (provider !== 'local' && provider !== 'railway') return Promise.reject(new Error('Unknown service provider.'));
    return invoke(provider === 'local' ? 'inspect-local' : 'inspect-railway');
  },
  operate: (...args) => invoke('operate', ...args),
  connectRailway: token => invoke('railway', token),
  forgetRailway: () => invoke('forget'),
  setupEdge: (home, pairingCode, url) => invoke('edge-setup', home, pairingCode, url),
  rebind: home => invoke('edge-rebind', home),
  open: tool => invoke('open', tool),
};
contextBridge.exposeInMainWorld('lumen', lumen);
