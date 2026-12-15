/**
 * Texts of user-facing errors by code (see `src/web/error-texts.ts`). Placeholders come from the
 * error's `details`.
 */
export const errorsEn = {
  'error.code.account_name_taken': 'An account named “{name}” already exists. Choose another name.',
  'error.code.account_name_invalid': 'Account names use 1–32 lowercase letters, digits, “-” or “_”.',
  'error.code.connect_link_expired':
    'This connection link has expired or was already used. Start connecting the account again.',
  'error.code.connect_app_removed':
    'The sign-in app used for this connection was removed. Start connecting the account again.',
  'error.code.connect_other_user':
    'This connection was started by another user. Sign in with that account or start again.',
  'error.code.connect_no_code': '{service} did not confirm the sign-in. Start connecting the account again.',
  'error.code.oauth_denied': '{service} did not grant access: {reason}',
  'error.code.invalid_email': 'Enter a valid email address.',
  'error.code.share_owner': 'The owner already has full access.',
  'error.code.share_team_account': 'A team account is already shared with the whole team.',
  'error.code.totp_exists': 'An authenticator app is already set up.',
  'error.code.profile_limit': 'You can have up to {max} access profiles.',
  'error.code.profile_address_taken': 'An access profile with the address “{address}” already exists.',
  'error.code.app_name_required': 'Give the app a name.',
  'error.code.app_connected': 'Disconnect the app before removing it.',
  'error.code.service_id_invalid': 'The service ID takes 2–24 lowercase letters, digits or underscores.',
  'error.code.service_id_taken': 'A service with the ID “{id}” already exists. Choose another ID.',
  'error.code.service_in_use': 'Delete the accounts of this service first.',
  'error.code.mcp_unreachable': 'Could not connect to the MCP server: {message}',
  'error.code.mcp_no_oauth': 'This MCP server does not offer OAuth sign-in. Choose another sign-in method.',
  'error.code.no_account': 'Connect an account first: the server only lists its tools to signed-in users.',
  'error.code.ai_key_invalid': 'This does not look like an API key. Copy the whole key and try again.',
  'error.code.ai_key_limit': 'You can add up to {max} AI keys.',
  'error.code.trigger_limit': 'You can have up to {max} triggers. Delete one you no longer need.',
  'error.code.telegram_other_account':
    'This account belongs to another Telegram account. Connect this one as a new account.',
  'error.code.edit_conflict':
    'Not saved: this was changed somewhere else (another window, a teammate or your AI app) after you opened it. The page now shows the current version: make your change again if it is still needed.',
} as const;

export const errorsRu: Record<keyof typeof errorsEn, string> = {
  'error.code.account_name_taken': 'Аккаунт с именем «{name}» уже есть. Выберите другое имя.',
  'error.code.account_name_invalid':
    'В имени аккаунта 1–32 символа: строчные латинские буквы, цифры, «-» или «_».',
  'error.code.connect_link_expired':
    'Ссылка для подключения устарела или уже использована. Начните подключение заново.',
  'error.code.connect_app_removed':
    'Приложение для входа, через которое шло подключение, удалено. Начните подключение заново.',
  'error.code.connect_other_user':
    'Это подключение начал другой пользователь. Войдите в его аккаунт или начните заново.',
  'error.code.connect_no_code': '{service} не подтвердил вход. Начните подключение заново.',
  'error.code.oauth_denied': '{service} не дал доступ: {reason}',
  'error.code.invalid_email': 'Укажите правильный адрес почты.',
  'error.code.share_owner': 'У владельца уже есть полный доступ.',
  'error.code.share_team_account': 'Командный аккаунт и так доступен всей команде.',
  'error.code.totp_exists': 'Приложение-аутентификатор уже настроено.',
  'error.code.profile_limit': 'Можно создать не больше {max} {max|профиля|профилей|профилей} доступа.',
  'error.code.profile_address_taken': 'Профиль доступа с адресом «{address}» уже есть.',
  'error.code.app_name_required': 'Дайте приложению название.',
  'error.code.app_connected': 'Сначала отключите приложение, потом удаляйте его.',
  'error.code.service_id_invalid':
    'В ID сервиса 2–24 символа: строчные латинские буквы, цифры или подчёркивания.',
  'error.code.service_id_taken': 'Сервис с ID «{id}» уже есть. Выберите другой ID.',
  'error.code.service_in_use': 'Сначала удалите аккаунты этого сервиса.',
  'error.code.mcp_unreachable': 'Не удалось подключиться к MCP-серверу: {message}',
  'error.code.mcp_no_oauth':
    'Этот MCP-сервер не поддерживает вход через OAuth. Выберите другой способ входа.',
  'error.code.no_account':
    'Сначала подключите аккаунт: сервер показывает свои инструменты только после входа.',
  'error.code.ai_key_invalid': 'Это не похоже на API-ключ. Скопируйте ключ целиком и попробуйте снова.',
  'error.code.ai_key_limit': 'Можно добавить не больше {max} {max|ключа|ключей|ключей} ИИ.',
  'error.code.trigger_limit':
    'Можно создать не больше {max} {max|триггера|триггеров|триггеров}. Удалите ненужный.',
  'error.code.telegram_other_account':
    'Этот аккаунт привязан к другому аккаунту Telegram. Подключите этот как новый аккаунт.',
  'error.code.edit_conflict':
    'Не сохранено: после того как вы открыли страницу, это изменили в другом месте (в другом окне, коллега или ваше ИИ-приложение). Сейчас на странице текущая версия: внесите правку заново, если она ещё нужна.',
};
