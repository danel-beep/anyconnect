import type { AccountService } from './core/accounts.js';
import { ensureAdmin, ensurePasswordUser } from './core/identity.js';
import { runMigrations } from './db/migrate.js';
import type { Services } from './services.js';

/** Startup tasks: migrations, the bootstrap owner, and demo accounts for a brand-new workspace. */
export async function bootstrap(services: Services): Promise<void> {
  const { config, logger, db, accounts } = services;
  if (config.migrateOnStart) {
    await runMigrations(config.database.url);
    logger.info('database migrations applied');
  }
  await services.messaging.init();
  // Before anything hashes with them; see SEEDED_FROM_MASTER_KEY.
  await services.dataKeys.warm();
  if (services.secrets.usingDevelopmentKey) {
    logger.warn('ENCRYPTION_KEY is not set: using an insecure development key. Never do this in production.');
  }
  const encryption = await accounts.upgradeEncryption();
  if (encryption.upgraded || encryption.rewrapped) {
    logger.info(encryption, 'account encryption upgraded');
  }
  const oauthTokens = await services.tokens.upgradeEncryption();
  if (oauthTokens.upgraded) logger.info(oauthTokens, 'account OAuth tokens moved to account keys');
  if (encryption.failed || oauthTokens.failed) {
    // A key problem, not a crash: still tracked, so the admin panel shows it until it is fixed.
    services.ops.errors.capture(
      new Error(
        'Some account secrets cannot be decrypted with the configured keys (check ENCRYPTION_KEYS_PREVIOUS)',
      ),
      { source: 'startup', context: { step: 'encryption', failed: encryption.failed + oauthTokens.failed } },
    );
  }
  await setupTelegram(services);
  const linked = await services.aiClients.backfill();
  if (linked.grants || linked.tokens) logger.info(linked, 'existing AI apps linked to AI clients');
  await ensureReviewAccount(services);
  if (!config.admin) {
    if (!config.site.google)
      logger.warn('Neither ADMIN_EMAIL / ADMIN_PASSWORD nor Google sign-in is set up: nobody can sign in.');
    else if (config.site.adminEmails.length === 0)
      logger.warn('ADMIN_EMAILS is not set: nobody gets the admin panel.');
    return;
  }
  const result = await ensureAdmin(db, config.admin);
  // The hub owner is not limited by the plans meant for visitors.
  await services.entitlements.ensurePlan(result.workspace.id, 'unlimited');
  if (result.created) logger.info({ email: result.user.email }, 'owner account created');
  if (result.passwordUpdated)
    logger.info({ email: result.user.email }, 'owner password updated from ADMIN_PASSWORD');
  if (result.created && config.seedDemoAccounts) {
    await seedDemoAccounts(accounts, result.workspace.id);
    logger.info('demo accounts created');
  }
}

/** Two accounts of the built-in Demo service: enough to try tools and multi-account routing. */
async function seedDemoAccounts(accounts: AccountService, workspaceId: string): Promise<void> {
  await accounts.create(workspaceId, {
    connectorId: 'demo',
    name: 'main',
    label: 'Demo — main',
    description: 'First test account',
    config: { greeting: 'Hello' },
    credentials: { secret: 'demo-secret-main' },
  });
  await accounts.create(workspaceId, {
    connectorId: 'demo',
    name: 'second',
    label: 'Demo — second',
    description: 'Second test account, shows multi-account routing',
    config: { greeting: 'Привет' },
    credentials: { secret: 'demo-secret-second' },
  });
}

/**
 * The sign-in AI app directories' reviewers get (REVIEW_ACCOUNT_EMAIL / _PASSWORD): a plain user
 * with a password and no second factor, on the unlimited plan, with the Demo accounts connected so
 * every hub tool can be tried without connecting a real service.
 */
async function ensureReviewAccount(services: Services): Promise<void> {
  const review = services.config.directories.reviewAccount;
  if (!review) return;
  const result = await ensurePasswordUser(services.db, { ...review, role: 'user' });
  await services.entitlements.ensurePlan(result.workspace.id, 'unlimited');
  const existing = await services.accounts.list(result.workspace.id);
  if (!existing.some((a) => a.connectorId === 'demo'))
    await seedDemoAccounts(services.accounts, result.workspace.id);
  if (result.created) services.logger.info({ email: review.email }, 'directory review account created');
}

/** Points the hub's Telegram bot at our webhook (Telegram only delivers to https URLs). */
async function setupTelegram(services: Services): Promise<void> {
  const { telegramBot: bot, config, logger } = services;
  if (!bot) return;
  if (!config.publicUrl.startsWith('https://')) {
    logger.warn(
      'TELEGRAM_BOT_TOKEN is set but PUBLIC_URL is not https: Telegram confirmations are disabled.',
    );
    return;
  }
  try {
    await bot.setWebhook(`${config.publicUrl}/telegram/webhook`, services.telegramWebhook.secret);
    logger.info({ bot: await bot.getUsername() }, 'telegram bot connected');
  } catch (error) {
    // Confirmations still work on the web page, but Telegram ones stay off until the next start.
    services.ops.errors.capture(error, { source: 'startup', context: { step: 'telegram_webhook' } });
  }
}
