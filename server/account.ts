import type {AccountActivity, AccountHousehold, AccountOverview, HouseholdAccess} from '../shared/account.js';
import {sha256} from './security.js';
import type {ControlState, UserRecord} from './store.js';

export function accountOverview(state: ControlState, user: UserRecord, sessionId: string, now: number): AccountOverview {
  const selected = state.memberships.filter(m => m.userId === user.id);
  type Group = {name?: string; shared: boolean; successor: boolean; properties: AccountHousehold['properties'][number][]};
  // Group only the signed-in person's households, preserving membership and property order for the review.
  const groups = new Map<string, Group>();
  for (const {householdId} of selected)
    groups.set(householdId, {shared: false, successor: false, properties: []});
  state.households.forEach(({id, name}) => {
    const group = groups.get(id);
    if (group) group.name ??= name;
  });
  const candidates = new Map<string, Group[]>();
  state.memberships.forEach(member => {
    const group = groups.get(member.householdId);
    if (!group || member.userId === user.id) return;
    group.shared = true;
    if (member.role === 'owner') {
      const owned = candidates.get(member.userId);
      if (owned) owned.push(group);
      else candidates.set(member.userId, [group]);
    }
  });
  if (candidates.size) state.users.forEach(other => {
    const owned = candidates.get(other.id);
    if (owned && other.totpVerified && !other.disabled) for (const group of owned) group.successor = true;
  });
  state.homes.forEach(({summary, edge}) => {
    groups.get(summary.householdId)?.properties.push({id: summary.id, name: summary.name, paired: edge.id !== null});
  });
  const households = selected.map(({householdId: id, role}): AccountHousehold => {
    const group = groups.get(id);
    if (group?.name === undefined) throw new Error('The household directory is incomplete.');
    const {name, properties, shared, successor} = group;
    const outcome = role !== 'owner' || successor
      ? 'leave' : shared ? 'transfer' : properties.some(p => p.paired) ? 'release' : 'remove';
    return {id, name, role, outcome, properties};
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

/** Owner authorization precedes this projection and is renewed in every access change. */
export function householdAccess(
  state: ControlState, householdId: string, userId: string, sessionId: string, now: number,
): HouseholdAccess {
  const household = state.households.find(h => h.id === householdId);
  if (!household) throw new Error('The household directory is incomplete.');
  const records = state.memberships.filter(m => m.householdId === householdId);
  const ids = new Set(records.map(m => m.userId));
  const emails = new Map<string, string>();
  for (const user of state.users) if (ids.has(user.id)) emails.set(user.id, user.email);
  const members = records.map(({userId, role}) => {
    const email = emails.get(userId);
    if (!email) throw new Error('The membership directory is incomplete.');
    return {userId, email, role};
  });
  const invitations = state.invitations.filter(i =>
    i.householdId === householdId && i.consumedAt === null && Date.parse(i.expiresAt) > now)
    .map(({id: invitationId, email, role, expiresAt}) => ({invitationId, email, role, expiresAt}));
  // Rejoining with the same role must invalidate a review of the previous membership.
  const review = sha256(JSON.stringify([userId, sessionId, householdId, household.name,
    members, records.map(m => m.generation), invitations]));
  return {householdId, name: household.name, members, invitations, review};
}

export const invitationRemoved = {error: {
  code: 'invitation_removed', message: 'This invitation is no longer available. Review household access before inviting again.',
}};

/** Retire only matching receipts. A previous accept must not return success after a later rejoin. */
export function withdrawInvitations(
  state: ControlState, householdId: string, ids: ReadonlySet<string>, removedUser: string | undefined,
  open: (response: unknown) => unknown, seal: (response: unknown) => unknown,
): void {
  state.invitations = state.invitations.filter(i => i.householdId !== householdId || !ids.has(i.id));
  const issueScope = 'households.' + householdId + '.invitations.create';
  for (const [index, row] of state.idempotency.entries()) {
    if (row.statusCode === 410) continue;
    const accept = row.userId === removedUser && row.scope === 'invitations.accept';
    if (!accept && (row.scope !== issueScope || !ids.size)) continue;
    const data = open(row.response);
    if (!data || typeof data !== 'object') continue;
    const affected = accept ? 'householdId' in data && data.householdId === householdId
      : 'invitationId' in data && typeof data.invitationId === 'string' && ids.has(data.invitationId);
    if (affected) state.idempotency[index] = {...row, statusCode: 410, response: seal(invitationRemoved)};
  }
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
    throw new Error('Account removal would leave a controller or a household without an Owner.');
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
    row.userId !== id && !(row.event && homes.has(row.event.homeId))).map(row => {
    // A delayed retry by another Owner must not recreate an invitation or reveal its code.
    if (!row.scope.endsWith('.invitations.create') || !addressedTo(openReceipt(row.response), email)) return row;
    return {...row, statusCode: 410, response: sealReceipt(invitationRemoved)};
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
