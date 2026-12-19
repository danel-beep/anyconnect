import { parseArgs } from 'node:util';
import { findPlan, METRICS, PLANS } from '../billing/plans.js';
import { loadConfig } from '../config.js';
import { toAccountView } from '../core/accounts.js';
import { createUser, findUserByEmail, getDefaultWorkspace } from '../core/identity.js';
import { runMigrations } from '../db/migrate.js';
import { generateKey } from '../lib/crypto.js';
import { createLogger } from '../logger.js';
import { migrationState } from '../ops/builtin-checks.js';
import { formatKeyStatus } from '../ops/key-rotation.js';
import { formatRestoreReport } from '../ops/restore-check.js';
import { createServices, type Services } from '../services.js';
import { verifyBackup } from './backup-verify.js';

const HELP = `Manyplug admin CLI

Usage: npm run cli -- <command> [options]

  keys:generate                          Print a new ENCRYPTION_KEY
  keys:status                            Which keys stored secrets are under; whether a previous
                                         key can be removed (docs/OPERATIONS.md, key rotation)
  keys:rotate                            Re-encrypt every stored secret with the current ENCRYPTION_KEY
                                         now (run after moving the old key to ENCRYPTION_KEYS_PREVIOUS;
                                         safe to repeat or interrupt, goes on where it stopped)
  db:migrate                             Apply database migrations
  db:status                              Migrations applied vs. shipped with this build
  health                                 Run the health checks (exit code 1 when one is down)
  jobs:list                              Background jobs and their latest runs
  jobs:run --name JOB                    Run a background job now, in this process
  errors:list [--q resolved]             Recent errors from the built-in error tracker
  backup:run                             Back up the database to the bucket now
  backup:list                            Backups in the bucket, newest first
  backup:restore --key KEY --target-url URL --yes
                                         Restore a backup into the database at URL (replaces its
                                         tables; prefer a new, empty database)
  backup:verify --key KEY --target-url URL --yes
                                         Practice restore: restore into a scratch database, migrate
                                         it and check its data opens with this server's keys
  users:create --email E --password P    Create a user with a personal workspace
  users:password --email E --password P  Set a user's password
  users:2fa:reset --email E              Remove a user's second factors (lost authenticator):
                                         authenticator app, passkeys, recovery codes
  users:list [--q TEXT]                  List users with plan and usage
  users:role --email E --role admin|user Make a user an administrator (or remove the role)
  users:suspend --email E [--reason R]   Suspend a user (signs them out everywhere)
  users:reactivate --email E             Let a suspended user sign in again
  plans:list                             List plans and their limits
  plans:set --email E --plan ID [--days N]
                                         Put a user on a plan (optionally for N days); the teams
                                         they pay for run on it too
  limits:grant --email E --metric M (--amount N | --unlimited) [--days N] [--reason R]
                                         Add an extra limit on top of the plan
  connectors:list                        List available services
  accounts:list [--email E]              List connected accounts
  accounts:add --connector C --label L [--name N] [--description D]
               [--config JSON] [--credentials JSON] [--email E]
  accounts:remove --id ID [--email E]
  tokens:create --name NAME [--days N] [--api] [--email E]
                                         Create a personal access token (shown once); MCP only,
                                         --api also allows the management REST API
  tools:list [--email E]                 Show the MCP tools the AI sees
  exposure:set --mode grouped|per_account [--email E]
  listing:set --mode auto|direct|discovery [--email E]

--email selects the user (defaults to ADMIN_EMAIL).`;

function parseJson(value: string | undefined, what: string): Record<string, unknown> | undefined {
  if (value === undefined) return undefined;
  try {
    return JSON.parse(value);
  } catch {
    throw new Error(`--${what} must be valid JSON`);
  }
}

async function workspaceFor(services: Services, email: string | undefined) {
  const address = email ?? services.config.admin?.email;
  if (!address) throw new Error('Pass --email or set ADMIN_EMAIL');
  const user = await findUserByEmail(services.db, address);
  if (!user) throw new Error(`No user with email ${address}`);
  const workspace = await getDefaultWorkspace(services.db, user.id);
  if (!workspace) throw new Error(`User ${address} has no workspace`);
  return { user, workspace };
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 ** 2) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 ** 3) return `${(bytes / 1024 ** 2).toFixed(1)} MB`;
  return `${(bytes / 1024 ** 3).toFixed(2)} GB`;
}

