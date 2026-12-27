import {dialog, safeStorage, type BrowserWindow} from 'electron';
import {spawn} from 'node:child_process';
import {createHash, generateKeyPairSync, randomBytes, X509Certificate, createPrivateKey} from 'node:crypto';
import {createReadStream} from 'node:fs';
import {mkdir, readFile, rename, rm, stat, writeFile} from 'node:fs/promises';
import {isIP} from 'node:net';
import {dirname, join} from 'node:path';
import type {ServiceList} from './contracts';
import {
  bindController, checkPairingExpiry, controllerEnvironment, controllerTarget, launchController, prepareController, privateUrl,
  type BindController, type ServiceSettings as Settings,
} from './controller-setup';
import {Railway, localCommand, privateServices, record, verifyTarget} from './service-model';

const token = () => randomBytes(32).toString('base64url');
const project = 'lumensight-studio-';
const manifest = join(__dirname, 'compose.yaml');
const composeKeys = ['POSTGRES', 'SIGNING', 'OBJECTS', 'WORKER_SECRET', 'WORKER_KEY', 'PUBLIC_KEY'];
const requiredKeys = [...composeKeys, 'EDGE_KEY', 'EDGE_TOKEN'];
const mountKeys = ['CERT', 'KEY', 'MODEL', 'HOST', 'CONTROL'];
const vaultKeys = [...requiredKeys, ...mountKeys, 'HOME', 'PENDING_HOME', 'ENDPOINT', 'EDGE_SCOPE'];
const actions = {start: 'Start', restart: 'Restart', stop: 'Stop', update: 'Update'};

function settings(): Settings {
  const keys = generateKeyPairSync('x25519');
  return {
    POSTGRES: token(), SIGNING: token(), OBJECTS: token(), WORKER_SECRET: token(),
    WORKER_KEY: keys.privateKey.export({type: 'pkcs8', format: 'pem'}).toString(),
    PUBLIC_KEY: keys.publicKey.export({type: 'spki', format: 'pem'}).toString(),
    EDGE_KEY: randomBytes(32).toString('base64'), EDGE_TOKEN: token(),
  };
}

// Never log raw provider output, interpolate shell commands, or put credentials in argv.
// Run Compose with a fixed file and local Docker context independent of ambient overrides.
function docker(args: string[], env: Settings = {}, timeout = 15_000): Promise<string> {
  const processEnv: NodeJS.ProcessEnv = {COMPOSE_DISABLE_ENV_FILE: '1', ...env};
  for (const key of ['PATH', 'HOME', 'USERPROFILE', 'LOCALAPPDATA', 'APPDATA', 'SystemRoot',
      'TEMP', 'TMP', 'XDG_RUNTIME_DIR', 'DOCKER_CONFIG', 'LANG']) {
    if (process.env[key]) processEnv[key] = process.env[key];
  }
  return new Promise((resolve, reject) => {
    const child = spawn('docker', args, {shell: false, windowsHide: true, env: processEnv,
      cwd: __dirname, stdio: ['ignore', 'pipe', 'ignore']});
    const timer = setTimeout(() => {
      child.kill();
      reject(new Error('Docker timed out. Check container health and refresh before trying again.'));
    }, timeout);
    const chunks: Uint8Array[] = [];
    let size = 0;
    child.stdout.on('data', (part: Buffer) => {
      size += part.length;
      if (size > 1024 * 1024) {
        child.kill();
        reject(new Error('Unexpected Docker output size.'));
      } else chunks.push(part);
    });
    child.once('error', () => {
      clearTimeout(timer);
      reject(new Error('Install Docker with Compose and make it available to this computer.'));
    });
    child.once('close', code => {
      clearTimeout(timer);
      if (code !== 0) reject(new Error('Check Docker, image registry access, mounted files and available ports.'));
      else resolve(Buffer.concat(chunks).toString('utf8').trim());
    });
  });
}

