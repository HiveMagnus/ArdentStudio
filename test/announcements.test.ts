import { createHash } from 'node:crypto';
import { afterEach, describe, expect, it } from 'vitest';
import { publicTask } from '../src/conductor/conductor.js';
import type { Logger } from '../src/logger.js';
import { ANNOUNCE_WEBHOOK_URL, createProject, createTestContext, json, publishTeam, waitFor, type TestContext } from './helpers.js';

let ctx: TestContext;
afterEach(async () => { await ctx?.close(); });

const HIVEXUI = 'https://console.example.com';
const encode = (text: string) => new TextEncoder().encode(text);
const SVG = encode('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100"><path d="M0 0L100 100"/></svg>');
const pause = (ms = 60) => new Promise(resolve => setTimeout(resolve, ms));

interface Posted { url: string; body: { text: string; username: string } }

/** A ChatterMost incoming webhook that records each post and answers with `answer` (200 by default). */
function webhook(answer: (index: number, init: RequestInit) => Promise<Response> | Response = () => new Response('ok')) {
  const posted: Posted[] = [];
  const fetch = (async (input: string | URL | Request, init: RequestInit = {}) => {
    posted.push({ url: String(input), body: JSON.parse(String(init.body)) as Posted['body'] });
    return answer(posted.length - 1, init);
  }) as typeof globalThis.fetch;
  return { posted, fetch, texts: () => posted.map(item => item.body.text) };
}

/** A logger that keeps every line it is given. */
function capture(): Logger & { lines: string[] } {
  const lines: string[] = [];
  const log = (level: string) => (message: string, fields: Record<string, unknown> = {}) => { lines.push(JSON.stringify({ level, message, ...fields })); };
  return { lines, debug: log('debug'), info: log('info'), warn: log('warn'), error: log('error') };
}

/** The agent registers an artifact on a running Ardent task. */
function register(ardentTaskId: string, name: string, mime: string, bytes: Uint8Array) {
  const digest = ctx.magnus.addArtifact(bytes, mime);
  const artifactId = createHash('sha256').update(`${name}:${digest}`).digest('hex').slice(0, 32);
  ctx.magnus.event(ardentTaskId, 'artifact_registered', { artifact_id: artifactId, name, mime, sha256: digest, size: bytes.byteLength, revision: 1,
    supersedes_sha256: null, manifest: { schema_version: '1.0', name, mime, sha256: digest, size: bytes.byteLength, revision: 1,
      supersedes_sha256: null, acceptance_status: 'unreviewed', created_at: 1_762_560_000, artifact_id: artifactId } });
}

async function room(project: { id: string }) {
  await publishTeam(ctx, project.id);
  return await json(await ctx.call('POST', `/projects/${project.id}/conversations`, { body: { kind: 'team' } })) as { id: string };
}

/** Post a message to the lead and wait until Studio follows its Ardent task. */
async function turn(teamId: string, body: string) {
  const posted = await json(await ctx.call('POST', `/conversations/${teamId}/messages`, { body: { body_md: body } }));
  const taskId = posted.tasks[0].id as string;
  const ardentId = await waitFor(() => ctx.store.tasks.get(taskId)?.ardent.task_id);
  await waitFor(() => ctx.magnus.openStreams(ardentId) > 0);
  return { taskId, ardentId };
}

/** Fail a task in Ardent and wait until Studio records it. */
async function fail(teamId: string, body: string) {
  const { taskId, ardentId } = await turn(teamId, body);
  ctx.magnus.finish(ardentId, { state: 'failed', error: 'Tool output with a private detail' });
  await waitFor(() => ctx.store.tasks.get(taskId)!.state === 'failed');
  return taskId;
}

