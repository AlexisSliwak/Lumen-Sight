import {isDeepStrictEqual} from 'node:util';
import type {RuntimeEvent} from '../shared/contracts.js';
import type {ControlState, HomeRecord} from './store.js';

type Collection = keyof ControlState;
type RecordValue = ControlState[Collection][number];

interface Span {
  readonly first: number;
  readonly length: number;
}

interface Entry {
  readonly collection: Collection | 'events';
  readonly owner: string;
  readonly ordinal: number;
  readonly body: RecordValue | RuntimeEvent | (Omit<HomeRecord, 'events'> & {events: Span});
}
type Journal = 'audit' | 'idempotency';
type Trim =
  | {collection: Collection | 'events'; owner: string; first: number; end: number}
  | {collection: Journal; owner: ''; keep: number};
export interface RecordsPatch {
  readonly entries: Entry[];
  readonly trim: Trim[];
  readonly sizes: Record<string, number>;
}

function isCollection(state: ControlState, name: string): name is Collection {
  return Object.hasOwn(state, name);
}

function collections(state: ControlState): Collection[] {
  return Object.keys(state).filter((name): name is Collection => isCollection(state, name));
}

function first(events: readonly RuntimeEvent[]): number {
  const value = events[0]?.sequence ?? 0;
  if (!Number.isSafeInteger(value) || value < 0 || !Number.isSafeInteger(value + events.length)) {
    throw new Error('Invalid event history offset.');
  }
  return value;
}

function changed(before: unknown, after: unknown): boolean {
  return before !== after && !isDeepStrictEqual(before, after);
}

function patchHome(patch: RecordsPatch, home: HomeRecord, old: HomeRecord | undefined, position: number, moved: boolean) {
  const {events, ...fields} = home;
  const owner = home.summary.id;
  const start = first(events);
  const prior = old?.events ?? [];
  const previousStart = first(prior);
  const end = start + events.length;
  if (previousStart < start || previousStart + prior.length > end) {
    patch.trim.push({collection: 'events', owner, first: start, end});
  }
  const before = patch.entries.length;
  // A bounded FIFO normally appends one slot and evicts one. Compare by
  // sequence-relative position so reaching the cap never rewrites its tail.
  for (const [index, event] of events.entries()) {
    const ordinal = start + index;
    if (changed(prior[ordinal - previousStart], event)) {
      if (!storedEvent(event, owner)) throw new Error('Invalid property event.');
      patch.entries.push({collection: 'events', owner, ordinal, body: event});
    }
  }
  if (moved || before !== patch.entries.length || changed(old, home)) {
    patch.entries.push({collection: 'homes', owner: '', ordinal: position,
      body: {...fields, events: {first: start, length: events.length}}});
  }
}

// How a verified immutable list was derived: dropping a prefix of another
// verified list, then appending rows. The weak reference keeps a chain of
// commits from retaining every earlier history.
const lineage = new WeakMap<readonly object[], {readonly prior: WeakRef<readonly object[]>; readonly dropped: number}>();

/** Call only when both lists are immutable and share every retained row. */
export function recordLineage(next: readonly object[], prior: readonly object[], dropped: number): void {
  lineage.set(next, {prior: new WeakRef(prior), dropped});
}

/** Rows removed from the head of `prior` to build `next`, when that is proven. */
export function droppedRows(next: readonly object[], prior: readonly object[]): number | undefined {
  const known = lineage.get(next);
  return known?.prior.deref() === prior ? known.dropped : undefined;
}

/** Direct immutable predecessor when `next` is a verified pure append onto it. */
export function appendedFrom(next: readonly object[]): readonly object[] | undefined {
  const known = lineage.get(next);
  return known?.dropped === 0 ? known.prior.deref() : undefined;
}

// A single command can change in place without moving any ordinal. This is
// separate from append lineage, which proves every retained row is unchanged.
const replacements = new WeakMap<readonly object[], {prior: WeakRef<readonly object[]>; index: number}>();

export function recordCommandReplacement(
  next: ControlState['edgeCommands'], prior: ControlState['edgeCommands'], index: number,
): void {
  replacements.set(next, {prior: new WeakRef(prior), index});
}

export function replacedCommand(next: readonly object[], prior: readonly object[]): number | undefined {
  const change = replacements.get(next);
  return change?.prior.deref() === prior ? change.index : undefined;
}

function journal(value: string): value is Journal {
  return value === 'audit' || value === 'idempotency';
}

