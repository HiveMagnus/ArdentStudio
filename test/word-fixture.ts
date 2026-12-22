import { defaultLayout, exportDocx } from '@hivemagnus/canvas-word-codec/exchange';

/** An actual Word package. Deleted text and comments are private to its original file. */
export async function wordFixture(title = 'Hillside 🏔'): Promise<Uint8Array<ArrayBuffer>> {
  const review = { authorName: 'Reviewer', createdAt: '2026-01-02T00:00:00.000Z' };
  const bytes = await exportDocx({
    schemaVersion: 1, layout: defaultLayout(), blocks: [
      { type: 'paragraph', id: 'p1', style: { heading: 1 }, runs: [
        { id: 'r1', text: title, style: {} },
        { id: 'r2', text: 'deleted-name', style: {}, changeId: 'change-1' },
        { id: 'r3', text: ' summit', style: {}, changeId: 'change-2' },
      ] },
      { type: 'table', id: 'table', widths: [110, 110], rows: [{ id: 'row', cells: [
        { id: 'a', paragraphs: [{ id: 'p2', type: 'paragraph', style: {}, runs: [{ id: 'r4', text: 'North', style: {} }] }] },
        { id: 'b', paragraphs: [{ id: 'p3', type: 'paragraph', style: {}, runs: [{ id: 'r5', text: '42 m', style: {} }] }] },
      ] }] },
    ],
    changes: [
      { ...review, id: 'change-1', kind: 'deletion', status: 'pending', targetRunIds: ['r2'] },
      { ...review, id: 'change-2', kind: 'insertion', status: 'pending', targetRunIds: ['r3'] },
    ],
    comments: [{ ...review, id: 'note', text: 'reviewer-only', resolved: false,
      anchors: [{ blockId: 'p1', runId: 'r1', start: 0, end: 1, sourceText: title[0]! }] }],
  }, 'retain-review');
  return Uint8Array.from(bytes);
}
