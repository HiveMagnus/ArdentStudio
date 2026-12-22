import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { strFromU8, strToU8, unzipSync, zipSync } from 'fflate';
import { afterEach, describe, expect, it } from 'vitest';
import { backupDataDir } from '../src/backup.js';
import { BlobStore } from '../src/blobs/store.js';
import { openDatabase } from '../src/db/database.js';
import { Store } from '../src/db/store.js';
import { EventBus } from '../src/events/bus.js';
import { extractText } from '../src/knowledge/extract.js';
import { docxDocument, DOCX_MIME } from '../src/review/docx.js';
import { convertDocx, DocxConversionError, DOCX_MAX_BYTES, wordConverter } from '../src/review/docx-converter.js';
import { createProject, createTestContext, json, NOT_ADMIN, type TestContext } from './helpers.js';
import { wordFixture } from './word-fixture.js';

let ctx: TestContext;
afterEach(async () => { await ctx?.knowledge.idle(); await ctx?.close(); });

describe('the installed Word codec', () => {
  it('indexes final body text and table cells, and reuses the stored projection across concurrent opens, reindex and restore', async () => {
    ctx = await createTestContext({ docx: wordConverter });
    const project = await createProject(ctx);
    const bytes = await wordFixture();
    const file = await json(await ctx.call('POST', `/projects/${project.id}/files?name=notes.docx`, { raw: bytes, headers: { 'content-type': DOCX_MIME } }));
    const path = `/files/${file.id}/docx`;
    const [first, next] = await Promise.all([ctx.call('GET', path).then(json), ctx.call('GET', path).then(json)]);
    expect(first).toMatchObject({ codec: wordConverter.name, codec_version: wordConverter.version, document: { format: 'studio-docx-v1' } });
    expect(first).toEqual(next);
    expect(first.paragraphs.map((item: { text: string }) => item.text)).toEqual(['Hillside 🏔 summit', 'North', '42 m']);
    expect(first.document.blocks).toMatchObject([{ type: 'paragraph', heading: 1 }, { type: 'table', rows: [[[first.paragraphs[1].id], [first.paragraphs[2].id]]] }]);
    expect(JSON.stringify(first)).not.toMatch(/deleted-name|reviewer-only/);
    const denied = await ctx.token({ permissions: [] });
    expect((await ctx.call('GET', path, { token: denied })).status).toBe(403);
    await ctx.knowledge.idle();
    expect(ctx.store.files.get(file.id)?.knowledge.state).toBe('indexed');
    expect(ctx.hivemem.syncs[1]?.chunks[0]?.content).toBe('Hillside 🏔 summit\n\nNorth\n\n42 m');
    expect(JSON.stringify(ctx.hivemem.syncs)).not.toMatch(/deleted-name|reviewer-only/);
    expect((await ctx.call('POST', `/files/${file.id}/reindex`)).status).toBe(200);
    await ctx.knowledge.idle();
    expect(await json(await ctx.call('GET', path))).toEqual(first);
    const scratch = mkdtempSync(join(tmpdir(), 'word-backup-'));
    const target = join(scratch, 'backup');
    try {
      await backupDataDir(ctx.dir, target);
      const db = openDatabase(join(target, 'studio.sqlite'));
      try {
        const store = new Store(db, ctx.store.clock, new EventBus());
        const blobs = new BlobStore(db, target, ctx.blobs.maxBytes, store.clock);
        const restored = await docxDocument(store, blobs, undefined, { kind: 'file', id: file.id, sha256: file.sha256 });
        expect(restored.record.paragraphs).toEqual(first.paragraphs);
        expect(restored.document).toEqual(first.document);
      } finally { db.close(); }
    } finally { rmSync(scratch, { recursive: true, force: true }); }
    expect((await ctx.call('DELETE', `/files/${file.id}`)).status).toBe(200);
    await ctx.knowledge.idle();
    expect((await ctx.call('GET', path)).status).toBe(404);
    expect(ctx.store.review.docxDocument('file', file.id)).toBeUndefined();
    expect(ctx.hivemem.syncs.at(-1)?.chunks).toEqual([]);
  });

  it('withholds an in-flight conversion when access to its project is revoked', async () => {
    let start!: () => void;
    const started = new Promise<void>(resolve => { start = resolve; });
    let resume!: () => void;
    const release = new Promise<void>(resolve => { resume = resolve; });
    ctx = await createTestContext({ docx: { ...wordConverter, convert: async bytes => {
      start();
      await release;
      return wordConverter.convert(bytes);
    } } });
    const project = await createProject(ctx);
    const file = await json(await ctx.call('POST', `/projects/${project.id}/files?name=test.docx&purpose=attachment`,
      { raw: await wordFixture(), headers: { 'content-type': DOCX_MIME } }));
    const token = await ctx.token({ sub: 'subject-member', permissions: NOT_ADMIN });
    const path = `/files/${file.id}/docx`;
    const pending = ctx.call('GET', path, { token });
    await started;
    const members = `/projects/${project.id}/members`;
    const base = await json(await ctx.call('GET', members));
    const restricted = await ctx.call('PUT', members, { body: { base_revision: base.revision, mode: 'members',
      members: [{ kind: 'subject', subject: 'subject-operator', role: 'owner' }] } });
    resume();
    expect(restricted.status).toBe(200);
    expect((await pending).status).toBe(404);
    expect((await ctx.call('GET', path, { token })).status).toBe(404);
    expect((await ctx.call('GET', path)).status).toBe(200);
    expect(ctx.hivemem.syncs).toEqual([]);
  });

  it('declines a document with hidden text rather than indexing invisible content', async () => {
    const parts = unzipSync(await wordFixture());
    const xml = strFromU8(parts['word/document.xml']!);
    const changed = xml.replace('<w:r>', '<w:r><w:rPr><w:vanish/></w:rPr>');
    expect(changed).not.toBe(xml);
    parts['word/document.xml'] = strToU8(changed);
    expect(await extractText(DOCX_MIME, zipSync(parts))).toMatchObject({ kind: 'unsupported' });
  });

  it('bounds size and time, rejects unreadable input without echoing it and keeps the original available', async () => {
    await expect(convertDocx(new Uint8Array(DOCX_MAX_BYTES + 1))).rejects.toThrow(/32 MiB/);
    await expect(convertDocx(await wordFixture(), 1)).rejects.toThrow(DocxConversionError);
    ctx = await createTestContext({ docx: wordConverter });
    const project = await createProject(ctx);
    const raw = 'PK\u0003\u0004 damaged-private-bytes';
    const file = await json(await ctx.call('POST', `/projects/${project.id}/files?name=bad.docx`, { raw, headers: { 'content-type': DOCX_MIME } }));
    const result = await ctx.call('GET', `/files/${file.id}/docx`);
    expect(result.status).toBe(422);
    const body = await json(result);
    expect(body.error.code).toBe('DOCX_UNREADABLE');
    expect(body.error.message).not.toContain('damaged-private-bytes');
    expect(await (await ctx.call('GET', `/blobs/${file.sha256}`)).text()).toBe(raw);
    await ctx.knowledge.idle();
    expect(ctx.store.files.get(file.id)?.knowledge.state).toBe('unsupported');
    expect(ctx.hivemem.syncs).toEqual([]);
    expect(await extractText(DOCX_MIME, await wordFixture())).toEqual({ kind: 'text', text: 'Hillside 🏔 summit\n\nNorth\n\n42 m' });
  });
});
