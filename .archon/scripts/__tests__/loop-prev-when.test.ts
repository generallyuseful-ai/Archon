import { describe, expect, it } from 'bun:test';
import { evaluateCondition } from '../../../packages/workflows/src/condition-evaluator';

// sigma-ref #1624: settle-threads' `$LOOP_PREV.threads.output.open > 0` logged a parse error
// on round 1, where there is no previous round. It must skip as a plain false.
describe('a numeric $LOOP_PREV condition with no previous round', () => {
  const expr = '$LOOP_PREV.threads.output.open > 0';
  it('is false and parsed on round 1', () => {
    expect(evaluateCondition(expr, new Map(), {}, { loopPrevOutputs: new Map() })).toEqual({ result: false, parsed: true });
  });
  it('compares the previous round when there is one', () => {
    const prev = (open: number): never => new Map([['threads', { state: 'completed', output: JSON.stringify({ open }) }]]) as never;
    expect(evaluateCondition(expr, new Map(), {}, { loopPrevOutputs: prev(2) })).toEqual({ result: true, parsed: true });
    expect(evaluateCondition(expr, new Map(), {}, { loopPrevOutputs: prev(0) })).toEqual({ result: false, parsed: true });
  });
});
