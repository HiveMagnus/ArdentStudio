// One-way ChatterMost announcements of the few project events a team channel wants: a deliverable
// revision ready for review, a review decision, an export, and a task that failed or waits for a
// person to decide its recovery. They are built from committed events (EventBus.subscribeCommitted)
// and posted in the background, one at a time and once each (no retries), within the client's own
// timeout, so a slow or failing webhook never delays or fails the change that caused them.
//
// Only Studio's own facts are posted: project, deliverable and team role names, counts and the
// display name of the person who acted, with a link back when a HiveXUI address is configured.
// Never message bodies, task titles (often taken from a message), notes, errors, file contents or
// user ids. Projects limited to listed members are never announced.
import { z } from 'zod';
import type { IdentityLink } from '../auth/links.js';
import { ChatterMostError, type Announcement, type ChatterMostClient } from '../clients/chattermost.js';
import type { ProjectEventRecord } from '../db/repos/events.js';
import type { Store } from '../db/store.js';
import type { Logger } from '../logger.js';
import { excerpt } from '../text.js';
import type { EventBus } from './bus.js';

/** Announcements waiting to be posted; more are dropped (and logged) until the queue drains. */
const MAX_WAITING = 50;
/** Task states already announced, so a state seen again is not announced twice. */
const MAX_REMEMBERED = 1_000;

const revisionRef = z.object({ deliverable_id: z.string(), revision: z.number().int() });
const revisionEvent = z.object({ revision: revisionRef });
const decisionEvent = z.object({ decision: z.object({ decision: z.enum(['accepted', 'changes_requested', 'rejected']), decided_by: z.string() }), revision: revisionRef });
const exportEvent = z.object({ export: z.object({ revision_ids: z.array(z.string()), created_by: z.string() }) });
const taskEvent = z.object({ task: z.object({
  id: z.string(), state: z.string(), role_key: z.string().nullable(), assignment_revision: z.number().int().nullable(),
  recovery: z.object({ status: z.string(), attempt: z.number().int() }).nullable(),
}) });

const DECIDED: Record<z.infer<typeof decisionEvent>['decision']['decision'], string> = {
  accepted: 'accepted', changes_requested: 'requested changes to', rejected: 'rejected',
};

/** Text that cannot notify anyone: an @ followed by a zero-width space starts no mention. */
const mentionFree = (text: string) => text.replace(/@/g, '@​');

/** A record name as literal text: one short line in a code span, so no Markdown, link or mention works in it. */
function literal(name: string): string {
  return `\`${mentionFree(excerpt(name, 80).replace(/`/g, "'")) || '…'}\``;
}

