import { createHash } from 'node:crypto';
import { UnauthorizedError } from '@modelcontextprotocol/client';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ADMIN, resetDatabase, startTestHub, TestBrowser, type TestHub } from '../helpers.js';
import { AI_CLIENTS, type AiClientProfile, SimulatedAiClient, serveClientDocuments } from './ai-clients.js';
import { FakeInternet } from './fake-internet.js';
import { allow } from './journey.js';

/**
 * The hub's OAuth server against OAuth 2.1 and the MCP authorization spec, for every AI client in
 * `AI_CLIENTS`, each with its own identity (metadata document or registration, public or
 * confidential) and redirect URI: discovery from the 401 (RFC 9728 → RFC 8414), PKCE S256 only,
 * exact redirect URIs (any port for loopback, RFC 8252), errors back at the app's redirect with
 * `state` and `iss` (RFC 9207), tokens bound to the MCP URL (RFC 8707), and refresh token rotation
 * that tolerates a lost answer but kills the whole grant when an old token comes back.
 */

const VERIFIER = 'v'.repeat(64);
const CHALLENGE = createHash('sha256').update(VERIFIER).digest('base64url');

describe('OAuth server against the RFCs, for every AI client', () => {
  let hub: TestHub;
  let internet: FakeInternet;

  beforeAll(async () => {
    await resetDatabase();
    internet = new FakeInternet();
    serveClientDocuments(internet);
    hub = await startTestHub({ internet });
  });

  afterAll(async () => {
    await hub?.close();
  });

  const signInWindow = (profile: AiClientProfile) => async (authorizationUrl: URL) => {
    const browser = new TestBrowser(hub.baseUrl, internet.fetch);
    const { response: login, url } = await browser.walk(authorizationUrl);
    await login.body?.cancel();
    const signedIn = await browser.login(ADMIN.email, ADMIN.password, url.searchParams.get('next')!);
    expect(signedIn.status).toBe(303);
    const { response: consent } = await browser.walk(signedIn.headers.get('location')!);
    expect(consent.status).toBe(200);
    return allow(browser, consent, profile);
  };

  describe.each(AI_CLIENTS.map((profile) => [profile.id, profile] as const))('%s', (_id, profile) => {
    let client: SimulatedAiClient;
    const isLoopback = new URL(profile.redirectUrl).protocol === 'http:';
    const confidential =
      profile.identity.kind === 'registration' && profile.identity.body.token_endpoint_auth_method !== 'none';

    beforeAll(async () => {
      client = new SimulatedAiClient(profile, hub.mcpUrl);
      await client.connect(signInWindow(profile));
    });

    afterAll(async () => {
      await client?.close();
    });

    const clientId = () => client.provider.client!.client_id;

    /** A token request the way this client authenticates (public: client_id; confidential: Basic). */
    const tokenRequest = async (params: Record<string, string>) => {
      const headers: Record<string, string> = { 'content-type': 'application/x-www-form-urlencoded' };
      const body = new URLSearchParams(params);
      if (confidential) {
        const { client_id, client_secret } = client.provider.client!;
        headers.authorization = `Basic ${Buffer.from(`${client_id}:${client_secret}`).toString('base64')}`;
      } else {
        body.set('client_id', clientId());
      }
      const response = await fetch(`${hub.baseUrl}/oauth/token`, { method: 'POST', headers, body });
      return {
        status: response.status,
        cache: response.headers.get('cache-control'),
        body: (await response.json()) as Record<string, string>,
      };
    };
    const refresh = (token: string, extra: Record<string, string> = {}) =>
      tokenRequest({ grant_type: 'refresh_token', refresh_token: token, ...extra });

    const mcpStatus = async (accessToken: string, url = hub.mcpUrl) => {
      const response = await fetch(url, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${accessToken}`,
          'content-type': 'application/json',
          accept: 'application/json, text/event-stream',
          'mcp-protocol-version': '2025-06-18',
        },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
      });
      await response.body?.cancel();
      return response.status;
    };

    /** GET /oauth/authorize without following redirects: where would the browser go? */
    const authorize = async (params: Record<string, string>) => {
      const url = new URL('/oauth/authorize', hub.baseUrl);
      const query = {
        response_type: 'code',
        client_id: clientId(),
        redirect_uri: profile.redirectUrl,
        state: 'st-123',
        code_challenge: CHALLENGE,
        code_challenge_method: 'S256',
        resource: hub.mcpUrl,
        ...params,
      };
      for (const [key, value] of Object.entries(query)) if (value !== '') url.searchParams.set(key, value);
      const response = await fetch(url, { redirect: 'manual' });
      await response.body?.cancel();
      return { status: response.status, location: response.headers.get('location') };
    };

    it('finds the hub from the 401 alone: protected resource, then authorization server metadata', async () => {
      const unauthorized = await fetch(hub.mcpUrl, { method: 'POST' });
      await unauthorized.body?.cancel();
      expect(unauthorized.status).toBe(401);
      const challenge = unauthorized.headers.get('www-authenticate') ?? '';
      expect(challenge).toMatch(/^Bearer /);
      expect(challenge).toContain('scope="mcp"');
      const metadataUrl = /resource_metadata="([^"]+)"/.exec(challenge)?.[1];
      expect(metadataUrl).toBe(`${hub.baseUrl}/.well-known/oauth-protected-resource/mcp`);

      const resource = (await (await fetch(metadataUrl!)).json()) as Record<string, unknown>;
      expect(resource.resource).toBe(hub.mcpUrl);
      const [issuer] = resource.authorization_servers as string[];
      expect(issuer).toBe(hub.baseUrl);

      const server = (await (
        await fetch(`${issuer}/.well-known/oauth-authorization-server`)
      ).json()) as Record<string, unknown>;
      expect(server.issuer).toBe(issuer);
      expect(server.code_challenge_methods_supported).toEqual(['S256']);
      expect(server.response_types_supported).toEqual(['code']);
      expect(server.grant_types_supported).toEqual(['authorization_code', 'refresh_token']);
      expect(server.authorization_response_iss_parameter_supported).toBe(true);
      // The way this client identifies itself is advertised.
      if (profile.identity.kind === 'metadata_document') {
        expect(server.client_id_metadata_document_supported).toBe(true);
      } else {
        expect(server.registration_endpoint).toBe(`${issuer}/oauth/register`);
      }
      const method =
        profile.identity.kind === 'registration' ? profile.identity.body.token_endpoint_auth_method : 'none';
      expect(server.token_endpoint_auth_methods_supported).toContain(method);
    });

    it('sends the app back with an error, its state and the issuer when PKCE is not S256', async () => {
      for (const params of <Record<string, string>[]>[
        { code_challenge: '', code_challenge_method: '' },
        { code_challenge_method: 'plain' },
        { code_challenge_method: '' },
      ]) {
        const { status, location } = await authorize(params);
        expect(status).toBe(302);
        const back = new URL(location!);
        expect(`${back.origin}${back.pathname}`).toBe(
          `${new URL(profile.redirectUrl).origin}${new URL(profile.redirectUrl).pathname}`,
        );
        expect(back.searchParams.get('error')).toBe('invalid_request');
        expect(back.searchParams.get('state')).toBe('st-123');
        expect(back.searchParams.get('iss')).toBe(hub.baseUrl);
      }
      const wrongResponse = await authorize({ response_type: 'token' });
      expect(new URL(wrongResponse.location!).searchParams.get('error')).toBe('unsupported_response_type');
    });

    it('never redirects to a URI the app did not register; a loopback app may pick any port', async () => {
      const registered = new URL(profile.redirectUrl);
      const otherPath = new URL(registered);
      otherPath.pathname = '/elsewhere';
      const foreign = await authorize({ redirect_uri: otherPath.href });
      expect([foreign.status, foreign.location]).toEqual([400, null]);
      const stranger = await authorize({ redirect_uri: 'https://attacker.example/cb' });
      expect([stranger.status, stranger.location]).toEqual([400, null]);

      const otherPort = new URL(registered);
      otherPort.port = '61234';
      const moved = await authorize({ redirect_uri: otherPort.href, code_challenge_method: 'plain' });
      if (isLoopback) {
        // RFC 8252 §7.3: the port of a loopback redirect is the app's to choose on every run.
        expect(moved.status).toBe(302);
        expect(new URL(moved.location!).port).toBe('61234');
      } else {
        expect([moved.status, moved.location]).toEqual([400, null]);
      }
    });

    it('binds tokens to the MCP URL it asked for (RFC 8707)', async () => {
      const foreign = await authorize({ resource: 'https://other.example/mcp' });
      expect(new URL(foreign.location!).searchParams.get('error')).toBe('invalid_target');

      const tokens = client.provider.savedTokens!;
      expect(await mcpStatus(tokens.access_token)).toBe(200);
      // Another protected resource of the hub (a team URL) does not take this token.
      expect(await mcpStatus(tokens.access_token, `${hub.mcpUrl}/team/someone-else`)).toBe(401);
      // Refreshing for another resource is refused, and does not spend the token.
      const other = await refresh(tokens.refresh_token!, { resource: 'https://other.example/mcp' });
      expect([other.status, other.body.error]).toEqual([400, 'invalid_target']);
      const same = await refresh(tokens.refresh_token!, { resource: hub.mcpUrl });
      expect(same.status).toBe(200);
      expect(same.cache).toBe('no-store');
      client.provider.saveTokens(same.body as never);
    });

    it('rotates refresh tokens, survives a lost answer, and kills the whole grant on reuse', async () => {
      const start = client.provider.savedTokens!.refresh_token!;
      // The answer to the first refresh got lost: the app retries with the same token and is still in.
      const lost = await refresh(start);
      const retried = await refresh(start);
      expect([lost.status, retried.status]).toEqual([200, 200]);
      expect(retried.body.refresh_token).not.toBe(start);

      // The app moves on: the next refresh uses the token it got.
      const next = await refresh(retried.body.refresh_token!);
      expect(next.status).toBe(200);
      client.provider.saveTokens(next.body as never);
      await client.open();
      expect(await mcpStatus(next.body.access_token!)).toBe(200);

      // Someone presents the old token again, even within the grace minute: two parties hold the
      // chain, so every token of the grant stops working and the app signs in again.
      const reused = await refresh(start);
      expect([reused.status, reused.body.error]).toEqual([400, 'invalid_grant']);
      expect(await mcpStatus(next.body.access_token!)).toBe(401);
      expect((await refresh(next.body.refresh_token!)).body.error).toBe('invalid_grant');
      await expect(client.open()).rejects.toBeInstanceOf(UnauthorizedError);
    });
  });
});