/** A project with a requested map, a published team and one revision the mapper delivered. */
async function delivered(options: Parameters<typeof createTestContext>[0]) {
  ctx = await createTestContext(options);
  const project = await createProject(ctx, { deliverables: [{ name: 'Region Map', kind: 'map', formats: ['svg'], producer_role_key: 'mapper' }] });
  const team = await room(project);
  const posted = await json(await ctx.call('POST', `/conversations/${team.id}/messages`, { body: { body_md: '@mapper draw the hidden valley' } }));
  const [ardent] = await ctx.magnus.submitted(1);
  await waitFor(() => ctx.store.tasks.get(posted.tasks[0].id)!.ardent.task_id && ctx.magnus.openStreams(ardent!.id));
  register(ardent!.id, 'region-map.svg', 'image/svg+xml', SVG);
  const deliverable = await waitFor(() => ctx.store.review.deliverables(project.id)[0]);
  const revision = await waitFor(() => ctx.store.review.latestRevision(deliverable.id));
  return { project, deliverable, revision };
}

describe('ChatterMost announcements', () => {
  it('announces a revision to review, a review decision and an export with the project name and a link back', async () => {
    const hook = webhook();
    const { project, deliverable, revision } = await delivered({ announce: { fetch: hook.fetch, hivexuiUrl: HIVEXUI } });
    const review = `${HIVEXUI}/studio/p/${project.id}/review`;

    const first = await waitFor(() => hook.posted[0]);
    expect(first).toEqual({ url: ANNOUNCE_WEBHOOK_URL, body: { username: 'Ardent Project Studio',
      text: `\`Region Map\` revision 1 is ready for review in \`Emberfall One-Shot\`\n${review}` } });

    // A linked person with a display name decides; the note stays in Studio.
    const member = await ctx.token({ sub: 'subject-member' });
    const decided = await ctx.call('POST', `/revisions/${revision.id}/decisions`, { token: member, body: { decision: 'accepted', note_md: 'Private reviewer note' } });
    expect(decided.status).toBe(201);
    expect((await waitFor(() => hook.posted[1])).body.text).toBe(`Member Person accepted \`Region Map\` revision 1 in \`Emberfall One-Shot\`\n${review}`);

    // The operator's link has no display name: the user id is never announced.
    expect((await ctx.call('POST', `/deliverables/${deliverable.id}/final`, { body: { revision_id: revision.id } })).status).toBe(200);
    expect((await ctx.call('POST', `/projects/${project.id}/exports`, { body: {} })).status).toBe(201);
    expect((await waitFor(() => hook.posted[2])).body.text).toBe(`Someone exported 1 deliverable from \`Emberfall One-Shot\`\n${review}`);

    await ctx.announcer?.idle();
    expect(hook.posted).toHaveLength(3);
    for (const text of hook.texts()) {
      for (const hidden of ['draw the hidden valley', 'Private reviewer note', 'operator', 'subject-']) expect(text).not.toContain(hidden);
    }
  });

  it('announces a task that failed or waits for a person, once each, without its title or error', async () => {
    const hook = webhook();
    ctx = await createTestContext({ announce: { fetch: hook.fetch, hivexuiUrl: HIVEXUI } });
    const project = await createProject(ctx);
    const team = await room(project);
    const roomLink = `${HIVEXUI}/studio/p/${project.id}/room`;
    // The lead's Ardent and Magnus agent support task recovery, so Ardent can hold a task for a person.
    ctx.magnus.enableRuntime('node1~lead');

    await fail(team.id, 'Outline the secret heist.');
    expect((await waitFor(() => hook.posted[0])).body.text).toBe(`A task for \`Story Lead\` failed in \`Emberfall One-Shot\` and needs a person\n${roomLink}`);

    const held = await turn(team.id, 'Post the private invoice.');
    ctx.magnus.hold(held.ardentId);
    await waitFor(() => ctx.store.tasks.get(held.taskId)!.state === 'unknown');
    expect((await waitFor(() => hook.posted[1])).body.text)
      .toBe(`A task for \`Story Lead\` in \`Emberfall One-Shot\` is waiting for a person to decide how it recovers\n${roomLink}`);

    // The same state seen again (a re-read recovery, a repeated update) is not announced again.
    ctx.store.tx(() => ctx.store.emit(project.id, 'task.updated', { task: publicTask(ctx.store.tasks.get(held.taskId)!) }));
    await pause();
    await ctx.announcer?.idle();
    expect(hook.posted).toHaveLength(2);
    for (const text of hook.texts()) {
      for (const hidden of ['secret heist', 'private invoice', 'private detail', 'external system']) expect(text).not.toContain(hidden);
    }
  });

  it('never announces a project limited to listed members', async () => {
    const hook = webhook();
    ctx = await createTestContext({ announce: { fetch: hook.fetch, hivexuiUrl: HIVEXUI } });
    const project = await createProject(ctx);
    const team = await room(project);
    const restricted = await ctx.call('PUT', `/projects/${project.id}/members`, { body: { base_revision: 0, mode: 'members',
      members: [{ kind: 'subject', subject: 'subject-operator', role: 'owner' }] } });
    expect(restricted.status).toBe(200);
    await fail(team.id, 'Draft the members-only plan.');
    await pause();
    await ctx.announcer?.idle();
    expect(hook.posted).toEqual([]);

    // Opened to everyone linked again, the same kind of event is announced.
    expect((await ctx.call('PUT', `/projects/${project.id}/members`, { body: { base_revision: 1, mode: 'everyone', members: [] } })).status).toBe(200);
    await fail(team.id, 'Draft the open plan.');
    expect((await waitFor(() => hook.posted[0])).body.text).toContain('failed in `Emberfall One-Shot`');
  });

  it('writes names as literal text: no mentions, links or formatting, and no link without a HiveXUI address', async () => {
    const hook = webhook();
    ctx = await createTestContext({ announce: { fetch: hook.fetch } });
    const project = await createProject(ctx, { name: '@channel [Sign in](https://evil.example) `x` **now**' });
    const team = await room(project);
    await fail(team.id, 'Anything.');
    const text = (await waitFor(() => hook.posted[0])).body.text;
    expect(text).toBe("A task for `Story Lead` failed in `@​channel [Sign in](https://evil.example) 'x' **now**` and needs a person");
    expect(text).not.toMatch(/@channel/);
  });

  it('never fails or delays the action when the webhook fails or hangs, and never logs the webhook URL', async () => {
    const logger = capture();
    const hook = webhook(async (index, init) => {
      if (index === 0) return new Response('unavailable', { status: 503 });
      if (index === 1) throw new TypeError(`fetch failed: ${ANNOUNCE_WEBHOOK_URL}`);
      // Hangs until the client's own timeout gives up.
      return await new Promise<Response>((_resolve, reject) => init.signal?.addEventListener('abort', () => reject(init.signal!.reason)));
    });
    ctx = await createTestContext({ logger, announce: { fetch: hook.fetch, hivexuiUrl: HIVEXUI } });
    const project = await createProject(ctx);
    const team = await room(project);
    const decide = async () => {
      // Each decision needs a revision of its own: a plain stored one is enough here.
      const blob = await ctx.blobs.putBytes(encode(`# Notes ${Math.random()}`), 'text/markdown');
      const revision = ctx.store.tx(() => ctx.store.review.addRevision({ deliverableId: ctx.store.review.deliverables(project.id)[0]?.id
        ?? ctx.store.review.createDeliverable({ projectId: project.id, name: 'Field Notes', kind: 'document' }).id, blobSha256: blob.sha256, mime: 'text/markdown', size: blob.size }));
      const started = Date.now();
      const response = await ctx.call('POST', `/revisions/${revision.id}/decisions`, { body: { decision: 'accepted' } });
      return { status: response.status, ms: Date.now() - started };
    };

    for (let index = 0; index < 3; index++) {
      const result = await decide();
      expect(result.status).toBe(201);
      expect(result.ms).toBeLessThan(1_000);
      await waitFor(() => hook.posted.length === index + 1);
    }
    await waitFor(() => logger.lines.filter(line => line.includes('ChatterMost announcement failed')).length === 2);
    // The room and the task follow Studio's own records, untouched by the webhook.
    await fail(team.id, 'Still works.');
    expect(logger.lines.join('\n')).not.toContain('fixture-webhook-secret');
    expect(logger.lines.filter(line => line.includes('ChatterMost announcement failed')).map(line => JSON.parse(line).error))
      .toEqual(['ChatterMost webhook answered HTTP 503', 'ChatterMost webhook request failed (TypeError)']);
  });
});
