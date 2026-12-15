import type { AppError } from '../lib/errors.js';
import type { Key, Translate } from './i18n.js';

/**
 * UI texts for error codes (`AppError.code`), so a page shows the error in the page language.
 * Errors without an entry show their own (English) message, which is also what the API and the AI
 * get. A text may use `{name}`-style placeholders: they are filled from the error's `details` when
 * it is a plain object (`new AppError(409, 'account_name_taken', '…', { name })`).
 *
 * A new user-facing error: give it its own code, add the code here and its text to
 * `src/web/i18n/errors.ts` (or the area's own dictionary).
 */
const ERROR_TEXTS: Partial<Record<string, Key>> = {
  not_found: 'error.code.not_found',
  edit_conflict: 'error.code.edit_conflict',
  self_change: 'error.code.self_change',
  admin_target: 'error.code.admin_target',
  confirm_email: 'error.code.confirm_email',
  no_workspace: 'error.code.no_workspace',
  unknown_plan: 'error.code.unknown_plan',
  unknown_limit: 'error.code.unknown_limit',
  bad_amount: 'error.code.bad_amount',
  past_date: 'error.code.past_date',
  amount_required: 'error.code.amount_required',
  plan_limit: 'error.code.plan_limit',
  payments_off: 'error.code.payments_off',
  plan_unavailable: 'error.code.plan_unavailable',
  special_plan: 'error.code.special_plan',
  same_plan: 'error.code.same_plan',
  other_provider: 'error.code.other_provider',
  no_subscription: 'error.code.no_subscription',
  provider_refused: 'error.code.provider_refused',
  provider_unavailable: 'error.code.provider_unavailable',
  paid_subscription: 'error.code.paid_subscription',
  team_admin_only: 'error.code.team_admin_only',
  team_owner_only: 'error.code.team_owner_only',
  not_account_owner: 'error.code.not_account_owner',
  team_owner_stays: 'error.code.team_owner_stays',
  invite_wrong_email: 'error.code.invite_wrong_email',
  already_member: 'error.code.already_member',
  team_limit: 'error.code.team_limit',
  team_full: 'error.code.team_full',
  team_no_plan: 'error.code.team_no_plan',
  plan_too_small: 'error.code.plan_too_small',
  not_team_payer: 'error.code.not_team_payer',
  team_owner_pays: 'error.code.team_owner_pays',
  csrf: 'error.csrf',
  account_name_taken: 'error.code.account_name_taken',
  account_name_invalid: 'error.code.account_name_invalid',
  connect_link_expired: 'error.code.connect_link_expired',
  connect_app_removed: 'error.code.connect_app_removed',
  connect_other_user: 'error.code.connect_other_user',
  connect_no_code: 'error.code.connect_no_code',
  oauth_denied: 'error.code.oauth_denied',
  invalid_email: 'error.code.invalid_email',
  share_owner: 'error.code.share_owner',
  share_team_account: 'error.code.share_team_account',
  totp_exists: 'error.code.totp_exists',
  profile_limit: 'error.code.profile_limit',
  profile_address_taken: 'error.code.profile_address_taken',
  app_name_required: 'error.code.app_name_required',
  app_connected: 'error.code.app_connected',
  service_id_invalid: 'error.code.service_id_invalid',
  service_id_taken: 'error.code.service_id_taken',
  service_in_use: 'error.code.service_in_use',
  mcp_unreachable: 'error.code.mcp_unreachable',
  mcp_no_oauth: 'error.code.mcp_no_oauth',
  no_account: 'error.code.no_account',
  ai_key_invalid: 'error.code.ai_key_invalid',
  ai_key_limit: 'error.code.ai_key_limit',
  trigger_limit: 'error.code.trigger_limit',
  telegram_other_account: 'error.code.telegram_other_account',
};

/** The codes that have a UI text (for tests). */
export const translatedErrorCodes = (): string[] => Object.keys(ERROR_TEXTS);

const varsOf = (details: unknown): Record<string, string | number> | undefined => {
  if (!details || typeof details !== 'object' || Array.isArray(details)) return undefined;
  const vars: Record<string, string | number> = {};
  for (const [name, value] of Object.entries(details))
    if (typeof value === 'string' || typeof value === 'number') vars[name] = value;
  return vars;
};

/** The error as the page shows it: its UI text in the page language, or its own message. */
export function errorMessage(t: Translate, error: AppError): string {
  const key = ERROR_TEXTS[error.code];
  if (!key) return error.message;
  const text = t(key, varsOf(error.details));
  // A text whose details did not come along would show "{name}": the error's own words say more.
  return /\{\w+\}/.test(text) ? error.message : text;
}
