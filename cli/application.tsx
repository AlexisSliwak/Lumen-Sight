import {createInterface} from 'node:readline/promises';
import type {Command} from 'commander';
import {Command as CommanderCommand, CommanderError} from 'commander';
import {render} from 'ink';
import {Dashboard} from './dashboard.js';
import {
  collectDoctor,
  collectStatus,
  renderDoctor,
  renderStatus,
  updateStatusText,
  type DoctorReport,
} from './services/diagnostics.js';
import {createInstallerAdapter} from './services/installer.js';
import {
  ApplicationProcesses,
  GuideServer,
} from './services/processes.js';
import {
  defaultApplicationRoot,
  preferredInstallerKinds,
  resolveRuntimePaths,
  supportedArch,
  supportedPlatform,
  type RuntimePaths,
  type SupportedArch,
  type SupportedPlatform,
} from './services/platform-paths.js';
import {DirectoryUpdateSource} from './services/update-source.js';
import {UpdateService, type UpdateState} from './services/update-service.js';
import {lumenVersion, packageRoot} from './runtime.js';

interface JsonOption {
  readonly json?: boolean;
}

interface UpdateOptions {
  readonly yes?: boolean;
}

interface GuideOptions {
  readonly open?: boolean;
}

export interface CliDependencies {
  readonly version: string;
  readonly platform: SupportedPlatform;
  readonly arch: SupportedArch;
  readonly paths: RuntimePaths;
  readonly updates: UpdateService;
  readonly processes: ApplicationProcesses;
  readonly stdin: NodeJS.ReadStream;
  readonly stdout: NodeJS.WriteStream;
  readonly stderr: NodeJS.WriteStream;
  readonly environment: NodeJS.ProcessEnv;
  readonly collectDoctor: () => Promise<DoctorReport>;
}

export function createCliDependencies(): CliDependencies {
  const platform = supportedPlatform();
  const arch = supportedArch();
  const appRoot = defaultApplicationRoot(platform, packageRoot);
  const paths = resolveRuntimePaths({
    platform,
    arch,
    env: process.env,
    home: process.env.HOME ?? process.env.USERPROFILE ?? '',
    appRoot,
  });
  const updates = new UpdateService({
    source: new DirectoryUpdateSource(paths.updateFeed, {
      preferredKinds: preferredInstallerKinds(platform),
    }),
    installer: createInstallerAdapter(platform),
    currentVersion: lumenVersion,
    platform,
    arch,
    cacheDirectory: paths.cache,
  });
  const processes = new ApplicationProcesses({
    guide: new GuideServer(paths.guide),
    editorPath: paths.editor,
  });
  const diagnostics = () =>
    collectDoctor({version: lumenVersion, platform, arch, paths, updates});
  return {
    version: lumenVersion,
    platform,
    arch,
    paths,
    updates,
    processes,
    stdin: process.stdin,
    stdout: process.stdout,
    stderr: process.stderr,
    environment: process.env,
    collectDoctor: diagnostics,
  };
}

function writeLine(stream: NodeJS.WritableStream, value: string): void {
  stream.write(`${value}\n`);
}

async function confirmUpdate(dependencies: CliDependencies): Promise<boolean> {
  if (!dependencies.stdin.isTTY) {
    writeLine(
      dependencies.stderr,
      'lumen: confirmation requires an interactive terminal; pass --yes to continue.',
    );
    return false;
  }
  const prompt = createInterface({
    input: dependencies.stdin,
    output: dependencies.stdout,
  });
  try {
    const answer = await prompt.question(
      'Open the verified staged update installer? [y/N] ',
    );
    return answer.trim().toLowerCase() === 'y';
  } finally {
    prompt.close();
  }
}

function stateProgressText(state: UpdateState): string | undefined {
  if (state.status !== 'staging') return undefined;
  const percentage = state.progress.totalBytes === 0
    ? 100
    : Math.round(
        (state.progress.copiedBytes / state.progress.totalBytes) * 100,
      );
  return `Staging v${state.version} · ${percentage}%`;
}

