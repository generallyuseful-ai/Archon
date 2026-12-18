/**
 * What a lap of the loop could start right now, read from the board without a model.
 *
 * A scheduler calls this before it starts a lap. A lap that finds nothing to do still
 * costs a pick, a worktree and a database run, and a backlog that is one long chain of
 * dependencies leaves most parallel laps with nothing. This mirrors the pick rules that
 * are facts rather than judgement: an item with a live claim is taken, an item labelled
 * `needs-owner` waits for the owner, a pull request a decision comment holds waits, an issue waits for its `Depends on:` items, and the
 * issues the manager keeps for itself are not work. Anything it is unsure of counts as
 * workable, so the gate can only skip laps that would have picked nothing.
 */

import { CLAIM_PREFIX } from './claims.ts';

export interface BoardComment {
  readonly body: string;
  readonly createdAt: string;
  /** The comment's web URL; its `#issuecomment-<id>` names the comment to edit. */
  readonly url?: string;
}

export interface BoardItem {
  readonly number: number;
  readonly title: string;
  readonly body: string;
  readonly labels: readonly string[];
  readonly comments: readonly BoardComment[];
  /** The item's milestone title, '' when it has none. */
  readonly milestone?: string;
}

export interface Board {
  readonly issues: readonly BoardItem[];
  readonly pulls: readonly BoardItem[];
}

export interface WorkableItem {
  readonly kind: 'issue' | 'pull';
  readonly number: number;
}

export interface LiveClaim {
  readonly kind: 'issue' | 'pull';
  readonly number: number;
  readonly run: string;
}

export interface EndedClaim extends LiveClaim {
  readonly url: string;
}

export interface Workability {
  readonly workable: WorkableItem[];
  readonly claims: LiveClaim[];
  /** Claims whose run the scheduler knows has ended: dead now, and the caller releases them. */
  readonly ended: EndedClaim[];
  readonly waiting: { readonly kind: 'issue' | 'pull'; readonly number: number; readonly why: string }[];
}

/** The label an owner decision carries; the loop never works an item under it. */
export const OWNER_LABEL = 'needs-owner';

/** Issues the manager keeps for its own records. They hold questions and metrics, not work. */
export const MANAGER_TITLES = new Set(['Owner decisions needed', 'Loop metrics']);

/**
 * A decision comment that holds a pull request out of the loop (sigma-ref #1459): the latest
 * comment headed `Manager decision` or `Owner decision`, when that decision begins `hold`
 * (`Manager decision: hold for v0.9.0`). A later decision that does not begin `hold` lifts it.
 * Returns the holding comment's first line, or null when nothing holds the item.
 */
