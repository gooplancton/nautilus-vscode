/**
 * Parts: chapters of a walkthrough. A part is a run of consecutive main-path
 * steps with the same `part` value (no ids, no top-level list). Detour steps
 * belong to the part of the step they branch from. If no step sets `part`,
 * there are no parts. Pure, for the view model and tests.
 */

interface StepLike {
  id: string;
  title: string;
  part?: string;
  detour?: { from: string };
}

export interface Part {
  /** 0-based position among parts. */
  index: number;
  name?: string;
  /** Indices (into the walkthrough's steps) of the part's main-path steps. */
  steps: number[];
}

export interface PartsView {
  parts: { index: number; name?: string; current: boolean; steps: { index: number; title: string; complete: boolean; current: boolean }[] }[];
  /** Part of the current step (a detour shows the part it branches from). */
  current: number;
  count: number;
  /** The current step is the first step of its part (shows the part banner). */
  isPartStart: boolean;
  /** Step indices that start a part (except the first), for gaps between progress pips. */
  boundaries: number[];
}

export function computeParts(steps: StepLike[]): { parts: Part[]; partOf: (stepIndex: number) => number | undefined } {
  if (!steps.some((s) => s.part)) {
    return { parts: [], partOf: () => undefined };
  }
  const parts: Part[] = [];
  const byStep = new Map<number, number>();
  steps.forEach((s, i) => {
    if (s.detour) {
      return;
    }
    const last = parts[parts.length - 1];
    if (last && last.name === s.part) {
      last.steps.push(i);
    } else {
      parts.push({ index: parts.length, name: s.part, steps: [i] });
    }
    byStep.set(i, parts.length - 1);
  });
  const ids = new Map(steps.map((s, i) => [s.id, i]));
  const partOf = (i: number): number | undefined => {
    const s = steps[i];
    if (!s) {
      return undefined;
    }
    if (s.detour) {
      const from = ids.get(s.detour.from);
      return from === undefined ? undefined : byStep.get(from);
    }
    return byStep.get(i);
  };
  return { parts, partOf };
}

export function partsView(steps: StepLike[], currentIndex: number, complete: (stepIndex: number) => boolean): PartsView | undefined {
  const { parts, partOf } = computeParts(steps);
  if (!parts.length) {
    return undefined;
  }
  const current = partOf(currentIndex) ?? 0;
  return {
    parts: parts.map((p) => ({
      index: p.index,
      name: p.name,
      current: p.index === current,
      steps: p.steps.map((i) => ({ index: i, title: steps[i].title, complete: complete(i), current: i === currentIndex })),
    })),
    current,
    count: parts.length,
    isPartStart: !steps[currentIndex]?.detour && parts[current]?.steps[0] === currentIndex,
    boundaries: parts.slice(1).map((p) => p.steps[0]),
  };
}
