/**
 * Texts of the hub's own emails (billing notices, referrals). `ru` must have exactly the keys of
 * `en` (the type enforces it). Plain sentences: they are rendered as text and as simple HTML.
 */
export const emailEn = {
  'email.footer': 'You get this email because you have a {brand} account. Manage your plan: {url}',
  'email.hello': 'Hi,',
  'email.helloName': 'Hi {name},',
  'email.footer.account':
    'You get this email because you have a {brand} account: emails about its safety and connections always come.',
  'email.footer.triggers': 'You get this email because a trigger in your {brand} account reports by email.',
  'email.unsubscribe': 'Turn these emails off: {url}',
  'email.unsubscribeLink': 'Turn these emails off',
  'email.linkFallback': 'If the button does not work, open this link:',
  'email.signIn.subject': 'Your {brand} sign-in link',
  'email.signIn.body':
    'Press the button to sign in to {brand}. The link works for {minutes} minutes and only once.',
  'email.signIn.ignore': 'If you did not ask for it, ignore this email: nobody can sign in without the link.',
  'email.signIn.cta': 'Sign in to {brand}',
  'email.signIn.footer':
    'You get this email because someone asked for a {brand} sign-in link for this address.',
  'email.signoff': '— The {brand} team',

  'email.trialEnding.subject': 'Your {brand} Pro trial ends in {n} {n|day|days}',
  'email.trialEnding.body':
    'Your free Pro trial ends on {date}. After that your plan stays free and nothing is charged: you keep {actions} actions a month for the first weeks, then {after} a month, and up to {accounts} connected accounts.',
  'email.trialEnding.keep':
    'To keep Pro limits (and all your connected accounts), pick a plan before the trial ends.',
  'email.trialEnding.cta': 'See plans',

  'email.limitReached.subject': 'You have used all {limit} {brand} actions this month',
  'email.limitReached.body':
    'Your AI assistant reached the {limit} actions included in your {plan} plan this month. Calls to your services are paused until {date}; managing the hub from the chat still works.',
  'email.limitReached.upgrade': 'To continue right away, move to a bigger plan.',
  'email.limitReached.cta': 'Raise my limit',

  'email.paymentFailed.subject': 'Your {brand} payment did not go through',
  'email.paymentFailed.body':
    'We could not charge your card for the {plan} plan. Your plan keeps working for now; the payment provider will retry over the next days.',
  'email.paymentFailed.fix': 'Please check or update your payment method to keep the plan.',
  'email.paymentFailed.cta': 'Update payment method',

  'email.referral.subject': 'You got a month of {brand} Pro',
  'email.referral.body':
    'Someone you invited just started a paid plan. Thank you! Your workspace gets Pro until {date}.',
  'email.referral.bodyLimits':
    'Someone you invited just started a paid plan. Thank you! Your workspace gets Pro limits until {date}.',
  'email.referral.cta': 'Open my plan',

  'email.notice.telegramTip':
    'Link Telegram on the Confirmations page to get these as a message and approve with one tap.',
  'email.confirm.subject': 'Your trigger waits for your OK',
  'email.confirm.body': 'A trigger wants to: {action} ({service} · {account}).',
  'email.confirm.expires':
    'Nothing happens until you approve it. Without an answer it is cancelled in {minutes} minutes.',
  'email.confirm.cta': 'Review and approve',
  'email.trigger.subject': 'Trigger “{trigger}”',
  'email.trigger.what': '{service} · {account} · from {from}',
  'email.trigger.titleLine': '{title}',
  'email.trigger.preview': '“{preview}”',
  'email.trigger.ai': 'AI: {summary}',
  'email.trigger.cta': 'Open triggers',
  'email.paused.subject': 'Trigger “{trigger}” paused after {n} runs today',
  'email.aiLimit.subject': 'The AI key of “{trigger}” reached {n} runs today',
  'email.paused.body':
    'It starts again tomorrow (UTC), or now if you raise the limit. Nothing is lost: new events wait in the log.',
  'email.paused.cta': 'Change the limit',
  'email.aiKeyRejected.subject': '{provider} rejected your AI key “{key}”',
  'email.aiKeyRejected.reason': '{reason}',
  'email.aiKeyRejected.body':
    'Trigger “{trigger}” could not wake the AI: the key was revoked, deleted or lost access. Triggers keep trying it, and you hear about it once a day. Add a working key and switch your triggers to it.',
  'email.aiKeyRejected.cta': 'Open AI keys',
  'notice.security.subject': '{subject}',
  'notice.security.sign_in.title': 'New sign-in to your {brand} account',
  'notice.security.sign_in.fix':
    'Was it you? Then there is nothing to do. If not, change your password and end the other sessions in Settings.',
  'notice.security.sign_in.cta': 'Open Settings',
  'notice.security.app_connected.title': 'An AI app was connected to your {brand}',
  'notice.security.app_connected.fix':
    'Was it you? Then there is nothing to do. If not, disconnect it on the AI apps page: it loses access at once.',
  'notice.security.app_connected.cta': 'Open AI apps',
  'notice.security.token_created.title': 'An access token was created in your {brand}',
  'notice.security.token_created.fix':
    'Was it you? Then there is nothing to do. If not, revoke it on the AI apps page: it stops working at once.',
  'notice.security.token_created.cta': 'Open AI apps',
  'notice.security.totp_removed.title': 'The authenticator app was turned off in your {brand}',
  'notice.security.totp_removed.fix':
    'Was it you? Then there is nothing to do. If not, change your password and turn it back on.',
  'notice.security.totp_removed.cta': 'Open sign-in protection',
  'notice.security.passkey_removed.title': 'A passkey was removed from your {brand}',
  'notice.security.passkey_removed.fix':
    'Was it you? Then there is nothing to do. If not, change your password and check your sign-in protection.',
  'notice.security.passkey_removed.cta': 'Open sign-in protection',
  'notice.security.second_factor_failed.title': 'Wrong sign-in codes for your {brand} account',
  'notice.security.second_factor_failed.fix':
    'Someone passed the first sign-in step (the password, Google or an email link) and then entered wrong codes many times. The second step kept them out. Was it you? Then there is nothing to do. If not, change your password or secure your Google account.',
  'notice.security.second_factor_failed.cta': 'Open sign-in protection',
  'notice.ops.title.problem': '{brand}: something is wrong',
  'notice.ops.title.ok': '{brand}: everything works again',
  'notice.ops.title.deadline': '{brand}: a service deadline is coming',
  'notice.ops.deadline': 'In {n} {n|day|days} ({on} UTC): {what}',
  'notice.ops.deadlineToday': 'Today ({on} UTC): {what}',
  'notice.ops.down': '{component}: outage for {n} min',
  'notice.ops.degraded': '{component}: degraded for {n} min',
  'notice.ops.recovered': '{component}: works again after {n} min',
  'notice.ops.notRunning':
    '{brand} was not running for {n} min from {time}: check the Render logs for a crash or a failed deploy',
  'notice.ops.errors': 'New errors in the error tracker: {n}',
  'notice.ops.open': 'Open the System page',
  'notice.ops.footer': 'You get this because you are an admin of {brand}.',
  'emailPrefs.title': 'Email settings',
  'emailPrefs.group.triggers': 'Trigger reports',
  'emailPrefs.groupHint.triggers':
    'What your triggers report by email, paused triggers and AI keys the provider rejected. With Telegram linked, these come there instead.',
  'emailPrefs.group.plan': 'Plan news',
  'emailPrefs.groupHint.plan': 'A reminder before your trial ends and invite rewards.',
  'emailPrefs.ask': 'Stop getting “{group}” emails?',
  'emailPrefs.off': 'Done: “{group}” emails are off.',
  'emailPrefs.on': '“{group}” emails are on again.',
  'emailPrefs.always':
    'Emails about sign-ins, security, accounts that need a new sign-in and payments still come: the account needs them.',
  'emailPrefs.turnOff': 'Turn off',
  'emailPrefs.turnOn': 'Turn back on',
  'emailPrefs.settings': 'Open Settings',
  'emailPrefs.invalid': 'This link does not work. You can choose which emails you get in Settings.',
} as const;