/** Length of the prior suffix that opens `next`, or zero when they diverge. */
function retainedRows(prior: readonly RecordValue[], next: readonly RecordValue[]): number {
  const dropped = droppedRows(next, prior);
  if (dropped !== undefined) return prior.length - dropped;
  const head = next[0];
  let begin = head ? prior.indexOf(head) : -1;
  if (begin < 0 && head) begin = prior.findIndex(row => !changed(row, head));
  const keep = begin === -1 ? 0 : prior.length - begin;
  if (keep > next.length) return 0;
  for (let i = 0; i < keep; ++i) {
    if (changed(prior[begin + i], next[i])) return 0;
  }
  return keep;
}

/** These journals append and periodically evict a prefix. Keep stable SQL
 * positions for the retained suffix. Arbitrary replacements rebuild only
 * that journal, preserving exact order even across skipped replica versions. */
function patchJournal(
  patch: RecordsPatch, collection: Journal, prior: readonly RecordValue[], next: readonly RecordValue[],
) {
  const keep = retainedRows(prior, next);
  if (keep < prior.length) patch.trim.push({collection, owner: '', keep});
  for (let index = keep; index < next.length; ++index) {
    const body = next[index];
    if (!body) throw new Error('Missing journal entry.');
    patch.entries.push({collection, owner: '', ordinal: index - keep, body});
  }
}

/** Diff against the exact committed version used for this operation. */
export function recordChanges(base: ControlState, state: ControlState): RecordsPatch {
  const patch: RecordsPatch = {entries: [], trim: [], sizes: {}};
  for (const collection of collections(state)) {
    const prior = base[collection];
    const next = state[collection];
    patch.sizes[collection] = next.length;
    if (prior === next) continue;
    if (journal(collection)) {
      patchJournal(patch, collection, prior, next);
      continue;
    }
    if (next.length < prior.length) patch.trim.push({collection, owner: '', first: 0, end: next.length});
    if (collection === 'homes') continue;
    const replacement = collection === 'edgeCommands' ? replacedCommand(next, prior) : undefined;
    const start = replacement ?? (droppedRows(next, prior) === 0 ? prior.length : 0);
    const end = replacement === undefined ? next.length : replacement + 1;
    for (let ordinal = start; ordinal < end; ++ordinal) {
      const body = next[ordinal];
      if (body !== undefined && changed(prior[ordinal], body)) {
        patch.entries.push({collection, owner: '', ordinal, body});
      }
    }
  }
  const previous = new Map(base.homes.map(home => [home.summary.id, home]));
  for (const [index, home] of state.homes.entries()) {
    const old = previous.get(home.summary.id);
    if (home !== base.homes[index]) patchHome(patch, home, old, index,
      home.summary.id !== base.homes[index]?.summary.id);
    previous.delete(home.summary.id);
  }
  for (const owner of previous.keys()) patch.trim.push({collection: 'events', owner, first: 0, end: 0});
  return patch;
}

/** A write can bypass unrelated runtime updates only when it updates one
 * authenticated home and no shared state, directory positions or other slots.
 * The commit rechecks both the last shared revision and the locked home row. */
export function runtimeScope(patch: RecordsPatch, base: ControlState, edgeId: string): string | undefined {
  const index = base.homes.findIndex(home => home.edge.id === edgeId);
  const id = base.homes[index]?.summary.id;
  if (!id || !patch.entries.some(row => row.collection === 'homes' && row.ordinal === index)) return;
  if (patch.trim.some(row => row.collection !== 'events' || row.owner !== id)) return;
  for (const row of patch.entries) {
    if (row.collection === 'homes' && row.ordinal === index) continue;
    if (row.collection === 'events' && row.owner === id) continue;
    if (row.collection === 'edgeSequences' && base.edgeSequences[row.ordinal]?.homeId === id &&
        base.edgeSequences[row.ordinal]?.edgeId === edgeId &&
        'homeId' in row.body && row.body.homeId === id && 'edgeId' in row.body && row.body.edgeId === edgeId) continue;
    return;
  }
  return id;
}

