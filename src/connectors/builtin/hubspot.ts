import { defineManifestConnector } from '../manifest/compile.js';
import type { CapabilityBinding, CapabilityOutput } from '../sdk.js';
import { type ConnectorUi, withUi } from '../sdk.js';

/**
 * HubSpot CRM API v3 with an access token: a service key (HubSpot → Development → Keys), or an
 * older private app token. Both are `pat-…` bearer tokens. HubSpot stopped creating legacy private
 * apps on 26 Oct 2026; v1–v3 endpoints and legacy private apps become unsupported in Sep 2027, when
 * the paths move to date-based versions (`/crm/objects/2026-03/…`).
 */

const CONTACT_PROPS = ['email', 'firstname', 'lastname', 'phone', 'company', 'jobtitle', 'lifecyclestage'];
const COMPANY_PROPS = ['name', 'domain', 'industry', 'city', 'country', 'numberofemployees'];
const DEAL_PROPS = ['dealname', 'amount', 'dealstage', 'pipeline', 'closedate', 'hubspot_owner_id'];

const props = (names: string[]) => names.map((n) => `properties.${n}`);
const searchInput = (what: string) => ({
  type: 'object' as const,
  properties: {
    query: { type: 'string', minLength: 1, description: `Words to find ${what} by` },
    limit: { type: 'integer', minimum: 1, maximum: 100, default: 20 },
  },
  required: ['query'],
});
const searchBody = (properties: string[]) => ({
  query: '{{input.query}}',
  limit: '{{input.limit}}',
  properties,
});
const contactFields = {
  email: { type: 'string', format: 'email' },
  firstname: { type: 'string' },
  lastname: { type: 'string' },
  phone: { type: 'string' },
  company: { type: 'string', description: 'Company name' },
  jobtitle: { type: 'string' },
};
const dealFields = {
  dealname: { type: 'string', minLength: 1 },
  amount: { type: 'number' },
  dealstage: { type: 'string', description: 'Stage id from hubspot_list_pipelines' },
  pipeline: { type: 'string', description: 'Pipeline id; "default" is the main pipeline' },
  closedate: { type: 'string', description: 'ISO 8601 date' },
};
const fieldTemplates = (keys: string[]) => Object.fromEntries(keys.map((k) => [k, `{{input.${k}}}`]));

interface Contact {
  id: string;
  properties?: Record<string, string | null | undefined>;
}

const searchContacts: CapabilityBinding = {
  id: 'contacts.search',
  mapInput: ({ query, limit }) => ({ query, limit }),
  mapOutput: (result) => {
    const { items } = result as { items: Contact[] };
    return items.map((c): CapabilityOutput<'contacts.search'> => {
      const p = c.properties ?? {};
      const name = [p.firstname, p.lastname].filter(Boolean).join(' ') || p.email || c.id;
      return {
        id: c.id,
        name,
        ...(p.email ? { emails: [p.email] } : {}),
        ...(p.phone ? { phones: [p.phone] } : {}),
        ...(p.company ? { company: p.company } : {}),
      };
    });
  },
};

