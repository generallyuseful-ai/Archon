import { describe, expect, it } from 'bun:test';
import {
  closes,
  references,
  dependencies,
  heldBy,
  ownerApproval,
  contractRelease,
  workability,
  type BoardItem,
} from '../../workflows/sdlc/.shared/workable';

const now = Date.parse('2026-10-17T12:00:00Z');
const hoursAgo = (h: number): string => new Date(now - h * 3_600_000).toISOString();

function item(number: number, extra: Partial<BoardItem> = {}): BoardItem {
  return { number, title: `item ${number}`, body: '', labels: [], comments: [], ...extra };
}

const claim = (run: string, h = 1): BoardItem['comments'][number] => ({
  body: `Loop claim: run ${run}\n\nRoute: simple\nArea: a`,
  createdAt: hoursAgo(h),
});

describe('loop launch gate', () => {
  it('reads Depends on lines and closing keywords the way pick does', () => {
    expect(dependencies('Intro\nDepends on: #3, #5\n- **Depends on:** #9')).toEqual([3, 5, 9]);
    expect(dependencies('This depends on nothing; see #4')).toEqual([]);
    expect(closes('Closes #12. Also fixes #13 and Resolves #14')).toEqual([12, 13, 14]);
  });

  it('an open issue with no claim, owner label or open dependency is workable', () => {
    const result = workability({ issues: [item(1), item(2, { body: 'Depends on: #9' })], pulls: [] }, 6, now);
    // #9 is not open, so it is closed: #2 is free too.
    expect(result.workable).toEqual([
      { kind: 'issue', number: 1 },
      { kind: 'issue', number: 2 },
    ]);
  });

  it('a serial chain leaves only its head workable', () => {
    const result = workability(
      {
        issues: [item(1), item(2, { body: 'Depends on: #1' }), item(3, { body: 'Depends on: #2' })],
        pulls: [],
      },
      6,
      now
    );
    expect(result.workable).toEqual([{ kind: 'issue', number: 1 }]);
    expect(result.waiting.map(w => w.why)).toEqual(['depends on #1', 'depends on #2']);
  });

  it('live claims take items; released, withdrawn and expired claims do not', () => {
    const result = workability(
      {
        issues: [
          item(1, { comments: [claim('run-a')] }),
          item(2, { comments: [{ body: 'Loop claim released: run run-b ended.', createdAt: hoursAgo(1) }] }),
          item(3, { comments: [{ body: 'Loop claim withdrawn: run run-c', createdAt: hoursAgo(1) }] }),
          item(4, { comments: [claim('run-d', 7)] }),
        ],
        pulls: [],
      },
      6,
      now
    );
    expect(result.claims).toEqual([{ kind: 'issue', number: 1, run: 'run-a' }]);
    expect(result.workable.map(w => w.number)).toEqual([2, 3, 4]);
  });

  it('a claim held by a run the scheduler knows has ended is dead and returned for release', () => {
    const dead = { ...claim('run-gone'), url: 'https://github.com/o/r/issues/1#issuecomment-77' };
    const result = workability(
      { issues: [item(1, { comments: [dead, claim('run-live')] })], pulls: [] },
      6,
      now,
      new Set(['run-gone'])
    );
    // The next live claim holds the item; the dead one is released, not counted.
    expect(result.claims).toEqual([{ kind: 'issue', number: 1, run: 'run-live' }]);
    expect(result.ended).toEqual([{ kind: 'issue', number: 1, run: 'run-gone', url: dead.url }]);
    expect(result.workable).toEqual([]);

    const alone = workability({ issues: [item(2, { comments: [dead] })], pulls: [] }, 6, now, new Set(['run-gone']));
    expect(alone.workable).toEqual([{ kind: 'issue', number: 2 }]);
  });

  it("owner decisions and the manager's records are not work", () => {
    const result = workability(
      {
        issues: [
          item(1, { labels: ['needs-owner'] }),
          item(2, { title: 'Owner decisions needed' }),
          item(3, { title: 'Loop metrics' }),
        ],
        pulls: [],
      },
      6,
      now
    );
    expect(result.workable).toEqual([]);
  });

  it('an open pull request is the work for the issue it closes, and shares its claim', () => {
    const free = workability({ issues: [item(1)], pulls: [item(20, { body: 'Closes #1' })] }, 6, now);
    expect(free.workable).toEqual([{ kind: 'pull', number: 20 }]);

    const held = workability(
      { issues: [item(1, { comments: [claim('run-a')] })], pulls: [item(20, { body: 'Closes #1' })] },
      6,
      now
    );
    expect(held.workable).toEqual([]);

    const parked = workability(
      { issues: [item(1, { labels: ['needs-owner'] })], pulls: [item(20, { body: 'Closes #1' })] },
      6,
      now
    );
    expect(parked.workable).toEqual([]);
  });

  it('a pull request that only references its issue (Refs #n, until its final review) shares the claim too', () => {
    expect(references('Refs #1. Relates to #2; see also #3')).toEqual([1, 2]);
    const held = workability(
      { issues: [item(1, { comments: [claim('run-a')] })], pulls: [item(28, { body: 'Refs #1' })] },
      6,
      now
    );
    expect(held.workable).toEqual([]);
    const free = workability({ issues: [item(1)], pulls: [item(28, { body: 'Refs #1' })] }, 6, now);
    expect(free.workable).toEqual([{ kind: 'pull', number: 28 }]);
  });
});

