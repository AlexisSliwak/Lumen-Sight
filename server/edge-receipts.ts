import type {HomeLifecycle} from '../shared/contracts.js';
import {fromWire} from '../shared/wire.js';
import type {EdgeCommandRecord} from './store.js';

type PublicReceipt =
  | {kind: 'lifecycle'; revision: number; lifecycle: HomeLifecycle}
  | {kind: 'calibration'; revision: number; reprojectionError: number | null; eyeCalibrated: boolean | null}
  | {kind: 'configured'; revision: number}
  | {kind: 'completed'}
  | {kind: 'unconfirmed'}
  | {kind: 'rejected'; code: 'edge_command_failed' | 'invalid_edge_receipt'};

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function requestedMode(command: EdgeCommandRecord): HomeLifecycle | undefined {
  const {action, payload} = command.command;
  if (!record(payload)) return;
  const source = action === 'home.sync' ? payload.home : payload;
  if (!record(source)) return;
  const value = source.lifecycle;
  return value === 'draft' || value === 'shadow' || value === 'active' || value === 'degraded'
    ? value : undefined;
}

export function commandRevision(command: EdgeCommandRecord): number {
  return command.expectedConfigRevision + (command.command.action === 'home.sync' ? 0 : 1);
}

/** Never retain free-form edge results, diagnostics, source addresses or secrets. */
export function publicReceipt(
  command: EdgeCommandRecord,
  message: Readonly<Record<string, unknown>>,
): PublicReceipt {
  if (message.ok !== true) return {kind: 'rejected', code: 'edge_command_failed'};
  const {action, payload} = command.command;
  const revision = commandRevision(command);
  const invalid = {kind: 'rejected', code: 'invalid_edge_receipt'} as const;
  const result = fromWire(message.result);
  if (!record(result) || !record(payload)) return invalid;
  const only = (...allowed: string[]) => Object.keys(result).every((key) => allowed.includes(key));
  if (action === 'light.mode' || action === 'light.hold' || action === 'light.resume_all' || action === 'occupancy.reconcile') {
    return only('completed') && result.completed === true ? {kind: 'completed'} : invalid;
  }
  if (message.configRevision !== revision) return invalid;
  switch (action) {
    case 'light.add':
    case 'light.assign':
    case 'light.wall_switch':
    case 'light.classify':
      return only('completed') && result.completed === true ? {kind: 'configured', revision} : invalid;
    case 'home.sync':
    case 'lifecycle.set': {
      const lifecycle = requestedMode(command);
      if (action === 'home.sync' && lifecycle !== 'active' &&
          only('installed') && result.installed === true) {
        // Previous installers did not confirm the effective mode.
        return {kind: 'unconfirmed'};
      }
      if (!lifecycle || !only('lifecycle', 'configRevision') ||
          result.lifecycle !== lifecycle || result.configRevision !== revision) return invalid;
      return {kind: 'lifecycle', revision, lifecycle};
    }
    case 'camera.calibrate': {
      const error = result.reprojectionError;
      if (!only('calibrated', 'reprojectionError', 'eyeCalibrated') || result.calibrated !== true ||
          (result.eyeCalibrated !== undefined && typeof result.eyeCalibrated !== 'boolean') ||
          (error !== undefined && (typeof error !== 'number' || !Number.isFinite(error) || error < 0 || error > 3))) {
        return invalid;
      }
      return {kind: 'calibration', revision, reprojectionError: error ?? null,
        eyeCalibrated: result.eyeCalibrated ?? null};
    }
    case 'camera.cloud_inference':
      if (!only('enabled') || typeof result.enabled !== 'boolean' || result.enabled !== payload.enabled) {
        return invalid;
      }
      return {kind: 'configured', revision};
    case 'camera.remove':
      if (!only('removed') || result.removed !== true) return invalid;
      return {kind: 'configured', revision};
    case 'config.reconcile':
      if (!only('configRevision') || result.configRevision !== revision) return invalid;
      return {kind: 'configured', revision};
    default:
      return invalid;
  }
}
