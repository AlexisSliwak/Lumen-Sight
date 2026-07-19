import {spawn, type ChildProcess, type SpawnOptions} from 'node:child_process';
import type {InstallerKind, SupportedPlatform} from './platform-paths.js';

export interface InstallerInvocation {
  readonly command: string;
  readonly args: readonly string[];
  readonly options: SpawnOptions;
}

export interface InstallerAdapter {
  invocation(installerPath: string, kind: InstallerKind): InstallerInvocation;
  handoff(installerPath: string, kind: InstallerKind): Promise<void>;
}

export type SpawnInstaller = (
  command: string,
  args: readonly string[],
  options: SpawnOptions,
) => ChildProcess;

function launchAndResolve(
  invocation: InstallerInvocation,
  spawnInstaller: SpawnInstaller,
): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawnInstaller(
      invocation.command,
      invocation.args,
      invocation.options,
    );
    child.once('error', reject);
    child.once('spawn', () => {
      child.unref();
      resolve();
    });
  });
}

abstract class BaseInstallerAdapter implements InstallerAdapter {
  protected readonly spawnInstaller: SpawnInstaller;

  constructor(spawnInstaller: SpawnInstaller = spawn) {
    this.spawnInstaller = spawnInstaller;
  }

  abstract invocation(
    installerPath: string,
    kind: InstallerKind,
  ): InstallerInvocation;

  async handoff(installerPath: string, kind: InstallerKind): Promise<void> {
    await launchAndResolve(
      this.invocation(installerPath, kind),
      this.spawnInstaller,
    );
  }
}

export class WindowsInstallerAdapter extends BaseInstallerAdapter {
  override invocation(
    installerPath: string,
    kind: InstallerKind,
  ): InstallerInvocation {
    if (kind !== 'msi') {
      throw new Error(`Windows cannot install a ${kind} package.`);
    }
    return {
      command: 'msiexec.exe',
      args: ['/i', installerPath, '/passive', '/norestart'],
      options: {
        detached: true,
        stdio: 'ignore',
        windowsHide: false,
      },
    };
  }
}

export class MacInstallerAdapter extends BaseInstallerAdapter {
  override invocation(
    installerPath: string,
    kind: InstallerKind,
  ): InstallerInvocation {
    if (kind !== 'pkg') {
      throw new Error(`macOS cannot install a ${kind} package.`);
    }
    return {
      command: 'open',
      args: ['-a', 'Installer', installerPath],
      options: {
        detached: true,
        stdio: 'ignore',
      },
    };
  }
}

export class LinuxInstallerAdapter extends BaseInstallerAdapter {
  override invocation(
    installerPath: string,
    kind: InstallerKind,
  ): InstallerInvocation {
    if (kind === 'deb') {
      return {
        command: 'sudo',
        args: ['apt-get', 'install', '-y', installerPath],
        options: {detached: false, stdio: 'inherit'},
      };
    }
    if (kind === 'rpm') {
      return {
        command: 'sudo',
        args: ['dnf', 'install', '-y', installerPath],
        options: {detached: false, stdio: 'inherit'},
      };
    }
    throw new Error(`Linux cannot install a ${kind} package.`);
  }

  override async handoff(
    installerPath: string,
    kind: InstallerKind,
  ): Promise<void> {
    const invocation = this.invocation(installerPath, kind);
    await new Promise<void>((resolve, reject) => {
      const child = this.spawnInstaller(
        invocation.command,
        invocation.args,
        invocation.options,
      );
      child.once('error', reject);
      child.once('exit', (code, signal) => {
        if (code === 0) {
          resolve();
        } else {
          reject(
            new Error(
              signal
                ? `Installer terminated by signal ${signal}.`
                : `Installer exited with code ${code ?? 'unknown'}.`,
            ),
          );
        }
      });
    });
  }
}

export function createInstallerAdapter(
  platform: SupportedPlatform,
  spawnInstaller?: SpawnInstaller,
): InstallerAdapter {
  if (platform === 'win32') {
    return new WindowsInstallerAdapter(spawnInstaller);
  }
  if (platform === 'darwin') {
    return new MacInstallerAdapter(spawnInstaller);
  }
  return new LinuxInstallerAdapter(spawnInstaller);
}