describe('heldBy (sigma-ref #1459)', () => {
  const at = (h: number, body: string): BoardItem['comments'][number] => ({ body, createdAt: hoursAgo(h) });

  it('holds on a decision that begins hold', () => {
    expect(heldBy([at(2, 'Manager decision: hold for v0.9.0')])).toBe('Manager decision: hold for v0.9.0');
    expect(heldBy([at(2, '## Owner decision\n\nhold until the paper moves')])).toBeNull();
    expect(heldBy([at(2, '**Owner decision:** hold until the paper moves')])).toBe('**Owner decision:** hold until the paper moves');
  });

  it('a later decision that does not begin hold lifts it', () => {
    expect(heldBy([at(3, 'Manager decision: hold for v0.9.0'), at(1, 'Manager decision: release into v0.9.0')])).toBeNull();
    expect(heldBy([at(1, 'Manager decision: hold for v0.9.0'), at(3, 'Owner decision: merge it')])).toBe('Manager decision: hold for v0.9.0');
  });

  it('ignores comments that are not decisions, and decisions that only mention a hold', () => {
    expect(heldBy([at(1, 'Please hold this'), at(2, 'Loop review: hold on')])).toBeNull();
    expect(heldBy([at(1, 'Manager decision: the two check changes are granted; no hold')])).toBeNull();
    expect(heldBy([])).toBeNull();
  });

  it('a held pull request waits, and so does the issue it delivers', () => {
    const board = {
      issues: [item(10)],
      pulls: [item(20, { body: 'Closes #10', comments: [at(1, 'Manager decision: hold for v0.9.0')] })],
    };
    const result = workability(board, 6, now);
    expect(result.workable).toEqual([]);
    expect(result.waiting).toContainEqual({ kind: 'pull', number: 20, why: 'held: Manager decision: hold for v0.9.0' });
    expect(result.waiting).toContainEqual({ kind: 'issue', number: 10, why: 'delivered by pull request #20' });
  });
});

describe('ownerApproval (sigma-ref #1607)', () => {
  const at = (h: number, body: string): BoardItem['comments'][number] => ({ body, createdAt: hoursAgo(h) });

  it('approves on an owner decision that begins approve', () => {
    expect(ownerApproval([at(1, 'Owner decision: approve the new endpoint')])).toBe('Owner decision: approve the new endpoint');
    expect(ownerApproval([at(1, '**Owner decision:** approved')])).toBe('**Owner decision:** approved');
  });

  it('a manager decision is not an approval', () => {
    expect(ownerApproval([at(1, 'Manager decision: approve the new endpoint')])).toBeNull();
  });

  it('the latest owner decision governs', () => {
    expect(ownerApproval([at(3, 'Owner decision: approve'), at(1, 'Owner decision: not yet, change the status')])).toBeNull();
    expect(ownerApproval([at(3, 'Owner decision: not yet'), at(1, 'Owner decision: approve')])).toBe('Owner decision: approve');
  });

  it('ignores comments that only mention approval', () => {
    expect(ownerApproval([at(1, 'I approve'), at(2, 'Owner decision: the reviewer may approve')])).toBeNull();
    expect(ownerApproval([])).toBeNull();
  });
});

