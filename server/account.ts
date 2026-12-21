import type {AccountActivity, AccountHousehold, AccountOverview} from '../shared/account.js';
import {sha256} from './security.js';
import type {ControlState, UserRecord} from './store.js';

export function accountOverview(state: ControlState, user: UserRecord, sessionId: string, now: number): AccountOverview {
  const available = new Set(state.users.filter(u => u.totpVerified && !u.disabled).map(u => u.id));
  const households = state.memberships.filter(m => m.userId === user.id).map((m): AccountHousehold => {
    const household = state.households.find(h => h.id === m.householdId);
    if (!household) throw new Error('The household directory is incomplete.');
    const others = state.memberships.filter(other =>
      other.householdId === household.id && other.userId !== user.id);
    const properties = state.homes.filter(h => h.summary.householdId === household.id)
      .map(h => ({id: h.summary.id, name: h.summary.name, paired: h.edge.id !== null ||
        state.edgeCredentials.some(c => c.homeId === h.summary.id && c.revokedAt === null)}));
    const outcome = m.role !== 'owner' || others.some(o => o.role === 'owner' && available.has(o.userId))
      ? 'leave' : others.length ? 'transfer' : properties.some(p => p.paired) ? 'release' : 'remove';
    return {id: household.id, name: household.name, role: m.role, outcome, properties};
  });
  const sessions = state.refreshSessions.filter(s =>
    s.userId === user.id && !s.revokedAt && Date.parse(s.expiresAt) > now)
    .map(s => ({id: s.id, client: s.client ?? 'unknown', current: s.id === sessionId,
      createdAt: s.createdAt, expiresAt: s.expiresAt}));
  const removed = new Set(households.filter(h => h.outcome === 'remove').map(h => h.id));
  // Bind the review to the actual destructive effects, including newly authored content.
  const revisions = state.homes.filter(h => removed.has(h.summary.householdId))
    .map(h => [h.summary.id, h.summary.configRevision, h.summary.worldRevision, h.snapshotDigest]);
  const review = sha256(JSON.stringify([user.id, sessionId, households, revisions]));
  return {id: user.id, email: user.email, createdAt: user.createdAt, households, sessions, review};
}

export function activityPage(state: ControlState, id: string, before: string | undefined) {
  const start = before === undefined ? state.audit.length
    : state.audit.findIndex(row => row.actorId === id && row.id === before);
  if (start < 0) return undefined;
  const activity: AccountActivity[] = [];
  let cursor: string | null = null;
  for (let i = start - 1; i >= 0; --i) {
    const row = state.audit[i];
    if (!row || row.actorId !== id) continue;
    activity.push({action: row.action, occurredAt: row.occurredAt, homeId: row.homeId});
    if (activity.length === 500) {
      cursor = row.id;
      break;
    }
  }
  return {activity, before: cursor};
}

function addressedTo(value: unknown, email: string): boolean {
  return typeof value === 'object' && value !== null && 'email' in value && value.email === email;
}

/** Called only inside the same serialized mutation as the renewed proof and ownership check. */
export function removeAccount(
  state: ControlState, account: AccountOverview, openReceipt: (response: unknown) => unknown,
  sealReceipt: (response: unknown) => unknown,
): void {
  const {id, email, households} = account;
  const removed = new Set(households.filter(h => h.outcome === 'remove').map(h => h.id));
  const homes = new Set(state.homes.filter(h => removed.has(h.summary.householdId)).map(h => h.summary.id));
  if (households.some(h => h.outcome !== 'leave' && h.outcome !== 'remove') ||
      state.edgeCredentials.some(c => homes.has(c.homeId) && c.revokedAt === null)) {
    throw new Error('Account removal would leave an edge or a household without an Owner.');
  }
  state.users = state.users.filter(u => u.id !== id);
  state.memberships = state.memberships.filter(m => m.userId !== id);
  state.refreshSessions = state.refreshSessions.filter(s => s.userId !== id);
  state.totpChallenges = state.totpChallenges.filter(c => c.userId !== id);
  state.deviceAuthorizations = state.deviceAuthorizations.filter(d => d.userId !== id);
  state.invitations = state.invitations.filter(i =>
    i.createdBy !== id && i.email !== email && !removed.has(i.householdId));
  state.households = state.households.filter(h => !removed.has(h.id));
  state.homes = state.homes.filter(h => !homes.has(h.summary.id));
  state.edgePairings = state.edgePairings.filter(p => !homes.has(p.homeId));
  state.edgeCredentials = state.edgeCredentials.filter(c => !homes.has(c.homeId));
  state.edgeSequences = state.edgeSequences.filter(s => !homes.has(s.homeId));
  state.edgeCommands = state.edgeCommands.filter(c => !homes.has(c.homeId));
  state.idempotency = state.idempotency.filter(row =>
    row.userId !== id && !(row.scope.startsWith('homes.') && homes.has(row.scope.split('.')[1]!))).map(row => {
    // A delayed retry by another Owner must not recreate an invitation or reveal its code.
    if (!row.scope.endsWith('.invitations.create') || !addressedTo(openReceipt(row.response), email)) return row;
    return {...row, statusCode: 410, response: sealReceipt({error: {
      code: 'invitation_removed', message: 'This invitation was removed. Review the household before inviting again.',
    }})};
  });
  // Preserve operational history for remaining Owners without keeping an identity or contact details.
  state.audit = state.audit.filter(row => !(row.homeId && homes.has(row.homeId)) &&
    !(row.actorId === id && row.homeId === null)).map(row => {
    if (row.actorId === id) return {...row, actorId: 'deleted', metadata: {}};
    if (row.action === 'household.invitation_created' && addressedTo(row.metadata, email)) {
      return {...row, metadata: {}};
    }
    return row;
  });
}