export function createProgram(
  dependencies: CliDependencies,
  result: {exitCode: number},
): Command {
  const program = new CommanderCommand()
    .name('lumen')
    .description('LumenSight local operator command line')
    .version(dependencies.version)
    .option('--no-color', 'disable terminal color')
    .showHelpAfterError()
    .exitOverride()
    .configureOutput({
      writeOut: (value) => dependencies.stdout.write(value),
      writeErr: (value) => dependencies.stderr.write(value),
    });

  program.action(async () => {
    if (!dependencies.stdin.isTTY || !dependencies.stdout.isTTY) {
      const status = await collectStatus({
        version: dependencies.version,
        platform: dependencies.platform,
        arch: dependencies.arch,
        paths: dependencies.paths,
        updates: dependencies.updates,
      });
      writeLine(dependencies.stdout, renderStatus(status));
      return;
    }
    const noColor =
      program.opts<{color: boolean}>().color === false ||
      dependencies.environment.NO_COLOR !== undefined;
    const instance = render(
      <Dashboard
        version={dependencies.version}
        updates={dependencies.updates}
        processes={dependencies.processes}
        diagnostics={dependencies.collectDoctor}
        noColor={noColor}
      />,
      {
        stdin: dependencies.stdin,
        stdout: dependencies.stdout,
        exitOnCtrlC: false,
      },
    );
    await instance.waitUntilExit();
  });

  program
    .command('status')
    .description('show installed payload and update status')
    .option('--json', 'emit machine-readable JSON')
    .action(async (options: JsonOption) => {
      const status = await collectStatus({
        version: dependencies.version,
        platform: dependencies.platform,
        arch: dependencies.arch,
        paths: dependencies.paths,
        updates: dependencies.updates,
      });
      writeLine(
        dependencies.stdout,
        options.json ? JSON.stringify(status, null, 2) : renderStatus(status),
      );
    });

  program
    .command('doctor')
    .description('inspect the installed runtime and payload')
    .option('--json', 'emit machine-readable JSON')
    .action(async (options: JsonOption) => {
      const report = await dependencies.collectDoctor();
      writeLine(
        dependencies.stdout,
        options.json ? JSON.stringify(report, null, 2) : renderDoctor(report),
      );
      if (!report.healthy) result.exitCode = 1;
    });

  program
    .command('update')
    .description('stage and open the latest compatible installer')
    .option('-y, --yes', 'skip the interactive confirmation')
    .action(async (options: UpdateOptions) => {
      const checked = await dependencies.updates.check();
      if (checked.status === 'current') {
        writeLine(dependencies.stdout, updateStatusText(checked));
        return;
      }
      if (checked.status !== 'available') {
        writeLine(dependencies.stderr, updateStatusText(checked));
        result.exitCode = 1;
        return;
      }
      writeLine(
        dependencies.stdout,
        `Update available · v${checked.version}`,
      );
      let lastProgress = '';
      let confirmed = false;
      const finalState = await dependencies.updates.install({
        confirm: async () => {
          confirmed = options.yes || (await confirmUpdate(dependencies));
          return confirmed;
        },
        onState: (state) => {
          const progress = stateProgressText(state);
          if (progress && progress !== lastProgress) {
            lastProgress = progress;
            writeLine(dependencies.stdout, progress);
          }
        },
        beforeHandoff: () => dependencies.processes.stopAll(),
      });
      if (!confirmed && finalState.status === 'available') {
        writeLine(
          dependencies.stdout,
          'Update cancelled. The verified installer remains staged.',
        );
        if (!dependencies.stdin.isTTY && !options.yes) result.exitCode = 1;
        return;
      }
      writeLine(
        finalState.status === 'failed'
          ? dependencies.stderr
          : dependencies.stdout,
        updateStatusText(finalState),
      );
      if (finalState.status !== 'installing') result.exitCode = 1;
    });

  program
    .command('editor')
    .description('open the installed native home model editor')
    .action(async () => {
      try {
        await dependencies.processes.launchEditor();
        writeLine(dependencies.stdout, 'Home model opened.');
      } catch (error) {
        writeLine(
          dependencies.stderr,
          `lumen: unable to open the home model: ${
            error instanceof Error ? error.message : String(error)
          }`,
        );
        result.exitCode = 1;
      }
    });

  program
    .command('guide')
    .description('serve the packaged operator guide locally')
    .option('--no-open', 'serve without opening a browser')
    .action(async (options: GuideOptions) => {
      try {
        const url = await dependencies.processes.guide.start(options.open);
        writeLine(dependencies.stdout, `Lumen guide · ${url}`);
        writeLine(dependencies.stdout, 'Press Ctrl+C to stop.');
        await new Promise<void>((resolveSignal) => {
          const stop = () => {
            process.off('SIGINT', stop);
            process.off('SIGTERM', stop);
            resolveSignal();
          };
          process.once('SIGINT', stop);
          process.once('SIGTERM', stop);
        });
        await dependencies.processes.stopAll();
      } catch (error) {
        writeLine(
          dependencies.stderr,
          `lumen: unable to serve the guide: ${
            error instanceof Error ? error.message : String(error)
          }`,
        );
        result.exitCode = 1;
      }
    });

  return program;
}

export async function runCli(
  argv: readonly string[],
  dependencies = createCliDependencies(),
): Promise<number> {
  const result = {exitCode: 0};
  const program = createProgram(dependencies, result);
  try {
    await program.parseAsync([...argv], {from: 'user'});
  } catch (error) {
    if (error instanceof CommanderError) {
      return error.exitCode === 0 ? 0 : 2;
    }
    writeLine(
      dependencies.stderr,
      `lumen: ${error instanceof Error ? error.message : String(error)}`,
    );
    return 1;
  }
  return result.exitCode;
}
