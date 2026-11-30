import { useLayoutEffect, useRef, type RefObject } from "react";
import {
  compareModelRequestRecords,
  type ModelRequestRecordCursor,
} from "@zcode/shared/model-request-records";

const timing: KeyframeAnimationOptions = {
  duration: 200,
  easing: "cubic-bezier(0.2, 0.7, 0.3, 1)",
};
const animatedRows = new WeakMap<HTMLElement, Animation>();

function activeTranslation(element: HTMLElement): number {
  const transform = getComputedStyle(element).transform;
  return transform === "none" ? 0 : new DOMMatrixReadOnly(transform).m42;
}

export function useRequestRecordMotion(
  list: RefObject<HTMLUListElement | null>,
  rows: readonly ModelRequestRecordCursor[],
  following: boolean,
  scope: unknown,
  animateAppend: boolean | undefined,
) {
  const previous = useRef<{
    scope: unknown;
    rows: readonly ModelRequestRecordCursor[];
    following: boolean;
  }>(undefined);
  useLayoutEffect(() => {
    const before = previous.current;
    previous.current = { scope, rows, following };
    if (
      !animateAppend ||
      !following ||
      !before?.following ||
      before.scope !== scope ||
      !list.current ||
      window.matchMedia("(prefers-reduced-motion: reduce)").matches
    )
      return;
    const newest = before.rows[0];
    const added = newest
      ? rows.findIndex((row) => compareModelRequestRecords(row, newest) >= 0)
      : -1;
    if (added === 0 || !rows.length) return;
    const elements = Array.from(list.current.children) as HTMLElement[];
    const newCount = added < 0 ? rows.length : added;
    const first = elements[0];
    if (!first) return;
    const shift = (elements[newCount]?.offsetTop ?? first.offsetTop) - first.offsetTop;
    // 先读完位置再启动动画；第二批到达时从上一段当前偏移续接，不跳到上一段终点。
    const moves = elements
      .slice(newCount)
      .map((element) => [element, activeTranslation(element) - shift] as const);
    for (const [element, from] of moves) {
      animatedRows.get(element)?.cancel();
      animatedRows.set(
        element,
        element.animate(
          [{ transform: `translateY(${from}px)` }, { transform: "translateY(0)" }],
          timing,
        ),
      );
    }
    for (const element of elements.slice(0, newCount)) {
      animatedRows.get(element)?.cancel();
      animatedRows.set(
        element,
        element.animate(
          [
            { opacity: 0, transform: "translateY(-4px)" },
            { opacity: 0.35, offset: 0.38 },
            { opacity: 1, transform: "translateY(0)" },
          ],
          timing,
        ),
      );
    }
  }, [animateAppend, following, list, rows, scope]);
}
