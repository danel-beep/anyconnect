import { and, asc, eq, sql } from 'drizzle-orm';
import type { Db, DbExecutor } from '../db/client.js';
import { type UserRole, users, workspaceMembers, workspaces } from '../db/schema.js';
import { hashPassword, verifyPassword } from '../lib/crypto.js';
import { newId } from '../lib/ids.js';

export type User = typeof users.$inferSelect;
export type Workspace = typeof workspaces.$inferSelect;

export function normalizeEmail(email: string): string {
  return email.trim().toLowerCase();
}

/** Domains where dots in the local part are ignored (Gmail), mapped to the one they deliver to. */
const DOTLESS_DOMAINS: Readonly<Record<string, string>> = {
  'gmail.com': 'gmail.com',
  'googlemail.com': 'gmail.com',
};

/**
 * The mailbox an address delivers to, for telling people apart (never for sending): lowercase,
 * without a `+tag` (Gmail, Outlook, iCloud, Fastmail and most others ignore it), and for Gmail
 * without dots. So `Ann.Lee+promo@googlemail.com` and `annlee@gmail.com` are one person. Undefined
 * for something that is not an address.
 */
export function canonicalMailbox(address: string): string | undefined {
  const email = normalizeEmail(address);
  const at = email.lastIndexOf('@');
  if (at <= 0 || at === email.length - 1) return undefined;
  let local = email.slice(0, at);
  let domain = email.slice(at + 1);
  if (!domain.includes('.') || /\s/.test(email)) return undefined;
  local = local.split('+')[0]!;
  const dotless = DOTLESS_DOMAINS[domain];
  if (dotless) {
    domain = dotless;
    local = local.replaceAll('.', '');
  }
  return local ? `${local}@${domain}` : undefined;
}

export async function findUserByEmail(db: DbExecutor, email: string): Promise<User | undefined> {
  const [user] = await db
    .select()
    .from(users)
    .where(eq(users.email, normalizeEmail(email)))
    .limit(1);
  return user;
}

export async function getUser(db: DbExecutor, id: string): Promise<User | undefined> {
  const [user] = await db.select().from(users).where(eq(users.id, id)).limit(1);
  return user;
}

/** Creates a user together with their personal workspace. */
export async function createUser(
  db: Db,
  input: { email: string; password?: string; name?: string; role?: UserRole },
): Promise<{ user: User; workspace: Workspace }> {
  // Accounts created through an external sign-in (Google) have no password.
  const passwordHash = input.password ? await hashPassword(input.password) : null;
  return db.transaction(async (tx) => {
    const [user] = await tx
      .insert(users)
      .values({
        id: newId('usr'),
        email: normalizeEmail(input.email),
        name: input.name ?? null,
        passwordHash,
        role: input.role ?? 'user',
      })
      .returning();
    const [workspace] = await tx
      .insert(workspaces)
      .values({ id: newId('wsp'), name: 'Personal', settings: { toolExposure: 'grouped' } })
      .returning();
    await tx.insert(workspaceMembers).values({ workspaceId: workspace!.id, userId: user!.id, role: 'owner' });
    return { user: user!, workspace: workspace! };
  });
}

export async function setPassword(db: DbExecutor, userId: string, password: string): Promise<void> {
  await db
    .update(users)
    .set({ passwordHash: await hashPassword(password) })
    .where(eq(users.id, userId));
}

export async function authenticate(
  db: DbExecutor,
  email: string,
  password: string,
): Promise<User | undefined> {
  const user = await findUserByEmail(db, email);
  if (!user?.passwordHash) {
    // Spend comparable time so response timing does not reveal whether the email exists.
    await verifyPassword(
      password,
      'scrypt$32768$8$1$c2FsdHNhbHRzYWx0c2FsdA$aGFzaGhhc2hoYXNoaGFzaGhhc2hoYXNoaGFzaGhhc2g',
    );
    return undefined;
  }
  return (await verifyPassword(password, user.passwordHash)) ? user : undefined;
}

/**
 * The workspace a user works in by default: their personal one (the first they own), never a team
 * they joined. Teams are reached by their own URL (`/mcp/team/<slug>`, `/app/team/<id>`).
 */
export async function getDefaultWorkspace(db: DbExecutor, userId: string): Promise<Workspace | undefined> {
  const [row] = await db
    .select({ workspace: workspaces })
    .from(workspaceMembers)
    .innerJoin(workspaces, eq(workspaces.id, workspaceMembers.workspaceId))
    .where(eq(workspaceMembers.userId, userId))
    .orderBy(sql`(${workspaces.kind} = 'personal') desc`, asc(workspaceMembers.createdAt))
    .limit(1);
  return row?.workspace;
}

export async function isWorkspaceMember(
  db: DbExecutor,
  userId: string,
  workspaceId: string,
): Promise<boolean> {
  const [row] = await db
    .select({ userId: workspaceMembers.userId })
    .from(workspaceMembers)
    .where(and(eq(workspaceMembers.userId, userId), eq(workspaceMembers.workspaceId, workspaceId)))
    .limit(1);
  return Boolean(row);
}

export async function getWorkspace(db: DbExecutor, id: string): Promise<Workspace | undefined> {
  const [workspace] = await db.select().from(workspaces).where(eq(workspaces.id, id)).limit(1);
  return workspace;
}

/**
 * Makes sure the bootstrap owner from ADMIN_EMAIL / ADMIN_PASSWORD exists.
 * The environment is the source of truth: changing ADMIN_PASSWORD and restarting resets the password.
 */
export async function ensureAdmin(
  db: Db,
  admin: { email: string; password: string },
): Promise<{ user: User; workspace: Workspace; created: boolean; passwordUpdated: boolean }> {
  return ensurePasswordUser(db, { ...admin, role: 'admin' });
}

/**
 * A user configured by environment variables (the owner, the directory reviewers' account): created
 * on first start; later starts restore its role and password if they were changed.
 */
export async function ensurePasswordUser(
  db: Db,
  spec: { email: string; password: string; role: User['role'] },
): Promise<{ user: User; workspace: Workspace; created: boolean; passwordUpdated: boolean }> {
  const existing = await findUserByEmail(db, spec.email);
  if (!existing) {
    const { user, workspace } = await createUser(db, {
      email: spec.email,
      password: spec.password,
      role: spec.role,
    });
    return { user, workspace, created: true, passwordUpdated: false };
  }
  if (existing.role !== spec.role)
    await db.update(users).set({ role: spec.role }).where(eq(users.id, existing.id));
  let passwordUpdated = false;
  if (!existing.passwordHash || !(await verifyPassword(spec.password, existing.passwordHash))) {
    await setPassword(db, existing.id, spec.password);
    passwordUpdated = true;
  }
  let workspace = await getDefaultWorkspace(db, existing.id);
  if (!workspace) {
    const [created] = await db
      .insert(workspaces)
      .values({ id: newId('wsp'), name: 'Personal' })
      .returning();
    await db
      .insert(workspaceMembers)
      .values({ workspaceId: created!.id, userId: existing.id, role: 'owner' });
    workspace = created!;
  }
  return { user: existing, workspace, created: false, passwordUpdated };
}
