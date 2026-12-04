import assert from 'node:assert/strict';
import { test } from 'node:test';
import { computeParts, partsView } from '../core/parts';
import { parseWalkthrough, serializeWalkthrough } from '../core/schema';

const steps = [
  { id: 'intro', title: 'Intro', part: 'Basics' },
  { id: 'model', title: 'Model', part: 'Basics' },
  { id: 'side', title: 'Side trip', detour: { from: 'model' } },
  { id: 'build', title: 'Build', part: 'Book building' },
  { id: 'render', title: 'Render', part: 'Book building' },
  { id: 'ship', title: 'Ship', part: 'Release' },
];

test('parts are runs of consecutive main-path steps; detours belong to their anchor', () => {
  const { parts, partOf } = computeParts(steps);
  assert.deepEqual(parts.map((p) => [p.name, p.steps]), [
    ['Basics', [0, 1]],
    ['Book building', [3, 4]],
    ['Release', [5]],
  ]);
  assert.equal(partOf(2), 0, 'detour → part of the step it branches from');
  assert.equal(partOf(4), 1);
});

test('no part set → no parts; a name repeated later starts a new run; unnamed runs count as parts', () => {
  assert.equal(partsView(steps.map(({ part: _p, ...s }) => s), 0, () => false), undefined);
  const { parts } = computeParts([
    { id: 'a', title: 'A' },
    { id: 'b', title: 'B', part: 'X' },
    { id: 'c', title: 'C', part: 'Y' },
    { id: 'd', title: 'D', part: 'X' },
  ]);
  assert.deepEqual(parts.map((p) => [p.name, p.steps]), [
    [undefined, [0]],
    ['X', [1]],
    ['Y', [2]],
    ['X', [3]],
  ]);
});

test('view model: header numbers, part-start banner, pip boundaries, detours', () => {
  const at = (i: number) => partsView(steps, i, (n) => n < i)!;
  assert.deepEqual([at(0).current, at(0).count, at(0).isPartStart], [0, 3, true]);
  assert.equal(at(1).isPartStart, false);
  assert.deepEqual([at(2).current, at(2).isPartStart], [0, false], 'a detour shows its anchor\'s part, no banner');
  assert.deepEqual([at(3).current, at(3).isPartStart], [1, true]);
  assert.deepEqual(at(3).boundaries, [3, 5]);
  assert.deepEqual(at(3).parts[1].steps.map((s) => [s.title, s.current, s.complete]), [
    ['Build', true, false],
    ['Render', false, false],
  ]);
  assert.equal(at(5).isPartStart, true);
});

test('schema round-trip keeps `part`', () => {
  const wt = parseWalkthrough({ title: 't', steps: [{ id: 'a', title: 'A', part: 'Basics', blocks: [] }, { title: 'B', blocks: [] }] });
  const saved = JSON.parse(JSON.stringify(serializeWalkthrough(wt)));
  assert.equal(saved.steps[0].part, 'Basics');
  assert.equal(parseWalkthrough(saved).steps[0].part, 'Basics');
  assert.throws(() => parseWalkthrough({ title: 't', steps: [{ title: 'A', part: '', blocks: [] }] }));
});
