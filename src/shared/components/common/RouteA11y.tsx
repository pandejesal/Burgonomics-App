import * as React from "react";
import { useLocation } from "@tanstack/react-router";

function resolveFocusTarget(): HTMLElement | null {
  if (typeof document === "undefined") return null;
  // The new page's h1 (usually the TopBar title) outranks the landmark.
  const heading = document.querySelector("h1");
  if (heading instanceof HTMLElement) return heading;
  const main = document.querySelector("main");
  return main instanceof HTMLElement ? main : null;
}

/**
 * RouteA11y — rendered once in the root, never per page.
 *
 * Client-side navigation unmounts the trigger, so focus falls to body and no
 * screen is announced. This owns both halves of the fix: a skip link as the
 * first focusable element, and a route-change effect that moves focus to the
 * new page's h1 (tabindex -1, no scroll jump) or the main landmark when the
 * page has no h1. First mount is skipped: initial focus belongs to the user.
 */
export function RouteA11y() {
  const location = useLocation();
  const pathname = location.pathname;
  const isFirstMount = React.useRef(true);

  React.useEffect(() => {
    if (isFirstMount.current) {
      isFirstMount.current = false;
      return;
    }
    const target = resolveFocusTarget();
    if (!target) return;
    if (target.tagName === "H1" && !target.hasAttribute("tabindex")) {
      target.setAttribute("tabindex", "-1");
    }
    target.focus({ preventScroll: true });
  }, [pathname]);

  const handleSkip = (event: React.MouseEvent<HTMLAnchorElement>) => {
    const main = document.getElementById("main-content");
    if (!main) return;
    event.preventDefault();
    main.focus();
    main.scrollIntoView({ block: "start" });
  };

  return (
    <a
      href="#main-content"
      onClick={handleSkip}
      className="sr-only focus:not-sr-only focus:absolute focus:left-4 focus:top-4 focus:z-[100] focus:rounded-full focus:bg-primary focus:px-5 focus:py-3 focus:font-semibold focus:text-primary-foreground"
    >
      Skip to content
    </a>
  );
}