async function context() {
  const name = await docker(['context', 'show']);
  if (!/^[\w][\w.-]{0,125}$/u.test(name)) throw new Error('Choose a local Docker context.');
  const address = await docker(['context', 'inspect', name, '--format', '{{.Endpoints.docker.Host}}']);
  if (!/^(unix|npipe):\/\//u.test(address)) throw new Error('Select a local Docker socket to manage this computer.');
  const engine = await docker(['--context', name, 'info', '--format', '{{.ID}}']);
  if (!engine) throw new Error('Start the Docker engine.');
  return {name, engine};
}

async function validateModel(file: string) {
  const metadata = record(JSON.parse(await readFile(join(__dirname, 'manifest.json'), 'utf8')));
  const model = Array.isArray(metadata.models)
    ? metadata.models.map(record).find(m => m.id === 'rtmo-s-body7-640') : undefined;
  const digest = createHash('sha256');
  if ((await stat(file)).size > 512 * 1024 * 1024) throw new Error('Choose the pinned RTMO model.');
  for await (const block of createReadStream(file)) digest.update(block);
  if (!model || digest.digest('hex') !== model.sha256) {
    throw new Error('Model integrity check failed. Select the RTMO-S file listed in the operator guide.');
  }
}

export class ServiceDesk {
  readonly #file: string;
  readonly #name: string;
  readonly #version: string;
  readonly #win: BrowserWindow;
  #remote?: Railway | undefined;
  #connecting: Railway | undefined;
  readonly #needsRefresh = new Set<string>();
  #busy = false;

  constructor(win: BrowserWindow, directory: string, version: string) {
    this.#win = win;
    this.#file = join(directory, 'services.vault');
    this.#name = project + createHash('sha256').update(this.#file).digest('hex').slice(0, 12);
    this.#version = 'v' + version;
  }

  async #exclusive<T>(work: () => Promise<T>): Promise<T> {
    if (this.#busy) throw new Error('A service change is still in progress.');
    this.#busy = true;
    try { return await work(); }
    finally { this.#busy = false; }
  }

  #requireProtection() {
    if (!safeStorage.isEncryptionAvailable() || (process.platform === 'linux' &&
        ['basic_text', 'unknown'].includes(safeStorage.getSelectedStorageBackend()))) {
      throw new Error('Unlock your OS keyring before managing private services.');
    }
  }

  async #read(): Promise<Settings | undefined> {
    const ciphertext = await readFile(this.#file).catch((error: unknown) => {
      if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return undefined;
      throw new Error('Could not open the protected service settings. Check your account permissions.');
    });
    if (!ciphertext) return undefined;
    this.#requireProtection();
    try {
      const data = record(JSON.parse(safeStorage.decryptString(ciphertext)));
      const result: Settings = {};
      for (const key of vaultKeys) {
        const value = data[key];
        if (typeof value === 'string') result[key] = value;
      }
      if (requiredKeys.some(key => !result[key])) throw new Error();
      return result;
    } catch {
      throw new Error('Cannot unlock existing service keys. Restore the original desktop account and keyring.');
    }
  }

  async #write(data: Settings, expiresAtMs?: number) {
    this.#requireProtection();
    await mkdir(dirname(this.#file), {recursive: true, mode: 0o700});
    const path = this.#file + '.' + token();
    try {
      const encrypted = safeStorage.encryptString(JSON.stringify(data));
      checkPairingExpiry(expiresAtMs);
      await writeFile(path, encrypted, {flag: 'wx', mode: 0o600});
      checkPairingExpiry(expiresAtMs);
      await rename(path, this.#file);
    } finally { await rm(path, {force: true}); }
  }

  #compose(name: string, data: Settings, args: string[], code = '') {
    const env: Settings = {STUDIO_VERSION: this.#version, STUDIO_CODE: code, ...controllerEnvironment(data)};
    for (const key of [...composeKeys, ...mountKeys]) {
      env['STUDIO_' + key] = data[key] ?? '';
    }
    if (data.CONTROL === privateUrl) {
      env.STUDIO_CA = '/trust/root.crt';
      env.STUDIO_INFERENCE_URL = 'https://127.0.0.1:8790/api/v2/infer';
    } else env.STUDIO_PUBLIC_KEY = '';
    return docker(['--context', name, 'compose', '-f', manifest, '-p', this.#name,
      '--profile', '*', ...args], env, args[0] === 'ps' ? 15_000 : 360_000);
  }

  async #local() {
    const {name, engine} = await context();
    const data = await this.#read();
    const output = await this.#compose(name, data ?? {}, ['ps', '--all', '--format', 'json']);
    if (!data) {
      const volumes = await docker(['--context', name, 'volume', 'ls', '--quiet',
        '--filter', 'label=com.docker.compose.project=' + this.#name]);
      if (volumes || (output && output !== '[]')) {
        throw new Error('Existing volumes have no service keys. Recover services.vault before starting.');
      }
    }
    const identity = [name, engine, this.#name].join('/');
    const list = privateServices(output, identity, data?.PENDING_HOME ? 'pending' : !!data?.HOME,
      !!data?.HOME && !!data.MODEL && data.CONTROL === privateUrl);
    return {name, data, list};
  }

  async #confirm(message: string, detail: string, action: string) {
    const answer = await dialog.showMessageBox(this.#win, {type: 'question', message, detail,
      buttons: ['Cancel', action], defaultId: 0, cancelId: 0, noLink: true});
    if (answer.response !== 1) throw new Error('Service change cancelled.');
  }

  async inspect(provider: string): Promise<ServiceList> {
    const pending = this.#needsRefresh.has(provider);
    let list: ServiceList;
    if (provider === 'local') list = (await this.#local()).list;
    else if (provider === 'railway') {
      const remote = this.#remote;
      list = remote ? await remote.inspect() : {provider, name: 'Railway', identity: '', components: [], connected: false,
        detail: 'Link a project token to inspect one Railway environment.'};
      if (remote !== this.#remote) throw new Error('The Railway session has ended.');
    } else throw new Error('Unknown service provider.');
    if (pending) this.#needsRefresh.delete(provider);
    return list;
  }

  async connectRailway(value: string) {
    return this.#exclusive(async () => {
      const provider = new Railway(value.trim());
      this.#connecting = provider;
      try {
        const list = await provider.inspect();
        if (this.#connecting !== provider) throw new Error('The Railway session has ended.');
        this.#remote?.disconnect();
        this.#remote = provider;
        this.#needsRefresh.delete('railway');
        return list;
      } finally { this.#connecting = undefined; }
    });
  }

  forgetRailway() {
    this.#connecting?.disconnect();
    this.#connecting = undefined;
    this.#remote?.disconnect();
    this.#remote = undefined;
    this.#needsRefresh.delete('railway');
  }

  async #change(provider: string, verb: string, send: () => Promise<unknown>) {
    let accepted = false;
    try {
      await send();
      accepted = true;
      return await this.inspect(provider);
    } catch {
      this.#needsRefresh.add(provider);
      const outcome = accepted ? 'was accepted, but the status check failed' : 'could not be confirmed';
      throw new Error(`${verb} ${outcome}. Refresh Services and check the current state before trying again.`);
    }
  }

  async operate(provider: string, identity: string, id: string, revision: string, operation: string) {
    return this.#exclusive(async () => {
      if (this.#needsRefresh.has(provider)) throw new Error('Refresh Services before making another change.');
      const list = await this.inspect(provider);
      const {item, action} = verifyTarget(list, identity, id, revision, operation);
      const local = provider === 'local';
      const verb = !local && (action === 'start' || action === 'update') ? 'Redeploy' : actions[action];
      const impact = !local ? 'This affects the linked Railway deployment and may incur usage charges.'
        : id === 'edge' ? 'Changing this controller can interrupt physical lighting automation.'
        : id === 'stack' ? 'Applies to the coordinator, gateway and storage. The controller stays independent.'
        : action === 'update' ? 'Pull the image for this release and recreate the service. Keep a backup of your data.'
        : 'Connected applications may temporarily lose this service.';
      await this.#confirm(`${verb} ${item.name}?`, `${list.name} · ${item.status}\n${impact}`, verb);
      if (local) {
        const current = await this.#local();
        verifyTarget(current.list, identity, id, revision, operation);
        const data = current.data ?? settings();
        if (!current.data) await this.#write(data);
        return this.#change(provider, verb, () =>
          this.#compose(current.name, data, localCommand(id, action, data.CONTROL === privateUrl)));
      } else {
        const remote = this.#remote;
        if (!remote) throw new Error('Reconnect the Railway environment.');
        verifyTarget(await remote.inspect(), identity, id, revision, operation);
        if (remote !== this.#remote) throw new Error('The Railway session has ended.');
        return this.#change(provider, verb, () => remote.operate(revision, action));
      }
    });
  }

  async #choose(title: string, extensions: string[], expiresAtMs?: number) {
    checkPairingExpiry(expiresAtMs);
    const result = await dialog.showOpenDialog(this.#win, {title, properties: ['openFile'],
      filters: [{name: title, extensions}]});
    const file = result.filePaths[0];
    if (result.canceled || !file) throw new Error('Setup cancelled.');
    checkPairingExpiry(expiresAtMs);
    return file;
  }

  async rebind(home: string, coordinator: string, bind: BindController): Promise<void> {
    return this.#exclusive(async () => {
      const control = controllerTarget(home, coordinator);
      const data = await this.#read();
      const confirmed = await bindController(data, home, control, bind);
      if (confirmed !== data) await this.#write(confirmed);
    });
  }

  async setupEdge(
    home: string, coordinator: string, code: string, address: string, bind: BindController, expiresAtMs?: number,
  ): Promise<void> {
    return this.#exclusive(async () => {
      checkPairingExpiry(expiresAtMs);
      const url = new URL(address);
      if (url.protocol !== 'https:' || url.port !== '7341' || url.username || url.password ||
          url.search || url.hash || url.pathname !== '/' || url.hostname.includes(':')) {
        throw new Error('Enter the controller HTTPS name on port 7341, with no path or credentials.');
      }
      const control = controllerTarget(home, coordinator);
      const local = await this.#local();
      const edge = local.list.components.find(c => c.id === 'edge');
      if (!edge) throw new Error('Refresh Services before pairing a controller.');
      const proposal = prepareController(local.data ?? settings(), home, control, edge.status);
      const gatewayReady = (list: ServiceList) => control !== privateUrl ||
        list.components.find(c => c.id === 'gateway')?.health === 'healthy';
      if (!gatewayReady(local.list)) {
        throw new Error('Start the private stack and wait for its secure gateway before pairing.');
      }
      const model = await this.#choose('Select the pinned RTMO-S pose model', ['onnx'], expiresAtMs);
      await validateModel(model);
      const cert = await this.#choose('Select the trusted controller certificate', ['crt', 'pem', 'cer'], expiresAtMs);
      const key = await this.#choose('Select the matching private key', ['key', 'pem'], expiresAtMs);
      const leaf = new X509Certificate(await readFile(cert));
      if (!(isIP(url.hostname) ? leaf.checkIP(url.hostname) : leaf.checkHost(url.hostname)) ||
          !leaf.checkPrivateKey(createPrivateKey(await readFile(key))) || Date.parse(leaf.validTo) <= Date.now() ||
          Date.parse(leaf.validFrom) > Date.now()) throw new Error('Check the certificate name, private key and validity dates.');
      checkPairingExpiry(expiresAtMs);
      const host = ['localhost', '127.0.0.1'].includes(url.hostname) ? '127.0.0.1' : '0.0.0.0';
      await this.#confirm('Pair a controller on this computer?',
        `Property ${home} · ${control}\n${url.origin}\n` +
        (proposal.switching ? 'Leave the previous unfinished setup stopped. Its separate volume and keys will be retained.\n' : '') +
        (edge.status === 'running' ? 'Replacing a running controller can interrupt lighting automation.\n' : '') +
        'Docker host networking is required. Mount the selected model and TLS files read-only. ' +
        (host === '0.0.0.0' ? 'Listen on all IPv4 interfaces. Restrict access to your trusted LAN.' : 'Listen only on loopback.'),
        'Pair controller');
      checkPairingExpiry(expiresAtMs);
      const current = await this.#local();
      if (current.list.identity !== local.list.identity || !gatewayReady(current.list) ||
          current.list.components.find(c => c.id === 'edge')?.revision !== edge.revision ||
          JSON.stringify(current.data) !== JSON.stringify(local.data)) {
        throw new Error('The controller or Docker environment changed. Reopen setup.');
      }
      const data: Settings = {...proposal.settings, CERT: cert, KEY: key, MODEL: model, HOST: host, ENDPOINT: url.origin};
      await launchController(data, home, control, {
        start: () => this.#compose(current.name, data, localCommand('edge', 'start', false), code),
        save: (value, deadline) => this.#write(value, deadline),
        bind,
      }, expiresAtMs);
    });
  }
}