async function main() {
  const [command, ...rest] = process.argv.slice(2);
  if (!command || command === 'help' || command === '--help') {
    console.log(HELP);
    return;
  }
  if (command === 'keys:generate') {
    console.log(generateKey());
    return;
  }

  const { values } = parseArgs({
    args: rest,
    options: {
      email: { type: 'string' },
      password: { type: 'string' },
      connector: { type: 'string' },
      name: { type: 'string' },
      label: { type: 'string' },
      description: { type: 'string' },
      config: { type: 'string' },
      credentials: { type: 'string' },
      id: { type: 'string' },
      days: { type: 'string' },
      mode: { type: 'string' },
      role: { type: 'string' },
      reason: { type: 'string' },
      plan: { type: 'string' },
      metric: { type: 'string' },
      amount: { type: 'string' },
      unlimited: { type: 'boolean' },
      api: { type: 'boolean' },
      q: { type: 'string' },
      key: { type: 'string' },
      'target-url': { type: 'string' },
      yes: { type: 'boolean' },
    },
  });

  const config = loadConfig();
  const services = createServices(config, { logger: createLogger({ level: 'warn' }) });
  try {
    switch (command) {
      case 'db:migrate':
        await runMigrations(services.config.database.url);
        console.log('Migrations applied.');
        break;
      case 'db:status': {
        const m = await migrationState(services.database.pool);
        console.log(`Migrations: ${m.applied} applied, ${m.expected} in this build (${m.state}).`);
        if (m.state === 'pending') process.exitCode = 1;
        break;
      }
      case 'health': {
        const report = await services.ops.health.run({ timeoutMs: 10_000 });
        for (const c of report.checks) {
          console.log(`${c.status.padEnd(8)} ${c.name.padEnd(12)} ${c.detail ?? ''} (${c.ms} ms)`);
        }
        console.log(`overall: ${report.status}`);
        if (report.status === 'down') process.exitCode = 1;
        break;
      }
      case 'jobs:list': {
        const runs = new Map((await services.ops.jobRuns.list()).map((r) => [r.name, r]));
        for (const job of services.jobs.definitionsList) {
          const run = runs.get(job.name);
          console.log(
            `${job.name.padEnd(28)} ${(job.cron ?? '').padEnd(14)} ok ${run?.lastSucceededAt?.toISOString() ?? '—'}  failed ${run?.lastFailedAt?.toISOString() ?? '—'}  runs ${run?.runs ?? 0}`,
          );
        }
        break;
      }
      case 'jobs:run': {
        if (!values.name) throw new Error('--name JOB (see jobs:list)');
        await services.jobs.runNow(values.name);
        console.log(`Job ${values.name} done.`);
        break;
      }
      case 'errors:list': {
        const groups = await services.ops.errorStore.list({
          status: values.q === 'resolved' ? 'resolved' : 'open',
          limit: 50,
        });
        for (const g of groups) {
          console.log(
            `${g.lastSeenAt.toISOString()}  ×${g.count}  ${g.source}  ${g.type}: ${g.message.slice(0, 120)}  (ref ${g.lastRef ?? '—'})`,
          );
        }
        if (groups.length === 0) console.log('No errors.');
        break;
      }
      case 'backup:run':
      case 'backup:list':
      case 'backup:restore':
      case 'backup:verify': {
        const backups = services.backups;
        if (!backups) throw new Error('Backups are not configured: set BACKUP_S3_* (see docs/OPERATIONS.md)');
        if (command === 'backup:run') {
          const result = await backups.run();
          console.log(
            `Uploaded ${result.key} (${formatBytes(result.size)}); old backups deleted: ${result.pruned}.`,
          );
        } else if (command === 'backup:list') {
          const list = await backups.list();
          for (const b of list)
            console.log(`${b.createdAt.toISOString()}  ${formatBytes(b.size).padStart(9)}  ${b.key}`);
          if (list.length === 0) console.log('No backups yet.');
        } else {
          const key = values.key;
          const target = values['target-url'];
          if (!key || !target) throw new Error('Pass --key (from backup:list) and --target-url');
          const where = new URL(target);
          if (!values.yes) {
            throw new Error(
              `This replaces the tables of database "${where.pathname.slice(1)}" on ${where.host}. Run again with --yes to go ahead.`,
            );
          }
          if (command === 'backup:verify') {
            const report = await verifyBackup(services, key, target);
            console.log(formatRestoreReport(report));
            if (!report.ok) process.exitCode = 1;
          } else {
            await backups.restore(key, target);
            console.log(
              `Restored ${key} into ${where.host}${where.pathname}. Run db:migrate if this build is newer.`,
            );
          }
        }
        break;
      }
      case 'keys:status': {
        const status = await services.keyRotation.status();
        console.log(formatKeyStatus(status));
        if (Object.keys(status.unknown).length) process.exitCode = 1;
        break;
      }
      case 'keys:rotate': {
        const result = await services.accounts.upgradeEncryption();
        console.log(
          `Accounts upgraded to their own data key: ${result.upgraded}; data keys re-wrapped: ${result.rewrapped}; unreadable: ${result.failed}.`,
        );
        const pass = await services.keyRotation.run({ restart: true });
        for (const column of pass.columns.filter((c) => c.rotated || c.unreadable))
          console.log(`  ${column.target}: re-encrypted ${column.rotated}, unreadable ${column.unreadable}`);
        console.log(
          `Re-encrypted with key ${pass.keyId}: ${pass.rotated}; unreadable: ${pass.unreadable}. Now run keys:status.`,
        );
        if (result.failed || pass.unreadable) process.exitCode = 1;
        break;
      }
      case 'users:create': {
        if (!values.email || !values.password) throw new Error('--email and --password are required');
        const { user, workspace } = await createUser(services.db, {
          email: values.email,
          password: values.password,
        });
        console.log(`Created ${user.email} (${user.id}), workspace ${workspace.id}`);
        break;
      }
      case 'users:password': {
        if (!values.email || !values.password) throw new Error('--email and --password are required');
        const user = await findUserByEmail(services.db, values.email);
        if (!user) throw new Error('User not found');
        const ended = await services.users.changePassword(user.id, values.password);
        console.log(`Password updated. Signed out of ${ended} browser session(s).`);
        break;
      }
      case 'users:2fa:reset': {
        if (!values.email) throw new Error('--email is required');
        const user = await findUserByEmail(services.db, values.email);
        if (!user) throw new Error('User not found');
        const removed = await services.secondFactors.reset(user.id);
        // The lost phone or key may still be signed in somewhere: that browser has to sign in again too.
        const ended = await services.users.endSessions(user.id);
        console.log(
          `Second factors removed for ${user.email}: authenticator app ${removed.totp ? 'yes' : 'no'}, ` +
            `passkeys ${removed.passkeys}, unused recovery codes ${removed.recoveryCodes}; ` +
            `signed out of ${ended} browser session(s). ` +
            'The user can now sign in with the first factor alone and set up new factors on /security.',
        );
        break;
      }
      case 'users:list': {
        const list = await services.adminPanel.listUsers({ q: values.q, perPage: 100 });
        for (const item of list.items) {
          const u = item.user;
          console.log(
            [
              u.email,
              u.role,
              u.status,
              item.planId,
              `accounts ${item.accounts}`,
              `actions ${item.actionsThisMonth}`,
            ].join('\t'),
          );
        }
        console.log(`${list.total} users`);
        break;
      }
      case 'users:role': {
        if (!values.email || (values.role !== 'admin' && values.role !== 'user'))
          throw new Error('--email and --role admin|user are required');
        const user = await findUserByEmail(services.db, values.email);
        if (!user) throw new Error('User not found');
        await services.users.setRole(user.id, values.role);
        if (values.role === 'user' && services.config.site.adminEmails.includes(user.email))
          console.log(
            'Note: this email is in ADMIN_EMAILS / ADMIN_EMAIL; remove it there too, or it becomes admin again at the next sign-in.',
          );
        console.log(`${user.email} is now ${values.role}.`);
        break;
      }
      case 'users:suspend':
      case 'users:reactivate': {
        if (!values.email) throw new Error('--email is required');
        const user = await findUserByEmail(services.db, values.email);
        if (!user) throw new Error('User not found');
        const suspend = command === 'users:suspend';
        await services.users.setStatus(
          user.id,
          suspend ? 'suspended' : 'active',
          suspend ? (values.reason ?? null) : null,
        );
        console.log(`${user.email} is now ${suspend ? 'suspended' : 'active'}.`);
        break;
      }
      case 'plans:list': {
        for (const plan of PLANS) {
          const limits = Object.entries(plan.limits)
            .map(([k, v]) => `${k}=${v ?? 'unlimited'}`)
            .join(' ');
          const price = `${plan.priceMonthly} USD/mo`;
          console.log([plan.id, price, plan.public ? '' : '(hidden)', limits].join('\t'));
        }
        break;
      }
      case 'plans:set': {
        const plan = findPlan(values.plan);
        if (!plan) throw new Error('--plan is required and must be a plan id (see plans:list)');
        // Plans are people's: a team runs on the plan of whoever pays for it.
        const { workspace } = await workspaceFor(services, values.email);
        const days = values.days ? Number(values.days) : undefined;
        if (days !== undefined && !(Number.isInteger(days) && days > 0))
          throw new Error('--days must be a positive whole number');
        await services.entitlements.setPlan(workspace.id, plan.id, {
          provider: 'manual',
          periodEnd: days ? new Date(Date.now() + days * 86_400_000) : null,
          note: 'set with the CLI',
        });
        console.log(`Workspace ${workspace.id} is on ${plan.id}${days ? ` for ${days} days` : ''}.`);
        break;
      }
      case 'limits:grant': {
        if (!values.metric) throw new Error(`--metric is required (${METRICS.join(', ')})`);
        if (!values.unlimited && !values.amount) throw new Error('--amount N or --unlimited is required');
        const { user, workspace } = await workspaceFor(services, values.email);
        const days = values.days ? Number(values.days) : undefined;
        const grant = await services.entitlements.grant(workspace.id, {
          metric: values.metric,
          amount: values.unlimited ? null : Number(values.amount),
          expiresAt: days ? new Date(Date.now() + days * 86_400_000) : null,
          reason: values.reason ?? 'granted with the CLI',
          grantedBy: null,
        });
        const until = grant.expiresAt ? ` until ${grant.expiresAt.toISOString()}` : '';
        console.log(`Granted ${grant.amount ?? 'unlimited'} ${grant.metric} to ${user.email}${until}.`);
        break;
      }
      case 'connectors:list':
        for (const c of services.connectors.builtin.all()) {
          console.log(`${c.id.padEnd(16)} ${c.name} — ${c.description}`);
          console.log(`${''.padEnd(16)} actions: ${c.actions.map((a) => a.name).join(', ')}`);
        }
        break;
      case 'accounts:list': {
        const { workspace } = await workspaceFor(services, values.email);
        const rows = await services.accounts.list(workspace.id);
        if (rows.length === 0) console.log('No accounts.');
        for (const row of rows.map(toAccountView)) {
          console.log(
            `${row.id}  ${row.connectorId}/${row.name}  "${row.label}"  ${row.enabled ? row.status : 'disabled'}${row.identity ? `  ${row.identity}` : ''}`,
          );
        }
        break;
      }
      case 'accounts:add': {
        if (!values.connector || !values.label) throw new Error('--connector and --label are required');
        const { workspace } = await workspaceFor(services, values.email);
        const row = await services.accounts.create(workspace.id, {
          connectorId: values.connector,
          label: values.label,
          ...(values.name ? { name: values.name } : {}),
          ...(values.description ? { description: values.description } : {}),
          ...(values.config ? { config: parseJson(values.config, 'config') } : {}),
          ...(values.credentials ? { credentials: parseJson(values.credentials, 'credentials') } : {}),
        });
        const test = await services.accounts.test(workspace.id, row.id, services.logger);
        console.log(
          `Added ${row.connectorId}/${row.name} (${row.id}). Test: ${test.ok ? 'ok' : `failed — ${test.message}`}`,
        );
        break;
      }
      case 'accounts:remove': {
        if (!values.id) throw new Error('--id is required');
        const { workspace } = await workspaceFor(services, values.email);
        await services.accounts.delete(workspace.id, values.id);
        console.log('Removed.');
        break;
      }
      case 'tokens:create': {
        if (!values.name) throw new Error('--name is required');
        const { user, workspace } = await workspaceFor(services, values.email);
        const { token } = await services.apiTokens.create({
          workspaceId: workspace.id,
          userId: user.id,
          name: values.name,
          ...(values.days ? { expiresInDays: Number(values.days) } : {}),
          scopes: values.api ? ['mcp', 'api'] : ['mcp'],
        });
        console.log(token);
        console.error('Store it now: it cannot be shown again.');
        break;
      }
      case 'tools:list': {
        const { user, workspace } = await workspaceFor(services, values.email);
        const catalog = await services.hub.getCatalog({
          kind: 'session',
          userId: user.id,
          workspaceId: workspace.id,
          scopes: ['mcp', 'api'],
        });
        const { stats } = catalog;
        console.log(
          `Exposure: ${catalog.mode}, listing: ${catalog.listing} (${catalog.listed.length} of ${stats.totalTools} tools listed, ~${stats.listedTokens} tokens; all tools ~${stats.directTokens}, budget ${stats.budget})\n`,
        );
        for (const tool of catalog.tools) console.log(`${tool.name}\n  ${tool.description}\n`);
        break;
      }
      case 'exposure:set': {
        if (values.mode !== 'grouped' && values.mode !== 'per_account')
          throw new Error('--mode grouped|per_account');
        const { workspace } = await workspaceFor(services, values.email);
        await services.admin.updateSettings(workspace.id, { toolExposure: values.mode });
        console.log(`Tool exposure set to ${values.mode}.`);
        break;
      }
      case 'listing:set': {
        const mode = values.mode;
        if (mode !== 'auto' && mode !== 'direct' && mode !== 'discovery')
          throw new Error('--mode auto|direct|discovery');
        const { workspace } = await workspaceFor(services, values.email);
        await services.admin.updateSettings(workspace.id, { toolListing: mode });
        console.log(`Tool listing set to ${mode}.`);
        break;
      }
      default:
        console.error(`Unknown command: ${command}\n`);
        console.log(HELP);
        process.exitCode = 1;
    }
  } finally {
    await services.close();
  }
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
});
