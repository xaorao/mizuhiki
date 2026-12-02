"use client";
/**
 * A menu button (WAI-ARIA APG "Menu Button"): the behaviour only, so each screen keeps its own look.
 *
 * Opening (click, Enter, Space or Arrow Down) moves focus to the first item, Arrow Up to the last; Arrow keys move
 * through the items and wrap, Home and End jump; Escape closes and puts focus back on the button; Tab closes and
 * moves on; a tap outside closes. Items are taken out of the Tab order (tabIndex -1), as the pattern asks. When there
 * is no room below the button (a fixed tab bar, the end of the page), the menu opens upwards.
 */
import {
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type KeyboardEvent,
  type RefObject,
} from "react";

const ITEMS = '[role="menuitem"]:not(:disabled),[role="menuitemcheckbox"]:not(:disabled)';
/** Room kept free at the bottom of the screen: the phone tab bar and the Preview button sit there. */
const BOTTOM_RESERVE = 96;

export interface MenuState {
  open: boolean;
  /** Close the menu; focus returns to the button unless `focusButton` is false. */
  close: (focusButton?: boolean) => void;
  rootRef: RefObject<HTMLDivElement | null>;
  buttonProps: {
    ref: RefObject<HTMLButtonElement | null>;
    "aria-haspopup": "menu";
    "aria-expanded": boolean;
    "aria-controls": string;
    onClick: () => void;
    onKeyDown: (e: KeyboardEvent<HTMLButtonElement>) => void;
  };
  menuProps: {
    ref: RefObject<HTMLDivElement | null>;
    id: string;
    role: "menu";
    "data-placement": "below" | "above";
    onKeyDown: (e: KeyboardEvent<HTMLDivElement>) => void;
  };
}

export function useMenu(): MenuState {
  const [open, setOpen] = useState(false);
  const [placement, setPlacement] = useState<"below" | "above">("below");
  const rootRef = useRef<HTMLDivElement>(null);
  const buttonRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  // Which item gets focus once the menu is drawn.
  const focusOnOpen = useRef<"first" | "last">("first");
  const id = useId();

  const items = () => [...(menuRef.current?.querySelectorAll<HTMLElement>(ITEMS) ?? [])];
  const close = useCallback((focusButton = true) => {
    setOpen(false);
    if (focusButton) buttonRef.current?.focus();
  }, []);
  const openAt = (which: "first" | "last") => {
    focusOnOpen.current = which;
    setOpen(true);
  };

  // Drawn: place it where it fits, take the items out of the Tab order, and focus the first (or last) one.
  useLayoutEffect(() => {
    if (!open) {
      setPlacement("below");
      return;
    }
    const menu = menuRef.current;
    const button = buttonRef.current;
    if (!menu || !button) return;
    for (const el of menu.querySelectorAll<HTMLElement>('[role^="menuitem"]')) el.tabIndex = -1;
    const b = button.getBoundingClientRect();
    const h = menu.getBoundingClientRect().height;
    const below = innerHeight - BOTTOM_RESERVE - b.bottom;
    if (below < h + 8 && b.top > below) setPlacement("above");
    const list = items();
    (focusOnOpen.current === "last" ? list.at(-1) : list[0])?.focus({ preventScroll: true });
  }, [open]);

  // Once placed, bring the whole menu into view (it may still reach past the edge on a short screen).
  useEffect(() => {
    if (open) menuRef.current?.scrollIntoView({ block: "nearest" });
  }, [open, placement]);

  useEffect(() => {
    if (!open) return;
    const away = (e: PointerEvent) => {
      if (!rootRef.current?.contains(e.target as Node)) setOpen(false);
    };
    // Focus leaving the menu and its button by any route (Tab, a click elsewhere, a screen reader jump) closes it.
    const left = (e: FocusEvent) => {
      const to = e.relatedTarget as Node | null;
      if (to && !rootRef.current?.contains(to)) setOpen(false);
    };
    addEventListener("pointerdown", away);
    const root = rootRef.current;
    root?.addEventListener("focusout", left);
    return () => {
      removeEventListener("pointerdown", away);
      root?.removeEventListener("focusout", left);
    };
  }, [open]);

  const onButtonKey = (e: KeyboardEvent<HTMLButtonElement>) => {
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      openAt(e.key === "ArrowDown" ? "first" : "last");
    } else if (e.key === "Escape" && open) {
      e.preventDefault();
      close();
    }
  };

  const onMenuKey = (e: KeyboardEvent<HTMLDivElement>) => {
    const list = items();
    const at = list.indexOf(document.activeElement as HTMLElement);
    const go = (i: number) => list[(i + list.length) % list.length]?.focus();
    switch (e.key) {
      case "ArrowDown":
        e.preventDefault();
        go(at + 1);
        break;
      case "ArrowUp":
        e.preventDefault();
        go(at < 0 ? -1 : at - 1);
        break;
      case "Home":
        e.preventDefault();
        go(0);
        break;
      case "End":
        e.preventDefault();
        go(-1);
        break;
      case "Escape":
        e.preventDefault();
        e.stopPropagation();
        close();
        break;
      case "Tab":
        // Tab: the browser moves on past the menu (its items are out of the Tab order) and the focus leaving closes
        // it. Shift+Tab goes back to the button, which closes it too.
        if (e.shiftKey) {
          e.preventDefault();
          close();
        }
        break;
    }
  };

  return {
    open,
    close,
    rootRef,
    buttonProps: {
      ref: buttonRef,
      "aria-haspopup": "menu",
      "aria-expanded": open,
      "aria-controls": id,
      onClick: () => (open ? close() : openAt("first")),
      onKeyDown: onButtonKey,
    },
    menuProps: { ref: menuRef, id, role: "menu", "data-placement": placement, onKeyDown: onMenuKey },
  };
}