const manifest = defineManifestConnector(
  {
    id: 'hubspot',
    name: 'HubSpot',
    description: 'HubSpot CRM: find, create and update contacts, companies and deals.',
    version: '1.0.0',
    homepage: 'https://developers.hubspot.com/docs/api/crm/understanding-the-crm',
    instructions:
      'Searches match words in the main properties (name, email, phone, domain). Deal stages are ids: get them from hubspot_list_pipelines.',
    baseUrl: 'https://api.hubapi.com',
    credentials: {
      type: 'object',
      properties: {
        token: {
          type: 'string',
          pattern: '^pat-',
          description:
            'Service key or private app access token (pat-…): HubSpot → Development → Keys → Service keys',
        },
      },
      required: ['token'],
    },
    auth: { type: 'bearer', token: '{{credentials.token}}' },
    rateLimit: { requests: 100, perSeconds: 10 },
    errorMessagePaths: ['message'],
    pagination: { type: 'cursor', param: 'after', in: 'body', nextPath: 'paging.next.after' },
    test: {
      request: { method: 'GET', path: '/account-info/v3/details' },
      identity: 'HubSpot {{response.portalId}}',
    },
    actions: [
      {
        name: 'search_contacts',
        title: 'Search contacts',
        description: 'Finds contacts by name, email, phone or company.',
        input: searchInput('contacts'),
        hints: { readOnly: true, idempotent: true },
        request: { method: 'POST', path: '/crm/v3/objects/contacts/search', body: searchBody(CONTACT_PROPS) },
        response: { root: 'results', fields: ['id', ...props(CONTACT_PROPS)] },
        pagination: true,
      },
      {
        name: 'search_companies',
        title: 'Search companies',
        description: 'Finds companies by name or domain.',
        input: searchInput('companies'),
        hints: { readOnly: true, idempotent: true },
        request: {
          method: 'POST',
          path: '/crm/v3/objects/companies/search',
          body: searchBody(COMPANY_PROPS),
        },
        response: { root: 'results', fields: ['id', ...props(COMPANY_PROPS)] },
        pagination: true,
      },
      {
        name: 'search_deals',
        title: 'Search deals',
        description: 'Finds deals by name.',
        input: searchInput('deals'),
        hints: { readOnly: true, idempotent: true },
        request: { method: 'POST', path: '/crm/v3/objects/deals/search', body: searchBody(DEAL_PROPS) },
        response: { root: 'results', fields: ['id', ...props(DEAL_PROPS)] },
        pagination: true,
      },
      {
        name: 'list_pipelines',
        title: 'List deal pipelines',
        description: 'Deal pipelines with their stage ids.',
        hints: { readOnly: true, idempotent: true },
        request: { method: 'GET', path: '/crm/v3/pipelines/deals' },
        response: { root: 'results', fields: ['id', 'label', 'stages'] },
      },
      {
        name: 'create_contact',
        title: 'Create contact',
        description: 'Creates a contact.',
        input: { type: 'object', properties: contactFields },
        hints: { readOnly: false, destructive: false },
        risk: 'write',
        request: {
          method: 'POST',
          path: '/crm/v3/objects/contacts',
          body: { properties: fieldTemplates(Object.keys(contactFields)) },
        },
        response: { fields: ['id', ...props(CONTACT_PROPS)] },
      },
      {
        name: 'update_contact',
        title: 'Update contact',
        description: 'Changes the given properties of a contact.',
        input: {
          type: 'object',
          properties: { contact_id: { type: 'string', minLength: 1 }, ...contactFields },
          required: ['contact_id'],
        },
        hints: { readOnly: false, destructive: false, idempotent: true },
        risk: 'write',
        request: {
          method: 'PATCH',
          path: '/crm/v3/objects/contacts/{contact_id}',
          body: { properties: fieldTemplates(Object.keys(contactFields)) },
        },
        response: { fields: ['id', ...props(CONTACT_PROPS)] },
      },
      {
        name: 'create_deal',
        title: 'Create deal',
        description: 'Creates a deal.',
        input: { type: 'object', properties: dealFields, required: ['dealname', 'dealstage'] },
        hints: { readOnly: false, destructive: false },
        risk: 'write',
        request: {
          method: 'POST',
          path: '/crm/v3/objects/deals',
          body: { properties: fieldTemplates(Object.keys(dealFields)) },
        },
        response: { fields: ['id', ...props(DEAL_PROPS)] },
      },
      {
        name: 'update_deal',
        title: 'Update deal',
        description: 'Changes the given properties of a deal, e.g. moves it to another stage.',
        input: {
          type: 'object',
          properties: { deal_id: { type: 'string', minLength: 1 }, ...dealFields },
          required: ['deal_id'],
        },
        hints: { readOnly: false, destructive: false, idempotent: true },
        risk: 'write',
        request: {
          method: 'PATCH',
          path: '/crm/v3/objects/deals/{deal_id}',
          body: { properties: fieldTemplates(Object.keys(dealFields)) },
        },
        response: { fields: ['id', ...props(DEAL_PROPS)] },
      },
    ],
  },
  { actions: { search_contacts: { capability: searchContacts } } },
);