export interface PersistedRow {
  readonly revision: string;
  readonly collection: string;
  readonly owner: string;
  readonly ordinal: string;
  readonly body: unknown;
}

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function nonnegative(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

function storedEvent(value: unknown, owner: string): value is RuntimeEvent {
  return record(value) && value.homeId === owner && nonnegative(value.sequence) &&
    nonnegative(value.configRevision) && nonnegative(value.worldRevision) &&
    typeof value.kind === 'string' && typeof value.occurredAt === 'string';
}

function hydrateHome(value: unknown, prior: HomeRecord | undefined, updates: Map<number, RuntimeEvent> | undefined) {
  if (!record(value) || !record(value.summary) || typeof value.summary.id !== 'string' ||
      !record(value.events) || !nonnegative(value.events.first) || !nonnegative(value.events.length)) {
    throw new Error('Invalid persisted property.');
  }
  const {first: start, length} = value.events;
  const previous = prior?.events ?? [];
  const offset = start - first(previous);
  if (length > previous.length + (updates?.size ?? 0)) throw new Error('Missing property history.');
  const events: RuntimeEvent[] = [];
  for (let index = 0; index < length; ++index) {
    const event = updates?.get(start + index) ?? previous[offset + index];
    if (!event || event.homeId !== value.summary.id) throw new Error('Invalid persisted event scope.');
    events.push(event);
  }
  return {...value, events};
}

/** Apply rows from one MVCC snapshot. Unchanged collections and histories
 * remain shareable across overlapping refreshes; never mutate a read's base. */
export function applyRecords(base: ControlState, rows: readonly PersistedRow[]): ControlState {
  const head = rows.find(row => row.collection === 'sizes');
  if (!head || !record(head.body)) throw new Error('Missing control state metadata.');
  for (const key of Object.keys(head.body)) {
    if (!isCollection(base, key)) throw new Error('Unknown persisted state collection.');
  }
  const result = {...base};
  const journals = new Map<string, Map<number, RuntimeEvent>>();
  for (const row of rows) {
    if (row.collection !== 'events') continue;
    const offset = Number(row.ordinal);
    if (!storedEvent(row.body, row.owner) || !nonnegative(offset)) {
      throw new Error('Invalid persisted event.');
    }
    const list = journals.get(row.owner) ?? new Map<number, RuntimeEvent>();
    // Payloads are the server's own versioned JSON records. At the persistence
    // boundary we check envelope shape, position and home identity before reuse.
    list.set(offset, row.body);
    journals.set(row.owner, list);
  }
  const queues: Record<Journal, PersistedRow[]> = {audit: [], idempotency: []};
  const prior = new Map(base.homes.map(home => [home.summary.id, home]));
  const copied = new Set<string>();
  for (const row of rows) {
    if (row.collection === 'sizes' || row.collection === 'events') continue;
    const {collection, body} = row;
    const ordinal = Number(row.ordinal);
    if (!isCollection(base, collection) || !nonnegative(ordinal) || !record(body)) {
      throw new Error('Invalid persisted state record.');
    }
    if (journal(collection)) {
      queues[collection].push(row);
      continue;
    }
    const length = head.body[collection];
    if (!nonnegative(length) || ordinal >= length || row.owner !== '') {
      throw new Error('Invalid persisted state position.');
    }
    if (!copied.has(collection)) {
      Object.assign(result, {[collection]: [...base[collection]]});
      copied.add(collection);
    }
    const list: unknown[] = result[collection];
    if (collection === 'homes') {
      const homeId = record(body.summary) && body.summary.id;
      if (typeof homeId !== 'string') throw new Error('Missing property identity.');
      list[ordinal] = hydrateHome(body, prior.get(homeId), journals.get(homeId));
    } else list[ordinal] = body;
  }
  for (const name of collections(base)) {
    const length = head.body[name] ?? 0;
    if (!nonnegative(length)) throw new Error('Invalid persisted state length.');
    if (journal(name)) {
      const appended = queues[name];
      const keep = length - appended.length;
      const previous = base[name];
      if (keep < 0 || keep > previous.length) throw new Error('Incomplete persisted journal.');
      if (appended.length || keep !== previous.length) {
        appended.sort((a, b) => Number(a.ordinal) - Number(b.ordinal));
        // Copy the retained suffix and new rows directly into their final slots.
        const next = new Array<unknown>(length);
        const start = previous.length - keep;
        for (let i = 0; i < keep; ++i) next[i] = previous[start + i];
        for (const [i, row] of appended.entries()) next[keep + i] = row.body;
        Object.assign(result, {[name]: next});
      }
      continue;
    }
    const items: unknown[] = result[name];
    if (items.length < length ||
        (copied.has(name) && items.includes(undefined))) {
      throw new Error('Incomplete persisted state collection.');
    }
    if (items.length > length) Object.assign(result, {[name]: items.slice(0, length)});
  }
  return result;
}
