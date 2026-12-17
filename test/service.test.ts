import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { connect, type AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { BlobStore } from '../src/blobs/store.js';
import { loadConfig } from '../src/config.js';
import { systemClock } from '../src/db/json.js';
import { silentLogger } from '../src/logger.js';
import { createService, listen, shutdown, type Service } from '../src/service.js';
import { ALL, waitFor } from './helpers.js';

let dir: string;
let service: Service | undefined;
afterEach(async () => { await service?.stop(); service = undefined; rmSync(dir, { recursive: true, force: true }); });

function baseEnv(): Record<string, string> {
  return {
    ARDENT_STUDIO_DATA: dir,
    OATHWEAVE_ISSUER: 'https://identity.example.com',
    OATHWEAVE_JWKS_URL: 'https://identity.example.com/jwks',
    OATHWEAVE_USERINFO_URL: 'https://identity.example.com/userinfo',
    ARDENT_STUDIO_OATHWEAVE_IDENTITIES_JSON: '[]',
    ARDENT_STUDIO_OATHWEAVE_TOKEN_URL: 'https://identity.example.com/api/v1/oauth/token',
    ARDENT_STUDIO_MAGNUS_URL: 'https://magnus.example.com',
    ARDENT_STUDIO_MAGNUS_CLIENT_ID: 'ardentstudio-magnus',
    ARDENT_STUDIO_MAGNUS_CLIENT_SECRET: 'fixture-magnus-secret',
    ARDENT_STUDIO_HIVEMEM_URL: 'https://hivemem.example.com',
    ARDENT_STUDIO_HIVEMEM_CLIENT_ID: 'ardentstudio-hivemem',
    ARDENT_STUDIO_HIVEMEM_CLIENT_SECRET: 'fixture-hivemem-secret',
  };
}

function config() {
  return loadConfig(baseEnv());
}

describe('service wiring', () => {
  it('opens the data directory, recovers partial writes, seeds templates and serves the API', async () => {
    dir = mkdtempSync(join(tmpdir(), 'ardent-studio-service-'));
    mkdirSync(join(dir, 'blobs', 'tmp'), { recursive: true });
    writeFileSync(join(dir, 'blobs', 'tmp', 'crashed.part'), 'partial');
    const requests: string[] = [];
    const fetcher = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      requests.push(`${init?.method ?? 'GET'} ${url}`);
      if (url.endsWith('/oauth/token')) return Response.json({ access_token: 'fixture-service-token', expires_in: 300 });
      if (url.endsWith('/api/v1/ardent/profiles')) return Response.json({ success: true, data: [] });
      if (url.endsWith('/v1/health')) return Response.json({ status: 'ok' });
      return new Response('', { status: 404 });
    }) as typeof fetch;
    service = createService(config(), {
      logger: silentLogger, fetch: fetcher,
      authenticate: async () => ({ userId: 'operator', subject: 'subject-operator', issuer: 'https://identity.example.com', displayName: 'Operator', permissions: [...ALL], expiresAt: Math.floor(Date.now() / 1000) + 600 }),
    });
    expect(readdirSync(join(dir, 'blobs', 'tmp'))).toEqual([]);
    const server = listen(service, { ...config(), port: 0 }, silentLogger);
    try {
      await new Promise(resolve => server.once('listening', resolve));
      const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/ardentstudio/v1`;
      expect(await (await fetch(`${base}/health/live`)).json()).toEqual({ status: 'ok' });
      const ready = await fetch(`${base}/health/ready`);
      expect(ready.status).toBe(503);
      expect(await ready.json()).toMatchObject({ status: 'not_ready', checks: { magnus: { status: 'ok' }, hivemem: { status: 'ok' }, agents: { available: 0 } } });
      expect(requests).toContain('POST https://identity.example.com/api/v1/oauth/token');
      const templates = await (await fetch(`${base}/templates?kind=team`, { headers: { authorization: 'Bearer fixture' } })).json() as { templates: unknown[] };
      expect(templates.templates).toHaveLength(5);
    } finally {
      server.close();
    }
  });

  it('shuts down in order: event streams end, requests in flight get a grace period, then the database closes', async () => {
    dir = mkdtempSync(join(tmpdir(), 'ardent-studio-service-'));
    const fetcher = (async (input: string | URL | Request) => {
      const url = String(input);
      if (url.endsWith('/oauth/token')) return Response.json({ access_token: 'fixture-service-token', expires_in: 300 });
      if (url.endsWith('/v1/health')) return Response.json({ status: 'ok' });
      return Response.json({ success: true, data: [] });
    }) as typeof fetch;
    const running = createService(config(), {
      logger: silentLogger, fetch: fetcher,
      authenticate: async () => ({ userId: 'operator', subject: 'subject-operator', issuer: 'https://identity.example.com', displayName: 'Operator', permissions: [...ALL], expiresAt: Math.floor(Date.now() / 1000) + 600 }),
    });
    service = running;
    const server = listen(running, { ...config(), port: 0 }, silentLogger);
    await new Promise(resolve => server.once('listening', resolve));
    const port = (server.address() as AddressInfo).port;
    const project = running.store.tx(() => running.store.projects.create({ name: 'Shutdown', brief_md: '', audience: null, constraints: [], tags: [], deliverables: [], createdBy: 'operator' }));
    const stream = await fetch(`http://127.0.0.1:${port}/api/ardentstudio/v1/projects/${project.id}/stream`, { headers: { authorization: 'Bearer fixture' } });
    expect(stream.status).toBe(200);
    const drained = new Response(stream.body).text();

    // An open stream alone does not hold shutdown up.
    const started = Date.now();
    service = undefined;
    await shutdown(running, server, silentLogger, 5_000);
    expect(Date.now() - started).toBeLessThan(2_000);
    await drained;
    expect(() => running.store.db.prepare('SELECT 1').get()).toThrow();
  });

  describe('ChatterMost announcements', () => {
    const WEBHOOK = 'https://chat.example.com/api/v4/webhooks/incoming/fixture-hook/fixture-webhook-secret';
    const people = JSON.stringify([{ issuer: 'https://identity.example.com', subject: 'subject-operator', localUserId: 'operator', displayName: 'Ops Person' }]);

    /** A running service whose outbound requests land in `requests`; the webhook answers with `webhook`. */
    function announcing(env: Record<string, string>, webhook: (init: RequestInit) => Promise<Response> = async () => new Response('ok')) {
      dir = mkdtempSync(join(tmpdir(), 'ardent-studio-service-'));
      const requests: Array<{ url: string; body: string }> = [];
      const fetcher = (async (input: string | URL | Request, init: RequestInit = {}) => {
        const url = String(input);
        if (url.endsWith('/oauth/token')) return Response.json({ access_token: 'fixture-service-token', expires_in: 300 });
        requests.push({ url, body: String(init.body ?? '') });
        if (url === WEBHOOK) return webhook(init);
        return Response.json({ success: true, data: [] });
      }) as typeof fetch;
      const running = createService(loadConfig({ ...baseEnv(), ...env }), {
        logger: silentLogger, fetch: fetcher,
        authenticate: async () => ({ userId: 'operator', subject: 'subject-operator', issuer: 'https://identity.example.com', displayName: 'Ops Person', permissions: [...ALL], expiresAt: Math.floor(Date.now() / 1000) + 600 }),
      });
      service = running;
      return { running, requests };
    }

    /** A project with one stored revision, decided through the HTTP API. */
    async function decide(running: Service) {
      const blobs = new BlobStore(running.store.db, dir, 1024 * 1024, systemClock);
      const blob = await blobs.putBytes(new TextEncoder().encode('# Field notes'), 'text/markdown');
      const { project, revision } = running.store.tx(() => {
        const project = running.store.projects.create({ name: 'Harbor Survey', brief_md: '', audience: null, constraints: [], tags: [], deliverables: [], createdBy: 'operator' });
        const deliverable = running.store.review.createDeliverable({ projectId: project.id, name: 'Field Notes', kind: 'document' });
        return { project, revision: running.store.review.addRevision({ deliverableId: deliverable.id, blobSha256: blob.sha256, mime: 'text/markdown', size: blob.size }) };
      });
      const started = Date.now();
      const response = await running.app.request(`/api/ardentstudio/v1/revisions/${revision.id}/decisions`, { method: 'POST',
        headers: { authorization: 'Bearer fixture', 'content-type': 'application/json', 'x-idempotency-key': `fixture-decision-${revision.id}` },
        body: JSON.stringify({ decision: 'changes_requested', note_md: 'Private note on the survey' }) });
      return { project, status: response.status, ms: Date.now() - started };
    }

    it('posts after the change commits when the webhook is configured', async () => {
      const { running, requests } = announcing({ ARDENT_STUDIO_CHATTERMOST_WEBHOOK_URL: WEBHOOK, ARDENT_STUDIO_HIVEXUI_URL: 'https://console.example.com/',
        ARDENT_STUDIO_OATHWEAVE_IDENTITIES_JSON: people });
      const { project, status } = await decide(running);
      expect(status).toBe(201);
      const posted = await waitFor(() => requests.find(request => request.url === WEBHOOK));
      expect(JSON.parse(posted.body)).toEqual({ username: 'Ardent Project Studio',
        text: `Ops Person requested changes to \`Field Notes\` revision 1 in \`Harbor Survey\`\nhttps://console.example.com/studio/p/${project.id}/review` });
    });

    it('sends nothing without the webhook', async () => {
      const { running, requests } = announcing({});
      expect(running.chattermost).toBeUndefined();
      expect((await decide(running)).status).toBe(201);
      await new Promise(resolve => setTimeout(resolve, 60));
      expect(requests.filter(request => new URL(request.url).hostname === 'chat.example.com')).toEqual([]);
    });

    it('answers the action at once while the webhook fails or hangs', async () => {
      let calls = 0;
      const { running, requests } = announcing({ ARDENT_STUDIO_CHATTERMOST_WEBHOOK_URL: WEBHOOK }, async init => {
        if (++calls === 1) return new Response('unavailable', { status: 500 });
        // Hangs until the client's own timeout gives up.
        return await new Promise<Response>((_resolve, reject) => init.signal?.addEventListener('abort', () => reject(init.signal!.reason)));
      });
      for (let index = 1; index <= 2; index++) {
        const result = await decide(running);
        expect(result.status).toBe(201);
        expect(result.ms).toBeLessThan(1_000);
        await waitFor(() => requests.filter(request => request.url === WEBHOOK).length === index);
      }
    });
  });

  it('closes a connection still busy after the grace period before closing the database', async () => {
    dir = mkdtempSync(join(tmpdir(), 'ardent-studio-service-'));
    const running = createService(config(), { logger: silentLogger, fetch: (async () => Response.json({ success: true, data: [] })) as typeof fetch });
    const server = listen(running, { ...config(), port: 0 }, silentLogger);
    await new Promise(resolve => server.once('listening', resolve));
    // A request whose body never finishes arriving keeps its connection busy.
    const socket = connect((server.address() as AddressInfo).port, '127.0.0.1');
    await new Promise(resolve => socket.once('connect', resolve));
    socket.write('POST /api/ardentstudio/v1/projects HTTP/1.1\r\nhost: 127.0.0.1\r\ncontent-type: application/json\r\ncontent-length: 100\r\n\r\n{');
    socket.resume();
    const ended = new Promise(resolve => socket.once('close', resolve));
    await new Promise(resolve => setTimeout(resolve, 50));
    const started = Date.now();
    const warnings: string[] = [];
    await shutdown(running, server, { ...silentLogger, warn: message => warnings.push(message) }, 200);
    expect(warnings).toEqual(['Closing connections still open after the shutdown grace period']);
    expect(Date.now() - started).toBeGreaterThanOrEqual(150);
    await ended;
    expect(() => running.store.db.prepare('SELECT 1').get()).toThrow();
  });
});