const ui: ConnectorUi = {
  locales: {
    ru: {
      description: 'CRM HubSpot: поиск, создание и изменение контактов, компаний и сделок.',
      setup: {
        form: {
          summary: 'Вы создаёте в HubSpot сервисный ключ с доступом к CRM и вставляете его сюда.',
          minutes: 4,
          needs: [
            'Аккаунт HubSpot, где вы супер-администратор или у вас есть доступ к инструментам разработчика',
          ],
          steps: [
            {
              text: 'В HubSpot откройте **Development** (Разработка), в меню слева выберите **Keys → Service keys** и нажмите **Create service key**.',
              link: { label: 'Открыть HubSpot', url: 'https://app.hubspot.com/' },
            },
            { text: 'В поле **Name** введите Manyplug.' },
            {
              text: 'Нажмите **Add new scope** и отметьте crm.objects.contacts.read, crm.objects.contacts.write, crm.objects.companies.read, crm.objects.companies.write, crm.objects.deals.read и crm.objects.deals.write. Затем нажмите **Update**.',
            },
            { text: 'Нажмите **Create** вверху справа и подтвердите создание в окне.' },
            {
              text: 'Откройте ключ Manyplug в списке **Service keys**, нажмите **Show**, затем **Copy**. Вставьте ключ (начинается с pat-) в форму.',
              fills: ['token'],
            },
          ],
          tips: [
            'Чтобы ИИ только читал, отметьте одни области с окончанием **.read**.',
            'Подключение с токеном старого частного приложения (private app) продолжит работать: HubSpot поддерживает такие токены до сентября 2027 года.',
            'HubSpot советует менять ключ раз в полгода: нажмите **Rotate** на странице ключа и вставьте новый через **Переподключить**.',
          ],
          problems: [
            {
              problem: 'В HubSpot нет раздела **Development** или пункта **Service keys**',
              fix: 'Их видят только супер-администраторы и пользователи с правом **Developer tools access**. Попросите супер-администратора создать ключ или выдать вам это право.',
            },
            {
              problem: 'HubSpot не даёт создать ещё один ключ',
              fix: 'В одном аккаунте может быть не больше 100 приложений, сервисных ключей и MCP-коннекторов вместе. Удалите ненужный ключ кнопкой **Delete** внизу его страницы.',
            },
            {
              problem: 'ИИ пишет об ошибке 403 или «MISSING_SCOPES»',
              fix: 'У ключа нет нужной области. Откройте ключ, нажмите **Edit**, добавьте область и сохраните. Ключ остаётся прежним, переподключать не нужно.',
            },
          ],
        },
      },
      prompts: [
        'Найди в HubSpot всё про компанию ACME: контакты и сделки.',
        'Добавь контакт: Анна Смит, anna@acme.com, ACME, директор по закупкам.',
        'Переведи сделку «ACME — годовой контракт» на этап «Договор отправлен».',
        'Какие сделки должны закрыться в этом месяце?',
      ],
      fields: {
        token: {
          label: 'Сервисный ключ',
          hint: 'Development → Keys → Service keys → Show. Подойдёт и токен частного приложения.',
        },
      },
      actions: {
        search_contacts: {
          title: 'Поиск контактов',
          description: 'Находит контакты по имени, почте, телефону или компании.',
        },
        search_companies: {
          title: 'Поиск компаний',
          description: 'Находит компании по названию или домену.',
        },
        search_deals: { title: 'Поиск сделок', description: 'Находит сделки по названию.' },
        list_pipelines: { title: 'Воронки сделок', description: 'Воронки с этапами и их идентификаторами.' },
        create_contact: { title: 'Новый контакт', description: 'Создаёт контакт.' },
        update_contact: { title: 'Изменение контакта', description: 'Меняет указанные свойства контакта.' },
        create_deal: { title: 'Новая сделка', description: 'Создаёт сделку.' },
        update_deal: {
          title: 'Изменение сделки',
          description: 'Меняет указанные свойства сделки, например переводит на другой этап.',
        },
      },
    },
    en: {
      setup: {
        form: {
          summary: 'You create a service key with CRM access in HubSpot and paste it here.',
          minutes: 4,
          needs: ['A HubSpot account where you are a super admin or have developer tools access'],
          steps: [
            {
              text: 'In HubSpot, open **Development**, choose **Keys → Service keys** in the left sidebar and click **Create service key**.',
              link: { label: 'Open HubSpot', url: 'https://app.hubspot.com/' },
            },
            { text: 'In the **Name** field, type Manyplug.' },
            {
              text: 'Click **Add new scope** and tick crm.objects.contacts.read, crm.objects.contacts.write, crm.objects.companies.read, crm.objects.companies.write, crm.objects.deals.read and crm.objects.deals.write. Then click **Update**.',
            },
            { text: 'Click **Create** at the top right and confirm in the dialog.' },
            {
              text: 'Open the Manyplug key in the **Service keys** list, click **Show**, then **Copy**. Paste the key (it starts with pat-) into the form.',
              fills: ['token'],
            },
          ],
          tips: [
            'For read-only access, tick only the scopes that end in **.read**.',
            'A connection made with an older private app token keeps working: HubSpot supports those tokens until September 2027.',
            'HubSpot suggests rotating the key every six months: click **Rotate** on the key’s page and paste the new one with **Reconnect**.',
          ],
          problems: [
            {
              problem: 'There is no **Development** section or **Service keys** item',
              fix: 'Only super admins and users with **Developer tools access** see them. Ask a super admin to create the key, or to give you that permission.',
            },
            {
              problem: 'HubSpot will not create another key',
              fix: 'An account holds at most 100 apps, service keys and MCP connectors in total. Remove a key you no longer need with **Delete** at the bottom of its page.',
            },
            {
              problem: 'The AI reports error 403 or “MISSING_SCOPES”',
              fix: 'The key lacks a scope. Open the key, click **Edit**, add the scope and save. The key stays the same, so there is nothing to reconnect.',
            },
          ],
        },
      },
      prompts: [
        'Find everything on ACME in HubSpot: contacts and deals.',
        'Add a contact: Anna Smith, anna@acme.com, ACME, Head of Procurement.',
        'Move the deal “ACME annual contract” to Contract sent.',
        'Which deals are due to close this month?',
      ],
      fields: {
        token: {
          label: 'Service key',
          hint: 'Development → Keys → Service keys → Show. A private app token works too.',
        },
      },
      actions: {
        search_contacts: {
          title: 'Search contacts',
          description: 'Finds contacts by name, email, phone or company.',
        },
        search_companies: { title: 'Search companies', description: 'Finds companies by name or domain.' },
        search_deals: { title: 'Search deals', description: 'Finds deals by name.' },
        list_pipelines: { title: 'Deal pipelines', description: 'Pipelines with their stages and ids.' },
        create_contact: { title: 'Create a contact', description: 'Creates a contact.' },
        update_contact: {
          title: 'Update a contact',
          description: 'Changes the given properties of a contact.',
        },
        create_deal: { title: 'Create a deal', description: 'Creates a deal.' },
        update_deal: {
          title: 'Update a deal',
          description: 'Changes the given properties of a deal, e.g. moves it to another stage.',
        },
      },
    },
  },
};

export default withUi(manifest, ui);
