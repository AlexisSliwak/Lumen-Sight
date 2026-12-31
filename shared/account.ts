/** Public account data. The private setup response is separate from account views and exports. */
export type SessionClient = 'desktop' | 'mobile' | 'browser' | 'cli' | 'unknown';
export interface AccountSession {
  readonly id: string;
  readonly client: SessionClient;
  readonly current: boolean;
  readonly createdAt: string;
  readonly expiresAt: string;
}

/** Number other sign-ins before filtering. IDs break exact ties without becoming display labels. */
export function sessionReview(sessions: readonly AccountSession[]) {
  const current = sessions.find(s => s.current);
  const remote = sessions.filter(s => !s.current).sort((a, b) =>
    Date.parse(b.createdAt) - Date.parse(a.createdAt) ||
    Date.parse(b.expiresAt) - Date.parse(a.expiresAt) ||
    (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  const counts = new Map<SessionClient, number>();
  for (const s of remote) counts.set(s.client, (counts.get(s.client) ?? 0) + 1);
  const positions = new Map<SessionClient, number>();
  const others = remote.map(session => {
    const clientNumber = (positions.get(session.client) ?? 0) + 1;
    positions.set(session.client, clientNumber);
    return {session, clientNumber, clientCount: counts.get(session.client) ?? 1};
  });
  return {current, others};
}

export interface AccountHousehold {
  readonly id: string;
  readonly name: string;
  readonly role: 'owner' | 'manager' | 'viewer';
  readonly outcome: 'leave' | 'transfer' | 'release' | 'remove';
  readonly properties: readonly {readonly id: string; readonly name: string; readonly paired: boolean}[];
}

export interface AccountOverview {
  readonly id: string;
  readonly email: string;
  readonly createdAt: string;
  readonly households: readonly AccountHousehold[];
  readonly sessions: readonly AccountSession[];
  /** Binds the final confirmation to this account and the reviewed property impact. */
  readonly review: string;
}

export interface AccountActivity {
  readonly action: string;
  readonly occurredAt: string;
  readonly homeId: string | null;
}

export function sessionClient(value: unknown): SessionClient {
  return value === 'desktop' || value === 'mobile' || value === 'browser' || value === 'cli'
    ? value : 'unknown';
}

export function deletionBlocked(account: AccountOverview): boolean {
  return account.households.some(h => h.outcome === 'transfer' || h.outcome === 'release');
}

export function householdImpact(h: AccountHousehold): string {
  switch (h.outcome) {
    case 'transfer': return 'Another Owner must accept an invitation before you can leave this shared household.';
    case 'release': return 'Release each paired controller locally or add another Owner first.';
    case 'remove': return 'The household and its properties will be deleted from the coordinator.';
    case 'leave': return 'You will leave this household. Its properties stay with the other members.';
  }
}

function invalid(): never {
  throw new Error('The account response was incomplete. Refresh your account and try again.');
}
function record(value: unknown): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return invalid();
  return Object.fromEntries(Object.entries(value));
}
function array(value: unknown): unknown[] {
  return Array.isArray(value) ? value : invalid();
}
function text(value: unknown): string {
  return typeof value === 'string' && value.trim() ? value : invalid();
}
function instant(value: unknown): string {
  const result = text(value);
  return Number.isFinite(Date.parse(result)) ? result : invalid();
}
function flag(value: unknown): boolean {
  return typeof value === 'boolean' ? value : invalid();
}

export interface HouseholdMember {
  readonly userId: string;
  readonly email: string;
  readonly role: AccountHousehold['role'];
}

export interface HouseholdInvitation {
  readonly invitationId: string;
  readonly email: string;
  readonly role: AccountHousehold['role'];
  readonly expiresAt: string;
}

/** Owner-only directory. Never include invitation codes in reviews or exports. */
export interface HouseholdAccess {
  readonly householdId: string;
  readonly name: string;
  readonly members: readonly HouseholdMember[];
  readonly invitations: readonly HouseholdInvitation[];
  readonly review: string;
}

export interface IssuedInvitation extends HouseholdInvitation {
  readonly householdId: string;
  readonly invitationCode: string;
}

export interface AcceptedInvitation {
  readonly householdId: string;
  readonly role: AccountHousehold['role'];
}

function householdRole(role: unknown): AccountHousehold['role'] {
  if (role !== 'owner' && role !== 'manager' && role !== 'viewer') return invalid();
  return role;
}

function invitation(value: unknown): HouseholdInvitation {
  const data = record(value);
  const expiresAt = instant(data.expiresAt);
  // The coordinator sends an absolute deadline even on replay.
  if (!/(?:Z|[+-]\d\d:\d\d)$/u.test(expiresAt)) return invalid();
  return {invitationId: text(data.invitationId), email: text(data.email),
    role: householdRole(data.role), expiresAt};
}

export function parseHouseholdAccess(value: unknown, householdId: string): HouseholdAccess {
  const data = record(value);
  if (!householdId || data.householdId !== householdId) return invalid();
  const members = array(data.members).map(item => {
    const m = record(item);
    return {userId: text(m.userId), email: text(m.email), role: householdRole(m.role)};
  });
  const invitations = array(data.invitations).map(invitation);
  if (!members.some(m => m.role === 'owner') ||
      new Set(members.map(m => m.userId)).size !== members.length ||
      new Set(members.map(m => m.email)).size !== members.length ||
      new Set(invitations.map(i => i.invitationId)).size !== invitations.length) return invalid();
  return {householdId, name: text(data.name), members, invitations, review: text(data.review)};
}

export function parseIssuedInvitation(
  value: unknown, householdId: string, email: string, role: AccountHousehold['role'],
): IssuedInvitation {
  const data = record(value);
  const offer = invitation(data);
  if (!householdId || data.householdId !== householdId || offer.email !== email.trim().toLowerCase() ||
      offer.role !== role) return invalid();
  return {...offer, householdId, invitationCode: text(data.invitationCode).trim()};
}

export function parseAcceptedInvitation(value: unknown): AcceptedInvitation {
  const data = record(value);
  return {householdId: text(data.householdId), role: householdRole(data.role)};
}

export function parseInvitationWithdrawn(value: unknown, householdId: string, invitationId: string): void {
  const data = record(value);
  if (data.withdrawn !== true || data.householdId !== householdId || data.invitationId !== invitationId) invalid();
}

export function parseMemberRemoved(value: unknown, householdId: string, userId: string): void {
  const data = record(value);
  if (data.removed !== true || data.householdId !== householdId || data.userId !== userId) invalid();
}

/** Private setup details. Keep these in the active enrollment view only. */
export interface AuthenticatorReplacement {
  readonly replacementId: string;
  readonly totpSecret: string;
  readonly recoveryCodes: readonly string[];
  readonly expiresAt: string;
}

export function parseAuthenticatorSetup(value: unknown) {
  if (!value || typeof value !== 'object' || !('totpSecret' in value) ||
      typeof value.totpSecret !== 'string' || !/^[A-Z2-7]{32}$/u.test(value.totpSecret) ||
      !('recoveryCodes' in value) || !Array.isArray(value.recoveryCodes) || value.recoveryCodes.length !== 8 ||
      !value.recoveryCodes.every((code: unknown): code is string =>
        typeof code === 'string' && /^(?:[A-F0-9]{5}-){3}[A-F0-9]{5}$/u.test(code)) ||
      new Set(value.recoveryCodes).size !== value.recoveryCodes.length) {
    throw new Error('Setup details were incomplete. Request a new setup key.');
  }
  return {totpSecret: value.totpSecret, recoveryCodes: value.recoveryCodes};
}

export function parseAuthenticatorReplacement(value: unknown): AuthenticatorReplacement {
  const setup = parseAuthenticatorSetup(value);
  if (!value || typeof value !== 'object' || !('replacementId' in value) ||
      typeof value.replacementId !== 'string' ||
      !/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/iu.test(value.replacementId) ||
      !('expiresAt' in value) || typeof value.expiresAt !== 'string' || !Number.isFinite(Date.parse(value.expiresAt))) {
    throw new Error('Setup details were incomplete. Request a new setup key.');
  }
  return {...setup, replacementId: value.replacementId, expiresAt: value.expiresAt};
}

export function parseAuthenticatorReplaced(value: unknown): void {
  if (!value || typeof value !== 'object' || !('replaced' in value) || value.replaced !== true) {
    throw new Error('Authenticator replacement was not confirmed. Check your account before trying again.');
  }
}

export function parseAuthenticatorReplacementStatus(value: unknown): 'replaced' | 'pending' | 'unavailable' {
  if (value && typeof value === 'object' && 'status' in value &&
      (value.status === 'replaced' || value.status === 'pending' || value.status === 'unavailable')) {
    return value.status;
  }
  throw new Error('The replacement status was not confirmed. Keep both sets of codes until you check your account.');
}

/** Reconstruct allowlisted fields for display and export, even on self-hosted servers. */
export function parseAccount(value: unknown): AccountOverview {
  const data = record(value);
  const households = array(data.households).map((row): AccountHousehold => {
    const h = record(row);
    const role = householdRole(h.role), outcome = h.outcome;
    if (outcome !== 'leave' && outcome !== 'remove' && outcome !== 'transfer' && outcome !== 'release') return invalid();
    const properties = array(h.properties).map(item => {
      const p = record(item);
      return {id: text(p.id), name: text(p.name), paired: flag(p.paired)};
    });
    if ((role !== 'owner' && outcome !== 'leave') ||
        (outcome === 'remove' && properties.some(p => p.paired))) return invalid();
    return {id: text(h.id), name: text(h.name), role, outcome, properties};
  });
  const sessions = array(data.sessions).map((row): AccountSession => {
    const s = record(row);
    return {id: text(s.id), client: sessionClient(s.client), current: flag(s.current),
      createdAt: instant(s.createdAt), expiresAt: instant(s.expiresAt)};
  });
  if (sessions.filter(s => s.current).length !== 1 || new Set(sessions.map(s => s.id)).size !== sessions.length) {
    return invalid();
  }
  return {id: text(data.id), email: text(data.email), createdAt: instant(data.createdAt),
    households, sessions, review: text(data.review)};
}

/** Each page is authenticated independently. Never silently truncate a changed journal. */
export async function personalExport(
  account: AccountOverview,
  read: (path: string) => Promise<unknown>,
): Promise<string> {
  const activity: AccountActivity[] = [];
  const seen = new Set<string>();
  let cursor: string | null = null;
  do {
    const page = record(await read('/auth/export' + (cursor ? '?before=' + encodeURIComponent(cursor) : '')));
    if (page.id !== account.id || page.review !== account.review) {
      throw new Error('Your account changed. Refresh it before exporting again.');
    }
    const rows = array(page.activity);
    if (rows.length > 500 || activity.length + rows.length > 100_000) return invalid();
    for (const row of rows) {
      const item = record(row);
      activity.push({action: text(item.action), occurredAt: instant(item.occurredAt),
        homeId: item.homeId === null ? null : text(item.homeId)});
    }
    cursor = page.before === null ? null : text(page.before);
    if (cursor) {
      if (!rows.length || seen.has(cursor)) return invalid();
      seen.add(cursor);
    }
  } while (cursor);
  const {id, email, createdAt, households, sessions} = account;
  return JSON.stringify({format: 'lumensight-account-v1', id, email, createdAt,
    households: households.map(h => ({id: h.id, name: h.name, role: h.role, properties: h.properties})),
    sessions: sessions.map(s => ({client: s.client, createdAt: s.createdAt, expiresAt: s.expiresAt, current: s.current})),
    activity}, null, 2);
}
