import type { Analytics } from '../analytics/index.js';
import type { StartClaims } from '../billing/start-claims.js';
import type { AccountAlerts } from '../core/account-alerts.js';
import type { ActivityRetention, ActivityService } from '../core/activity.js';
import type { AuditEventService } from '../core/audit-events.js';
import type { CustomServiceManager } from '../core/custom-services.js';
import type { FileStore } from '../core/files.js';
import type { AccountHealthService } from '../core/health.js';
import type { BillingNotices } from '../notices/billing-notices.js';
import type { OpsAlerts } from '../ops/alerts.js';
import type { BackupService } from '../ops/backups.js';
import type { KeyRotation } from '../ops/key-rotation.js';
import type { StatusService } from '../ops/status.js';
import type { JobContext, JobDefinition } from './queue.js';

/** Jobs every hub runs. New recurring work is added here (or registered by a feature module). */
export function builtinJobs(deps: {
  health: AccountHealthService;
  alerts: AccountAlerts;
  customServices: CustomServiceManager;
  billingNotices: BillingNotices;
  /** The free start once per person: claims the mailboxes and messenger accounts people connect. */
  startClaims: Pick<StartClaims, 'sweep'>;
  status: StatusService;
  /** Tells the hub's admins about its own problems. */
  opsAlerts: OpsAlerts;
  activity: ActivityService;
  /** Sign-ins and changes in the panel: kept as long as the activity log. */
  auditEvents?: Pick<AuditEventService, 'prune'> | undefined;
  /** How long each workspace keeps its activity log (the plan's `historyDays`). */
  retention: ActivityRetention;
  /** Present when a backup bucket is configured. */
  backups?: BackupService | undefined;
  analytics?: Analytics | undefined;
  /** Files tools pass between each other (`ctx.files`). */
  files?: Pick<FileStore, 'prune'> | undefined;
  /** Re-encrypts secrets under the current ENCRYPTION_KEY after a rotation. */
  keyRotation?: Pick<KeyRotation, 'run'> | undefined;
}): JobDefinition[] {
  const analytics = deps.analytics;
  const backups = deps.backups;
  const files = deps.files;
  const keyRotation = deps.keyRotation;
  return [
    ...(keyRotation
      ? [
          {
            name: 'keys.reencrypt',
            description: 'Re-encrypt stored secrets with the current ENCRYPTION_KEY after a key rotation',
            // Once a rotation is over this is one small read per column.
            cron: '*/10 * * * *',
            run: async (_data: unknown, ctx: JobContext) => {
              const result = await keyRotation.run({ signal: ctx.signal });
              if (result.rotated) ctx.logger.info({ rotated: result.rotated }, 'secrets re-encrypted');
              if (result.unreadable) {
                // Reported once: the columns are marked done and the next runs skip them.
                throw new Error(
                  `${result.unreadable} stored secret(s) open with no configured key (run keys:status)`,
                );
              }
            },
          },
        ]
      : []),
    ...(files
      ? [
          {
            name: 'files.prune',
            description: 'Delete files the hub kept for tools once they expire',
            cron: '*/30 * * * *',
            expectEveryMs: 45 * 60_000,
            run: async () => {
              await files.prune();
            },
          },
        ]
      : []),
    ...(backups
      ? [
          {
            name: 'backup.database',
            description: 'Back up the database to the configured bucket',
            cron: '17 3 * * *',
            expectEveryMs: 26 * 3_600_000,
            run: async () => {
              await backups.run();
            },
          },
        ]
      : []),
    ...(analytics?.enabled
      ? [
          {
            name: 'analytics.prune',
            description: 'Forget old visitor salts and analytics past their retention',
            cron: '23 0 * * *',
            expectEveryMs: 26 * 3_600_000,
            run: async () => {
              await analytics.prune();
            },
          },
        ]
      : []),
    {
      name: 'activity.prune',
      description:
        'Delete activity log entries (AI actions, sign-ins and changes) older than each plan keeps them',
      cron: '47 1 * * *',
      expectEveryMs: 26 * 3_600_000,
      run: async (_data, ctx) => {
        const { workspaces } = await deps.activity.prune(deps.retention);
        const events = (await deps.auditEvents?.prune(deps.retention))?.workspaces ?? 0;
        if (workspaces || events) ctx.logger.info({ workspaces, events }, 'activity log pruned');
      },
    },
    {
      name: 'status.sample',
      description: 'Record the status page sample of this minute',
      cron: '* * * * *',
      expectEveryMs: 10 * 60_000,
      timeoutMs: 50_000,
      run: async () => {
        await deps.status.sample();
      },
    },
    {
      name: 'ops.alerts',
      description: 'Tell the admins about outages, recoveries and new errors',
      cron: '* * * * *',
      expectEveryMs: 10 * 60_000,
      timeoutMs: 50_000,
      run: async () => {
        await deps.opsAlerts.run();
      },
    },
    {
      name: 'ops.deadlines',
      description: 'Remind the admins of service deadlines (src/ops/deadlines.ts)',
      cron: '0 8 * * *',
      expectEveryMs: 50 * 3_600_000,
      run: async () => {
        await deps.opsAlerts.remindDeadlines();
      },
    },
    {
      name: 'accounts.refresh_tokens',
      description: 'Refresh OAuth tokens that expire within 15 minutes',
      cron: '*/5 * * * *',
      expectEveryMs: 20 * 60_000,
      // Ends before the next run is due; what it did not get to is still due then.
      timeoutMs: 4 * 60_000,
      run: async (_data, ctx) => {
        await deps.health.refreshExpiringTokens(undefined, ctx.signal);
      },
    },
    {
      name: 'accounts.notify_reauth',
      description: 'Tell owners about accounts that need a new sign-in',
      cron: '*/5 * * * *',
      expectEveryMs: 20 * 60_000,
      run: async () => {
        await deps.alerts.notifyReauth();
      },
    },
    {
      name: 'accounts.health_check',
      description: 'Re-run the connection test of accounts not checked for a day',
      cron: '17 * * * *',
      expectEveryMs: 3 * 3_600_000,
      timeoutMs: 50 * 60_000,
      run: async (_data, ctx) => {
        await deps.health.checkStaleAccounts(undefined, undefined, ctx.signal);
      },
    },
    {
      name: 'services.refresh_tools',
      description: 'Re-read the tool lists of remote MCP servers',
      cron: '41 4 * * *',
      expectEveryMs: 50 * 3_600_000,
      timeoutMs: 30 * 60_000,
      run: async (_data, ctx) => {
        await deps.customServices.refreshAll(ctx.signal);
      },
    },
    {
      name: 'billing.start_claims',
      description: 'Continue an earlier free start when someone connects a mailbox already used for one',
      cron: '*/10 * * * *',
      expectEveryMs: 40 * 60_000,
      timeoutMs: 8 * 60_000,
      run: async (_data, ctx) => {
        const { moved } = await deps.startClaims.sweep(ctx.signal);
        if (moved) ctx.logger.info({ moved }, 'free starts continued from an earlier one');
      },
    },
    {
      name: 'billing.trial_reminders',
      description: 'Email workspaces whose free Pro trial ends within three days',
      cron: '7 10 * * *',
      run: async (_data, ctx) => {
        const sent = await deps.billingNotices.remindTrialEnding();
        if (sent) ctx.logger.info({ sent }, 'trial reminders sent');
      },
    },
  ];
}
