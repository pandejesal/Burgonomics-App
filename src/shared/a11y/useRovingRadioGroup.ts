import * as React from "react";

/**
 * Standard APG roving tabindex for a custom radiogroup.
 *
 * Native radio groups are a single Tab stop: Tab enters the group at the
 * checked (or first enabled) option and Arrow keys move selection within it.
 * Custom `[role="radiogroup"]` controls must reproduce that contract, or AT
 * users hear "radio group" and find every option in the Tab order with dead
 * Arrow keys.
 *
 * Contract:
 * - exactly one option per group is in the tab order (`tabIndexFor`);
 * - ArrowRight/ArrowDown move to the next ENABLED option and select it,
 *   ArrowLeft/ArrowUp to the previous, Home/End to the first/last enabled;
 *   navigation wraps around;
 * - focus follows selection (the newly active option is focused);
 * - options carrying a native `disabled` or `aria-disabled="true"` are
 *   skipped by arrow navigation and — unless already selected — are out of
 *   the tab order. The `aria-disabled` (never native `disabled`) pattern for
 *   blocked-but-explained options is preserved: screen-reader browse mode can
 *   still reach the reason, Tab and arrows skip it.
 *
 * Selection itself stays in the caller's state model: the hook only reports
 * which id is active and calls `onSelect` on arrow navigation. Mounting never
 * selects.
 */
export interface RovingRadioOption<TId extends string> {
  id: TId;
  /** Skipped by arrow navigation; when unselected, also out of the tab order. */
  disabled?: boolean;
}

export interface RovingRadioGroup<TId extends string> {
  /** The single option in the tab order: selected, else first enabled, else first. */
  activeId: TId | null;
  tabIndexFor: (id: TId) => 0 | -1;
  /** Attach to the `[role="radiogroup"]` container's `onKeyDown`. */
  handleGroupKeyDown: (event: React.KeyboardEvent<HTMLElement>) => void;
}

const NAVIGATED_KEYS = new Set(["ArrowRight", "ArrowDown", "ArrowLeft", "ArrowUp", "Home", "End"]);

function isArrowNavigable(element: HTMLElement): boolean {
  return !element.hasAttribute("disabled") && element.getAttribute("aria-disabled") !== "true";
}

export function useRovingRadioGroup<TId extends string>(
  options: ReadonlyArray<RovingRadioOption<TId>>,
  selectedId: TId | null,
  onSelect: (id: TId) => void,
): RovingRadioGroup<TId> {
  const selectedIsKnown = selectedId !== null && options.some((option) => option.id === selectedId);
  const firstEnabled = options.find((option) => !option.disabled);
  const activeId: TId | null = selectedIsKnown
    ? (selectedId as TId)
    : (firstEnabled?.id ?? options[0]?.id ?? null);

  // Selection itself stays in the caller's state model: the hook only reports
  // which id is active and calls `onSelect` on arrow navigation. Mounting
  // never selects. The handler is recreated each render so it always closes
  // over the latest `onSelect`; nothing is cached in a ref.
  const handleGroupKeyDown = (event: React.KeyboardEvent<HTMLElement>): void => {
    if (!NAVIGATED_KEYS.has(event.key)) return;
    const group = event.currentTarget;
    const radios = Array.from(group.querySelectorAll<HTMLElement>('[role="radio"]'));
    if (radios.length === 0) return;
    if (!radios.some(isArrowNavigable)) return;

    const target =
      event.target instanceof HTMLElement ? event.target.closest('[role="radio"]') : null;
    const currentIndex = target ? radios.indexOf(target as HTMLElement) : -1;

    const step = (from: number, delta: 1 | -1): HTMLElement => {
      let index = from;
      for (let hops = 0; hops < radios.length; hops += 1) {
        index = (index + delta + radios.length) % radios.length;
        const candidate = radios[index];
        if (candidate && isArrowNavigable(candidate)) return candidate;
      }
      // Unreachable: an enabled option exists (checked above).
      return radios[currentIndex >= 0 ? currentIndex : 0] as HTMLElement;
    };

    let next: HTMLElement;
    switch (event.key) {
      case "ArrowRight":
      case "ArrowDown":
        next = step(currentIndex, 1);
        break;
      case "ArrowLeft":
      case "ArrowUp":
        next = step(currentIndex, -1);
        break;
      case "Home":
        next = radios.find(isArrowNavigable) as HTMLElement;
        break;
      default:
        // End
        next = radios.filter(isArrowNavigable).pop() as HTMLElement;
    }

    event.preventDefault();
    const nextId =
      (next.getAttribute("data-roving-value") as TId | null) ??
      options[radios.indexOf(next)]?.id ??
      null;
    if (nextId !== null) onSelect(nextId);
    next.focus();
  };

  return {
    activeId,
    tabIndexFor: (id: TId): 0 | -1 => (id === activeId ? 0 : -1),
    handleGroupKeyDown,
  };
}