export type EmailKey = keyof typeof emailEn;

export const emailRu: Record<EmailKey, string> = {
  'email.footer': 'Это письмо пришло, потому что у вас есть аккаунт {brand}. Управлять тарифом: {url}',
  'email.hello': 'Здравствуйте!',
  'email.helloName': 'Здравствуйте, {name}!',
  'email.footer.account':
    'Это письмо пришло, потому что у вас есть аккаунт {brand}: письма о его безопасности и подключениях приходят всегда.',
  'email.footer.triggers':
    'Это письмо пришло, потому что триггер в вашем аккаунте {brand} сообщает о событиях по почте.',
  'email.unsubscribe': 'Отключить такие письма: {url}',
  'email.unsubscribeLink': 'Отключить такие письма',
  'email.linkFallback': 'Если кнопка не работает, откройте ссылку:',
  'email.signIn.subject': 'Ссылка для входа в {brand}',
  'email.signIn.body':
    'Нажмите кнопку, чтобы войти в {brand}. Ссылка действует {minutes} минут и только один раз.',
  'email.signIn.ignore':
    'Если вы её не запрашивали, просто не открывайте письмо: без ссылки никто не войдёт.',
  'email.signIn.cta': 'Войти в {brand}',
  'email.signIn.footer':
    'Это письмо пришло, потому что кто-то запросил ссылку для входа в {brand} на этот адрес.',
  'email.signoff': '— Команда {brand}',

  'email.trialEnding.subject': 'Пробный период Pro в {brand} закончится через {n} {n|день|дня|дней}',
  'email.trialEnding.body':
    'Бесплатный пробный период Pro закончится {date}. Дальше тариф остаётся бесплатным, ничего не списывается: первые недели у вас будет {actions} действий в месяц, затем {after} в месяц и до {accounts} подключённых аккаунтов.',
  'email.trialEnding.keep':
    'Чтобы сохранить лимиты Pro (и все подключённые аккаунты), выберите тариф до конца пробного периода.',
  'email.trialEnding.cta': 'Посмотреть тарифы',

  'email.limitReached.subject': 'В этом месяце использованы все {limit} действий {brand}',
  'email.limitReached.body':
    'ИИ-ассистент израсходовал {limit} действий, которые входят в тариф «{plan}» в этом месяце. Обращения к сервисам приостановлены до {date}; управлять хабом из чата по-прежнему можно.',
  'email.limitReached.upgrade': 'Чтобы продолжить сразу, перейдите на тариф побольше.',
  'email.limitReached.cta': 'Увеличить лимит',

  'email.paymentFailed.subject': 'Оплата {brand} не прошла',
  'email.paymentFailed.body':
    'Не получилось списать оплату за тариф «{plan}». Пока тариф работает; платёжный сервис повторит попытку в ближайшие дни.',
  'email.paymentFailed.fix': 'Проверьте или обновите способ оплаты, чтобы сохранить тариф.',
  'email.paymentFailed.cta': 'Обновить способ оплаты',

  'email.referral.subject': 'Вам месяц {brand} Pro',
  'email.referral.body':
    'Человек, которого вы пригласили, оформил платный тариф. Спасибо! Ваше пространство получает Pro до {date}.',
  'email.referral.bodyLimits':
    'Человек, которого вы пригласили, оформил платный тариф. Спасибо! Ваше пространство получает лимиты Pro до {date}.',
  'email.referral.cta': 'Открыть тариф',

  'email.notice.telegramTip':
    'Подключите Telegram на странице подтверждений, чтобы получать это сообщением и подтверждать одной кнопкой.',
  'email.confirm.subject': 'Триггер ждёт вашего подтверждения',
  'email.confirm.body': 'Триггер хочет: {action} ({service} · {account}).',
  'email.confirm.expires':
    'Пока вы не подтвердите, ничего не произойдёт. Без ответа запрос отменится через {minutes} мин.',
  'email.confirm.cta': 'Посмотреть и подтвердить',
  'email.trigger.subject': 'Триггер «{trigger}»',
  'email.trigger.what': '{service} · {account} · от {from}',
  'email.trigger.titleLine': '{title}',
  'email.trigger.preview': '«{preview}»',
  'email.trigger.ai': 'ИИ: {summary}',
  'email.trigger.cta': 'Открыть триггеры',
  'email.paused.subject': 'Триггер «{trigger}» на паузе после {n} запусков за сегодня',
  'email.aiLimit.subject': 'Ключ ИИ у «{trigger}» достиг {n} запусков за сегодня',
  'email.paused.body':
    'Он снова заработает завтра (по UTC) или сразу, если поднять лимит. Ничего не теряется: новые события ждут в журнале.',
  'email.paused.cta': 'Изменить лимит',
  'email.aiKeyRejected.subject': '{provider} отклонил ваш ключ ИИ «{key}»',
  'email.aiKeyRejected.reason': '{reason}',
  'email.aiKeyRejected.body':
    'Триггер «{trigger}» не смог запустить ИИ: ключ отозван, удалён или потерял доступ. Триггеры продолжают пробовать его, а это письмо приходит раз в день. Добавьте рабочий ключ и переключите на него триггеры.',
  'email.aiKeyRejected.cta': 'Открыть ключи ИИ',

  'notice.security.subject': '{subject}',
  'notice.security.sign_in.title': 'Новый вход в ваш аккаунт {brand}',
  'notice.security.sign_in.fix':
    'Это были вы? Тогда ничего делать не нужно. Если нет, смените пароль и завершите остальные сессии в настройках.',
  'notice.security.sign_in.cta': 'Открыть настройки',
  'notice.security.app_connected.title': 'К вашему {brand} подключено ИИ-приложение',
  'notice.security.app_connected.fix':
    'Это были вы? Тогда ничего делать не нужно. Если нет, отключите его на странице «ИИ-приложения»: доступ пропадёт сразу.',
  'notice.security.app_connected.cta': 'Открыть ИИ-приложения',
  'notice.security.token_created.title': 'В вашем {brand} создан токен доступа',
  'notice.security.token_created.fix':
    'Это были вы? Тогда ничего делать не нужно. Если нет, отзовите его на странице «ИИ-приложения»: он сразу перестанет работать.',
  'notice.security.token_created.cta': 'Открыть ИИ-приложения',
  'notice.security.totp_removed.title': 'В вашем {brand} отключено приложение-аутентификатор',
  'notice.security.totp_removed.fix':
    'Это были вы? Тогда ничего делать не нужно. Если нет, смените пароль и включите его снова.',
  'notice.security.totp_removed.cta': 'Открыть защиту входа',
  'notice.security.passkey_removed.title': 'Из вашего {brand} удалён ключ доступа',
  'notice.security.passkey_removed.fix':
    'Это были вы? Тогда ничего делать не нужно. Если нет, смените пароль и проверьте защиту входа.',
  'notice.security.passkey_removed.cta': 'Открыть защиту входа',
  'notice.security.second_factor_failed.title': 'Неверные коды входа в ваш аккаунт {brand}',
  'notice.security.second_factor_failed.fix':
    'Кто-то прошёл первый шаг входа (пароль, Google или ссылку из письма), а потом много раз ввёл неверный код. Второй шаг его не пустил. Это были вы? Тогда ничего делать не нужно. Если нет, смените пароль или защитите свой аккаунт Google.',
  'notice.security.second_factor_failed.cta': 'Открыть защиту входа',
  'notice.ops.title.problem': '{brand}: что-то сломалось',
  'notice.ops.title.ok': '{brand}: всё снова работает',
  'notice.ops.title.deadline': '{brand}: приближается срок у сервиса',
  'notice.ops.deadline': 'Через {n} {n|день|дня|дней} ({on} UTC): {what}',
  'notice.ops.deadlineToday': 'Сегодня ({on} UTC): {what}',
  'notice.ops.down': '{component}: сбой уже {n} мин',
  'notice.ops.degraded': '{component}: перебои уже {n} мин',
  'notice.ops.recovered': '{component}: снова работает, сбой длился {n} мин',
  'notice.ops.notRunning':
    '{brand} не работал {n} мин с {time}: проверьте логи Render — падение или неудачный деплой',
  'notice.ops.errors': 'Новые ошибки в трекере ошибок: {n}',
  'notice.ops.open': 'Открыть страницу «Система»',
  'notice.ops.footer': 'Вы получили это письмо, потому что вы администратор {brand}.',
  'emailPrefs.title': 'Настройки писем',
  'emailPrefs.group.triggers': 'Отчёты триггеров',
  'emailPrefs.groupHint.triggers':
    'Что триггеры сообщают по почте, остановленные триггеры и ключи ИИ, которые отклонил провайдер. Если подключён Telegram, они приходят туда.',
  'emailPrefs.group.plan': 'Новости тарифа',
  'emailPrefs.groupHint.plan': 'Напоминание перед концом пробного периода и бонусы за приглашения.',
  'emailPrefs.ask': 'Больше не присылать письма «{group}»?',
  'emailPrefs.off': 'Готово: письма «{group}» отключены.',
  'emailPrefs.on': 'Письма «{group}» снова включены.',
  'emailPrefs.always':
    'Письма о входах, безопасности, аккаунтах, которые нужно подключить заново, и оплате приходят всё равно: без них аккаунтом не пользоваться.',
  'emailPrefs.turnOff': 'Отключить',
  'emailPrefs.turnOn': 'Включить снова',
  'emailPrefs.settings': 'Открыть настройки',
  'emailPrefs.invalid': 'Ссылка не работает. Выбрать, какие письма приходят, можно в настройках.',
};
