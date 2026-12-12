/** Public account data. Authentication material and property payloads never cross this boundary. */
export type SessionClient = 'desktop' | 'mobile' | 'browser' | 'cli' | 'unknown';
export interface AccountSession {
  readonly id: string;
  readonly client: SessionClient;
  readonly current: boolean;
  readonly createdAt: string;
  readonly expiresAt: string;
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

/** Reconstruct allowlisted fields for display and export, even on self-hosted servers. */
export function parseAccount(value: unknown): AccountOverview {
  const data = record(value);
  const households = array(data.households).map((row): AccountHousehold => {
    const h = record(row);
    const {role, outcome} = h;
    if (role !== 'owner' && role !== 'manager' && role !== 'viewer') return invalid();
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
