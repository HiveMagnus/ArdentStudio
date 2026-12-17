import { mkdtempSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync as PriorDatabase } from 'node:sqlite';
import { describe, expect, it } from 'vitest';
import Database, { assertPatchedSqliteVersion } from '../src/db/sqlite.js';

describe('embedded SQLite security boundary', () => {
  it('rejects affected and unverifiable libraries independently of scanner feeds', () => {
    for (const version of ['3.9.0', '3.53.4', '3.54.0', '3.54', '3.54.1-unverified', '', undefined]) {
      expect(() => assertPatchedSqliteVersion(version)).toThrow();
    }
    for (const version of ['3.54.1', '3.54.10', '3.55.0', '4.0.0']) assertPatchedSqliteVersion(version);
  });

  it('executes the patched native FTS5 engine and preserves atomic rollback', () => {
    const db = new Database(':memory:');
    try {
      db.exec('CREATE VIRTUAL TABLE documents USING fts5(body)');
      const write = db.prepare('INSERT INTO documents(body) VALUES (?)');
      const failed = db.transaction(() => { write.run('discarded'); throw new Error('fixture rollback'); });
      expect(failed).toThrow('fixture rollback');
      db.transaction(() => { expect(db.inTransaction).toBe(true); write.run('retained'); })();
      expect(db.inTransaction).toBe(false);
      expect(db.prepare("SELECT body FROM documents WHERE documents MATCH 'retained'").get()).toEqual({ body: 'retained' });
      expect(db.prepare("SELECT body FROM documents WHERE documents MATCH 'discarded'").all()).toEqual([]);
    } finally { db.close(); db.close(); }
  });
});

it('opens an existing SQLite database without replacing data and never creates a required missing file', () => {
  const directory = mkdtempSync(join(tmpdir(), 'sqlite-runtime-fixture-'));
  try {
    const file = join(directory, 'fixture # database.sqlite');
    const legacy = new PriorDatabase(file);
    legacy.exec("CREATE TABLE retained(id INTEGER PRIMARY KEY,value TEXT NOT NULL UNIQUE); INSERT INTO retained VALUES(1,'synthetic retained value')");
    legacy.close();
    const db = new Database(file, { fileMustExist: true });
    db.prepare('INSERT INTO retained VALUES(?,?)').run(2, 'synthetic new value');
    db.close();
    const reader = new Database(file, { readonly: true, fileMustExist: true });
    try {
      expect(reader.prepare('SELECT value FROM retained ORDER BY id').all()).toEqual([
        { value: 'synthetic retained value' }, { value: 'synthetic new value' },
      ]);
      expect(() => reader.prepare('DELETE FROM retained').run()).toThrow();
      expect(reader.pragma('integrity_check', { simple: true })).toBe('ok');
    } finally { reader.close(); }
    const missing = join(directory, 'missing.sqlite');
    expect(() => new Database(missing, { fileMustExist: true })).toThrow();
    expect(existsSync(missing)).toBe(false);
  } finally { rmSync(directory, { recursive: true, force: true }); }
});

describe('prepared statement cache', () => {
  it('reuses a statement per SQL text, also inside a transaction and after a schema change', () => {
    const db = new Database(':memory:');
    try {
      db.exec('CREATE TABLE items(id INTEGER PRIMARY KEY, name TEXT NOT NULL)');
      const insert = db.prepare('INSERT INTO items(name) VALUES (?)');
      expect(db.prepare('INSERT INTO items(name) VALUES (?)')).toBe(insert);
      db.transaction(() => { db.prepare('INSERT INTO items(name) VALUES (?)').run('first'); insert.run('second'); })();
      const select = 'SELECT * FROM items ORDER BY id';
      expect(db.prepare(select).all()).toEqual([{ id: 1, name: 'first' }, { id: 2, name: 'second' }]);
      db.exec("ALTER TABLE items ADD COLUMN note TEXT NOT NULL DEFAULT ''");
      expect(db.prepare(select).get()).toEqual({ id: 1, name: 'first', note: '' });
      // A failed run leaves the shared statement usable.
      db.exec('CREATE UNIQUE INDEX items_name ON items(name)');
      expect(() => insert.run('first')).toThrow();
      insert.run('third');
      expect(db.prepare('SELECT COUNT(*) AS n FROM items').get()).toEqual({ n: 3 });
    } finally { db.close(); }
  });

  it('stays bounded and prepares again after close', () => {
    const db = new Database(':memory:');
    const first = db.prepare('SELECT 0 AS n');
    for (let index = 1; index <= 600; index++) expect(db.prepare(`SELECT ${index} AS n`).get()).toEqual({ n: index });
    // The oldest entry was dropped, so the same text is prepared again; it still works.
    const again = db.prepare('SELECT 0 AS n');
    expect(again).not.toBe(first);
    expect(again.get()).toEqual({ n: 0 });
    db.close();
    expect(() => db.prepare('SELECT 0 AS n')).toThrow();
  });
});