export function heldBy(comments: readonly BoardComment[]): string | null {
  let latest: { line: string; holds: boolean; at: number } | null = null;
  for (const comment of comments) {
    const line = comment.body.trimStart().split(/\r?\n/, 1)[0] ?? '';
    const heading = /^[#*\s]*(?:manager|owner) decision\b[*\s]*:?[*\s]*(.*)$/i.exec(line);
    if (heading === null) continue;
    const at = Date.parse(comment.createdAt);
    const when = Number.isNaN(at) ? 0 : at;
    if (latest !== null && when < latest.at) continue;
    latest = { line: line.trim(), holds: /^hold\b/i.test(heading[1] ?? ''), at: when };
  }
  return latest?.holds ? latest.line : null;
}

/** The latest comment headed `<who> decision` whose text after the heading matches `first`. */
function latestDecision(
  comments: readonly BoardComment[],
  who: 'owner' | 'manager',
  first = /^/
): { line: string; text: string } | null {
  const pattern = new RegExp(`^[#*\\s]*${who} decision\\b[*\\s]*:?[*\\s]*(.*)$`, 'i');
  let latest: { line: string; text: string; at: number } | null = null;
  for (const comment of comments) {
    const line = comment.body.trimStart().split(/\r?\n/, 1)[0] ?? '';
    const heading = pattern.exec(line);
    if (heading === null || !first.test(heading[1] ?? '')) continue;
    const at = Date.parse(comment.createdAt);
    const when = Number.isNaN(at) ? 0 : at;
    if (latest !== null && when < latest.at) continue;
    latest = { line: line.trim(), text: heading[1] ?? '', at: when };
  }
  return latest === null ? null : { line: latest.line, text: latest.text };
}

const APPROVES = /^approved?\b/i;

/**
 * The owner's approval of a contract change (sigma-ref #1607): the latest comment headed
 * `Owner decision` begins `approve` (`Owner decision: approve the new endpoint`). A later
 * owner decision that does not begin `approve` withdraws it. Returns its first line, or null.
 */
export function ownerApproval(comments: readonly BoardComment[]): string | null {
  const latest = latestDecision(comments, 'owner');
  return latest !== null && APPROVES.test(latest.text) ? latest.line : null;
}

/**
 * The classes of a contract-path change that the rubric on sigma-ref #1674 does not count as a
 * meaningful contract change. Only these let the manager release a pull request the gate holds.
 */
export const RELEASE_CLASSES = ['docs match the wire', 'wording', 'additive', 'internal'] as const;
export type ReleaseClass = (typeof RELEASE_CLASSES)[number];

/**
 * What releases a pull request the contract gate holds (sigma-ref #1607, #1674). The owner
 * outranks the manager: when any comment is headed `Owner decision`, the latest one governs,
 * releasing when it begins `approve` and holding otherwise, whatever the manager said. With no
 * owner decision, the latest `Manager decision` that begins `approve` releases it only when
 * its first line names a class from RELEASE_CLASSES (`Manager decision: approve (wording):
 * refusal text only`); one that names none releases nothing. Returns who released it, the
 * line, and for the manager the class, or null.
 */
export function contractRelease(
  comments: readonly BoardComment[]
): { by: 'owner'; line: string } | { by: 'manager'; line: string; class: ReleaseClass } | null {
  const owner = latestDecision(comments, 'owner');
  if (owner !== null) return APPROVES.test(owner.text) ? { by: 'owner', line: owner.line } : null;
  const manager = latestDecision(comments, 'manager', APPROVES);
  if (manager === null) return null;
  const named = RELEASE_CLASSES.find(name =>
    new RegExp(`(^|[^a-z])${name.replace(/ /g, '\\s+')}([^a-z]|$)`, 'i').test(manager.text)
  );
  return named === undefined ? null : { by: 'manager', line: manager.line, class: named };
}

/** `Depends on: #12, #14` lines, as pick reads them. */
export function dependencies(body: string): number[] {
  const found: number[] = [];
  for (const line of body.split(/\r?\n/)) {
    const match = /^\s*[-*]?\s*\**depends on\**:?\**\s*(.*)$/i.exec(line);
    if (match === null) continue;
    for (const ref of match[1].matchAll(/#(\d+)/g)) found.push(Number(ref[1]));
  }
  return found;
}

/** Issues a pull request says it delivers (`Closes #n`, `Fixes #n`, `Resolves #n`). */
export function closes(body: string): number[] {
  return [...body.matchAll(/\b(?:close[sd]?|fix(?:e[sd])?|resolve[sd]?)\s+#(\d+)/gi)].map(m => Number(m[1]));
}

/**
 * Issues a pull request is the work for: the ones it closes, and the ones it only references
 * (`Refs #n`, `Relates to #n`). A delivery links its issue with `Refs` until its final review
 * adds the closing keyword, and while it does, a lap holding the issue holds the pull request too.
 */
export function references(body: string): number[] {
  const refs = [...body.matchAll(/\b(?:refs?|relates? to|references?)\s+#(\d+)/gi)].map(m => Number(m[1]));
  return [...new Set([...closes(body), ...refs])];
}

/** Unexpired claim comments on an item, oldest first, with the run each names. */
export function liveClaimComments(
  comments: readonly BoardComment[],
  expiryHours: number,
  now: number
): { run: string; comment: BoardComment }[] {
  const found: { run: string; comment: BoardComment }[] = [];
  for (const comment of comments) {
    if (!comment.body.startsWith(CLAIM_PREFIX)) continue;
    const created = Date.parse(comment.createdAt);
    if (Number.isNaN(created) || now - created > expiryHours * 3_600_000) continue;
    found.push({ run: comment.body.slice(CLAIM_PREFIX.length).split(/\s/, 1)[0] ?? '', comment });
  }
  return found;
}

/**
 * The board as a lap would find it. `endedRuns` are runs the scheduler knows have
 * finished, failed or been cancelled: a run killed before its release step never frees
 * its item, so its claim is treated as dead here and returned in `ended` for release.
 */
export function workability(
  board: Board,
  expiryHours: number,
  now = Date.now(),
  endedRuns: ReadonlySet<string> = new Set(),
  milestone = ''
): Workability {
  // A release scopes the loop to its milestone (sigma-ref #1615): outside it, nothing is work.
  const inScope = (item: BoardItem): boolean => milestone === '' || (item.milestone ?? '') === milestone;
  const openIssues = new Set(board.issues.map(item => item.number));
  const openPulls = new Set(board.pulls.map(item => item.number));
  const claims: LiveClaim[] = [];
  const ended: EndedClaim[] = [];
  const claimed = new Map<string, string>();
  for (const [kind, items] of [
    ['issue', board.issues],
    ['pull', board.pulls],
  ] as const) {
    for (const item of items) {
      for (const { run, comment } of liveClaimComments(item.comments, expiryHours, now)) {
        if (endedRuns.has(run)) {
          if (comment.url) ended.push({ kind, number: item.number, run, url: comment.url });
          continue;
        }
        if (claimed.has(`${kind}:${item.number}`)) continue;
        claims.push({ kind, number: item.number, run });
        claimed.set(`${kind}:${item.number}`, run);
      }
    }
  }
  // An open pull request is the work for the issues it closes or references: pick continues the
  // pull request instead of starting the issue, and claims the issue for it.
  const deliveredBy = new Map<number, number>();
  for (const pull of board.pulls) for (const issue of references(pull.body)) deliveredBy.set(issue, pull.number);

  const workable: WorkableItem[] = [];
  const waiting: Workability['waiting'] = [];
  for (const pull of board.pulls) {
    const linked = references(pull.body).filter(n => openIssues.has(n));
    const owner = pull.labels.includes(OWNER_LABEL) ||
      linked.some(n => board.issues.find(i => i.number === n)?.labels.includes(OWNER_LABEL));
    const holder = claimed.get(`pull:${pull.number}`) ?? linked.map(n => claimed.get(`issue:${n}`)).find(Boolean);
    const held = heldBy(pull.comments);
    const scoped =
      inScope(pull) || linked.some(n => board.issues.find(i => i.number === n && i.milestone === milestone) !== undefined);
    if (!scoped) waiting.push({ kind: 'pull', number: pull.number, why: `outside ${milestone}` });
    else if (owner) waiting.push({ kind: 'pull', number: pull.number, why: OWNER_LABEL });
    else if (held !== null) waiting.push({ kind: 'pull', number: pull.number, why: `held: ${held}` });
    else if (holder) waiting.push({ kind: 'pull', number: pull.number, why: `claimed by run ${holder}` });
    else workable.push({ kind: 'pull', number: pull.number });
  }
  for (const issue of board.issues) {
    const blockers = dependencies(issue.body).filter(n => openIssues.has(n) || openPulls.has(n));
    const holder = claimed.get(`issue:${issue.number}`);
    let why: string | null = null;
    if (!inScope(issue)) why = `outside ${milestone}`;
    else if (MANAGER_TITLES.has(issue.title.trim())) why = "the manager's own record";
    else if (issue.labels.includes(OWNER_LABEL)) why = OWNER_LABEL;
    else if (deliveredBy.has(issue.number)) why = `delivered by pull request #${deliveredBy.get(issue.number)}`;
    else if (holder) why = `claimed by run ${holder}`;
    else if (blockers.length > 0) why = `depends on ${blockers.map(n => `#${n}`).join(', ')}`;
    if (why === null) workable.push({ kind: 'issue', number: issue.number });
    else waiting.push({ kind: 'issue', number: issue.number, why });
  }
  return { workable, claims, ended, waiting };
}