/** A display name as plain text: Markdown escaped and mention-free. */
function plain(name: string): string {
  return mentionFree(excerpt(name, 80).replace(/[\\`*_~[\]<>#|]/g, '\\$&'));
}

export interface AnnouncerOptions {
  store: Store;
  bus: EventBus;
  chattermost: ChatterMostClient;
  logger: Logger;
  /** Account links: the display names of the people who act. */
  people: readonly IdentityLink[];
  /** HiveXUI base URL for links back to Studio pages; announcements carry no link without it. */
  hivexuiUrl?: string | undefined;
}

interface Waiting { type: string; projectId: string; announcement: Announcement }

export class Announcer {
  private readonly waiting: Waiting[] = [];
  private readonly announced = new Set<string>();
  private readonly unsubscribe: () => void;
  private draining: Promise<void> | undefined;
  private dropping = false;
  private stopped = false;

  constructor(private readonly options: AnnouncerOptions) {
    this.unsubscribe = options.bus.subscribeCommitted(event => this.observe(event));
  }

  /** Stop announcing: later events and waiting announcements are dropped. A post in flight ends within its timeout. */
  stop(): void {
    this.stopped = true;
    this.unsubscribe();
    this.waiting.length = 0;
  }

  /** Settles once every announcement queued so far was posted or failed. */
  async idle(): Promise<void> {
    while (this.draining) await this.draining;
  }

  /** Called right after the commit: only reads, never throws, and leaves the posting to drain(). */
  private observe(event: ProjectEventRecord): void {
    if (this.stopped) return;
    let announcement: Announcement | undefined;
    try { announcement = this.announcementFor(event); } catch (error) {
      this.options.logger.warn('ChatterMost announcement skipped', { project_id: event.project_id, event: event.type, error: error instanceof Error ? error.name : 'unknown' });
      return;
    }
    if (!announcement) return;
    if (this.waiting.length >= MAX_WAITING) {
      if (!this.dropping) this.options.logger.warn('ChatterMost announcements dropped: too many waiting', { waiting: this.waiting.length });
      this.dropping = true;
      return;
    }
    this.waiting.push({ type: event.type, projectId: event.project_id, announcement });
    this.draining ??= this.drain();
  }

  private async drain(): Promise<void> {
    // Post outside the call stack of the change that caused the announcement.
    await new Promise(resolve => setImmediate(resolve));
    for (let next = this.waiting.shift(); next && !this.stopped; next = this.waiting.shift()) {
      try {
        await this.options.chattermost.announce(next.announcement);
      } catch (error) {
        // A ChatterMostError names a status or an error class, never the webhook URL (it holds the secret).
        this.options.logger.warn('ChatterMost announcement failed', { project_id: next.projectId, event: next.type,
          error: error instanceof ChatterMostError ? error.message : 'unknown' });
      }
    }
    this.dropping = false;
    this.draining = undefined;
  }

  private announcementFor(event: ProjectEventRecord): Announcement | undefined {
    const { store } = this.options;
    let key: string | undefined;
    let task: z.infer<typeof taskEvent>['task'] | undefined;
    if (event.type === 'task.updated') {
      task = taskEvent.safeParse(event.payload).data?.task;
      if (task?.state === 'failed') key = `${task.id}:failed`;
      else if (task?.state === 'unknown' && task.recovery?.status === 'awaiting_decision') key = `${task.id}:held:${task.recovery.attempt}`;
      if (!key || this.announced.has(key)) return undefined;
    } else if (!['deliverable.revision.created', 'review.decision.created', 'export.created'].includes(event.type)) return undefined;

    const project = store.projects.get(event.project_id);
    if (!project || store.members.get(project.id)?.mode !== 'everyone') return undefined;
    const name = literal(project.name);
    const link = (page: 'review' | 'room') => this.options.hivexuiUrl ? { link: `${this.options.hivexuiUrl}/studio/p/${encodeURIComponent(project.id)}/${page}` } : {};
    const deliverable = (id: string) => literal(store.review.deliverable(id)?.name ?? 'A deliverable');

    if (task && key) {
      const revision = task.assignment_revision ? store.team.revision(project.id, task.assignment_revision) : store.team.current(project.id);
      const role = revision?.body.roles.find(item => item.key === task.role_key)?.name;
      const subject = role ? `A task for ${literal(role)}` : 'A task';
      this.remember(key);
      return task.state === 'failed'
        ? { text: `${subject} failed in ${name} and needs a person`, ...link('room') }
        : { text: `${subject} in ${name} is waiting for a person to decide how it recovers`, ...link('room') };
    }
    switch (event.type) {
      case 'deliverable.revision.created': {
        const revision = revisionEvent.safeParse(event.payload).data?.revision;
        if (!revision) return undefined;
        return { text: `${deliverable(revision.deliverable_id)} revision ${revision.revision} is ready for review in ${name}`, ...link('review') };
      }
      case 'review.decision.created': {
        const parsed = decisionEvent.safeParse(event.payload).data;
        if (!parsed) return undefined;
        const who = this.displayName(parsed.decision.decided_by) ?? 'A reviewer';
        return { text: `${who} ${DECIDED[parsed.decision.decision]} ${deliverable(parsed.revision.deliverable_id)} revision ${parsed.revision.revision} in ${name}`, ...link('review') };
      }
      case 'export.created': {
        const record = exportEvent.safeParse(event.payload).data?.export;
        if (!record) return undefined;
        const count = record.revision_ids.length;
        return { text: `${this.displayName(record.created_by) ?? 'Someone'} exported ${count} deliverable${count === 1 ? '' : 's'} from ${name}`, ...link('review') };
      }
      default:
        return undefined;
    }
  }

  /** The person's display name from their account link; never their user id. */
  private displayName(userId: string): string | undefined {
    const name = this.options.people.find(item => item.localUserId === userId && item.displayName)?.displayName;
    return name ? plain(name) : undefined;
  }

  private remember(key: string): void {
    this.announced.add(key);
    if (this.announced.size > MAX_REMEMBERED) this.announced.delete(this.announced.values().next().value!);
  }
}
