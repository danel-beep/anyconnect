import { randomBytes } from 'node:crypto';
import { Hono } from 'hono';
import { defineManifestConnector } from '../../../src/connectors/manifest/compile.js';
import type { ConnectorDefinition } from '../../../src/connectors/sdk.js';
import type { FakeInternet } from '../fake-internet.js';

/**
 * A fake OAuth service with *strictly rotating* refresh tokens ("Taskboard", auth.taskboard.example
 * + api.taskboard.example), the strictest kind there is: every refresh hands out a new refresh token
 * and the old one stops working at once, as at Atlassian, Xero, Zoho or Microsoft's single-page
 * apps. A hub that refreshes twice with the same token, or loses the new one, loses the account.
 *
 * Its API answers 401 to anything but a live access token; tests make it slow, failing or
 * rate-limited with `FakeInternet.intercept`.
 */
export class FakeTaskboard {
  readonly authHost = 'auth.taskboard.example';
  readonly apiHost = 'api.taskboard.example';
  readonly clientId = 'taskboard-hub';
  readonly clientSecret = 'taskboard-secret';
  /** Lifetime of new access tokens, in seconds. */
  accessTokenTtl = 3600;
  /** Refresh grants received, valid or not. */
  refreshCalls = 0;
  /** Refresh grants refused because the refresh token was already used or revoked. */
  refused = 0;

  private readonly codes = new Map<string, { redirectUri: string; user: string }>();
  private readonly access = new Map<string, { user: string; expiresAt: number }>();
  private readonly refresh = new Map<string, { user: string }>();

  /** Env for the hub: the hub's own OAuth app for this provider. */
  get env(): Record<string, string> {
    return {
      OAUTH_APP_TASKBOARD_CLIENT_ID: this.clientId,
      OAUTH_APP_TASKBOARD_CLIENT_SECRET: this.clientSecret,
    };
  }

  /** The service as a connector (an HTTP manifest, as a user would add it). */
  connector(): ConnectorDefinition {
    return defineManifestConnector({
      id: 'taskboard',
      name: 'Taskboard',
      description: 'Task boards',
      baseUrl: `https://${this.apiHost}/v1`,
      auth: {
        type: 'oauth2',
        provider: {
          id: 'taskboard',
          name: 'Taskboard',
          authorizationUrl: `https://${this.authHost}/authorize`,
          tokenUrl: `https://${this.authHost}/token`,
          baseScopes: ['profile'],
        },
        scopes: ['boards'],
        token: '{{credentials.token}}',
      },
      test: { request: { method: 'GET', path: '/me' }, identity: '{{response.email}}' },
      actions: [
        {
          name: 'me',
          description: 'Who am I',
          hints: { readOnly: true },
          request: { method: 'GET', path: '/me' },
        },
      ],
    });
  }

  /** What the provider does when `user` presses "Allow": the redirect back with a code. */
  approve(authorizationUrl: string, user = 'kim@taskboard.example'): { code: string; state: string } {
    const url = new URL(authorizationUrl);
    const code = `code-${randomBytes(8).toString('hex')}`;
    this.codes.set(code, { redirectUri: url.searchParams.get('redirect_uri')!, user });
    return { code, state: url.searchParams.get('state')! };
  }

  /** Every access token issued so far stops working (the next API call gets a 401). */
  expireAccessTokens(): void {
    for (const token of this.access.values()) token.expiresAt = 0;
  }

  install(internet: FakeInternet): this {
    const auth = new Hono();
    auth.post('/token', async (c) => {
      const form = new URLSearchParams(await c.req.text());
      if (form.get('client_id') !== this.clientId || form.get('client_secret') !== this.clientSecret)
        return c.json({ error: 'invalid_client' }, 401);
      if (form.get('grant_type') === 'authorization_code') {
        const code = this.codes.get(form.get('code') ?? '');
        this.codes.delete(form.get('code') ?? '');
        if (!code || code.redirectUri !== form.get('redirect_uri'))
          return c.json({ error: 'invalid_grant', error_description: 'Unknown code' }, 400);
        return c.json(this.issue(code.user));
      }
      if (form.get('grant_type') === 'refresh_token') {
        this.refreshCalls += 1;
        const token = form.get('refresh_token') ?? '';
        const grant = this.refresh.get(token);
        if (!grant) {
          this.refused += 1;
          return c.json({ error: 'invalid_grant', error_description: 'Refresh token is invalid' }, 400);
        }
        this.refresh.delete(token); // rotation: a refresh token works once
        return c.json(this.issue(grant.user));
      }
      return c.json({ error: 'unsupported_grant_type' }, 400);
    });
    internet.serve(this.authHost, auth.fetch);

    const api = new Hono().basePath('/v1');
    api.get('/me', (c) => {
      const token = c.req.header('authorization')?.replace(/^Bearer /, '') ?? '';
      const issued = this.access.get(token);
      if (!issued || issued.expiresAt <= Date.now())
        return c.json({ message: 'The access token expired' }, 401);
      return c.json({ email: issued.user });
    });
    internet.serve(this.apiHost, api.fetch);
    return this;
  }

  private issue(user: string) {
    const access = `tb_at_${randomBytes(8).toString('hex')}`;
    const refresh = `tb_rt_${randomBytes(8).toString('hex')}`;
    this.access.set(access, { user, expiresAt: Date.now() + this.accessTokenTtl * 1000 });
    this.refresh.set(refresh, { user });
    return {
      access_token: access,
      token_type: 'bearer',
      expires_in: this.accessTokenTtl,
      refresh_token: refresh,
      scope: 'profile boards',
    };
  }
}