describe('contractRelease (sigma-ref #1674)', () => {
  const at = (h: number, body: string): BoardItem['comments'][number] => ({ body, createdAt: hoursAgo(h) });

  it('the owner releases as before', () => {
    expect(contractRelease([at(1, 'Owner decision: approve')])).toEqual({ by: 'owner', line: 'Owner decision: approve' });
  });

  it('the manager releases only with a class the rubric allows', () => {
    expect(contractRelease([at(1, 'Manager decision: approve (wording): refusal text only')])).toEqual({
      by: 'manager',
      line: 'Manager decision: approve (wording): refusal text only',
      class: 'wording',
    });
    expect(contractRelease([at(1, '**Manager decision:** approve, docs match the wire')])?.by).toBe('manager');
    expect(contractRelease([at(1, 'Manager decision: approve')])).toBeNull();
    expect(contractRelease([at(1, 'Manager decision: approve, it looks fine')])).toBeNull();
    expect(contractRelease([at(1, 'Manager decision: approve (internally consistent)')])).toBeNull();
    expect(contractRelease([at(1, 'Manager decision: build all three items (wording)')])).toBeNull();
  });

  it('any owner decision outranks the manager', () => {
    expect(contractRelease([at(1, 'Manager decision: approve (additive)'), at(3, 'Owner decision: not yet')])).toBeNull();
    expect(contractRelease([at(3, 'Owner decision: approve'), at(1, 'Owner decision: wait')])).toBeNull();
  });

  it('the latest manager approval governs among manager decisions', () => {
    expect(contractRelease([at(3, 'Manager decision: approve (internal)'), at(1, 'Manager decision: approve')])).toBeNull();
    expect(contractRelease([at(3, 'Manager decision: approve'), at(1, 'Manager decision: approve (internal)')])?.by).toBe('manager');
    expect(contractRelease([at(1, 'Manager decision: no loop work on this PR'), at(3, 'Manager decision: approve (additive)')])?.by).toBe('manager');
  });
});

describe('the release milestone fences the board (sigma-ref #1615)', () => {
  it('outside the milestone nothing is work; inside, the usual rules hold', () => {
    const board = {
      issues: [item(1, { milestone: 'v0.11.0' }), item(2, { milestone: 'unscheduled' }), item(3)],
      pulls: [
        item(10, { body: 'Closes #1' }),
        item(11, { body: 'Closes #2' }),
        item(12, { body: 'no issue', milestone: 'v0.11.0' }),
      ],
    };
    const result = workability(board, 6, now, new Set(), 'v0.11.0');
    expect(result.workable).toEqual([
      { kind: 'pull', number: 10 },
      { kind: 'pull', number: 12 },
    ]);
    expect(result.waiting).toContainEqual({ kind: 'pull', number: 11, why: 'outside v0.11.0' });
    expect(result.waiting).toContainEqual({ kind: 'issue', number: 2, why: 'outside v0.11.0' });
    expect(result.waiting).toContainEqual({ kind: 'issue', number: 3, why: 'outside v0.11.0' });
    expect(result.waiting).toContainEqual({ kind: 'issue', number: 1, why: 'delivered by pull request #10' });
  });

  it('no milestone keeps the whole board', () => {
    const board = { issues: [item(2, { milestone: 'unscheduled' }), item(3)], pulls: [] };
    expect(workability(board, 6, now).workable).toEqual([
      { kind: 'issue', number: 2 },
      { kind: 'issue', number: 3 },
    ]);
  });
});
