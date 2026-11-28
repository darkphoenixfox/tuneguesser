import { markEnter, recentEnter, realPadConnected, inMenuMode, onPadButton, onPadMenuButton, setMenuMode, type PadButtonName } from "./pad";

/**
 * Gamepad navigation of ordinary screens (main screen, create-room page, lobby): the d-pad moves the focus to the nearest
 * control in that direction, A presses it, left/right change a number or a drop-down, LB/RB switch tabs.
 * It stays out of the way while a screen marked `data-pad-game` is shown (rounds, the on-screen keyboard), which use the buttons themselves.
 */
const FOCUSABLE = "button:not(:disabled), a[href], input:not(:disabled), select:not(:disabled), [tabindex]:not([tabindex='-1'])";

function candidates(root: ParentNode = document): HTMLElement[] {
  return [...root.querySelectorAll<HTMLElement>(FOCUSABLE)].filter((el) => {
    const r = el.getBoundingClientRect();
    if (r.width < 4 || r.height < 4) return false;
    const cs = getComputedStyle(el);
    return cs.visibility !== "hidden" && cs.display !== "none";
  });
}

const centre = (el: HTMLElement) => { const r = el.getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2, r }; };

/** Reading-order movement for the TV remote: up/down go to the next row (the field closest horizontally), left/right to the neighbour in the row. */
function rowMove(dir: "up" | "down" | "left" | "right", cur: HTMLElement, all: HTMLElement[]): HTMLElement | undefined {
  const items = all.map((el) => ({ el, c: centre(el) })).sort((a, b) => a.c.y - b.c.y);
  const rows: { y: number; h: number; items: typeof items }[] = [];
  for (const it of items) {
    const row = rows[rows.length - 1];
    if (row && Math.abs(it.c.y - row.y) < Math.min(it.c.r.height, row.h) * 0.5) row.items.push(it);
    else rows.push({ y: it.c.y, h: it.c.r.height, items: [it] });
  }
  rows.forEach((r) => r.items.sort((a, b) => a.c.x - b.c.x));
  const ri = rows.findIndex((r) => r.items.some((i) => i.el === cur));
  if (ri < 0) return undefined;
  const me = rows[ri]!.items.find((i) => i.el === cur)!;
  if (dir === "left" || dir === "right") {
    const line = rows[ri]!.items;
    return line[line.indexOf(me) + (dir === "right" ? 1 : -1)]?.el;
  }
  const target = rows[ri + (dir === "down" ? 1 : -1)];
  if (!target) return undefined;
  return target.items.reduce((a, b) => (Math.abs(b.c.x - me.c.x) < Math.abs(a.c.x - me.c.x) ? b : a)).el;
}

function move(dir: "up" | "down" | "left" | "right", root: ParentNode = document, rows = false) {
  const all = candidates(root);
  const cur = document.activeElement instanceof HTMLElement && all.includes(document.activeElement) ? document.activeElement : undefined;
  if (!cur) {
    // main screen with tabs: left/right/up from nothing go to the tabs (right = the other tab), down to the content
    const tabs = [...document.querySelectorAll<HTMLElement>(".tabs button")].filter((t) => all.includes(t));
    if (tabs.length && dir !== "down") {
      const sel = Math.max(0, tabs.findIndex((t) => t.getAttribute("aria-selected") === "true"));
      focus(tabs[dir === "right" ? Math.min(tabs.length - 1, sel + 1) : dir === "left" ? Math.max(0, sel - 1) : sel]);
      return;
    }
    // the main action first (Quickstart, Start game, ANSWER), never the corner buttons (mute, settings, quit, device, theme)
    const main = all.find((e) => !e.matches(".mute, .micbtn, .gear, .quit, .devbtn, .theme-btn, .tabs button"));
    focus(all.find((e) => e.matches("[data-pad-first]")) ?? main ?? all[0]); // an enabled one: a disabled Start game must not swallow the key
    return;
  }
  if (rows) {
    const next = rowMove(dir, cur, all);
    if (next) return focus(next);
    if (dir === "up" || dir === "down") return;
  }
  const c = centre(cur);
  let best: HTMLElement | undefined;
  let bestScore = Infinity;
  for (const el of all) {
    if (el === cur) continue;
    const o = centre(el);
    const dx = o.x - c.x, dy = o.y - c.y;
    const along = dir === "up" ? -dy : dir === "down" ? dy : dir === "left" ? -dx : dx;
    const across = dir === "up" || dir === "down" ? Math.abs(dx) : Math.abs(dy);
    if (along <= 4) continue;
    const score = along + across * 2.5;
    if (score < bestScore) { bestScore = score; best = el; }
  }
  if (best) focus(best);
}

/** TV remote: a focused field must not pop up the system keyboard (it hides again at the next arrow key). It stays read-only until OK is pressed. */
const isField = (el: unknown): el is HTMLInputElement => el instanceof HTMLInputElement && /^(text|search|email|url|tel|password|number|)$/.test(el.type);
function lockField(el: HTMLInputElement) { if (!el.readOnly) { el.readOnly = true; el.dataset.tgLock = "1"; } }
function unlockField(el: HTMLInputElement) { if (el.dataset.tgLock) { el.readOnly = false; delete el.dataset.tgLock; } }

function focus(el?: HTMLElement) {
  if (!el) return;
  if (tvRemote() && isField(el)) lockField(el);
  el.focus({ preventScroll: true });
  el.scrollIntoView({ block: "center", inline: "nearest" });
}

/** left/right on a number box or drop-down changes its value */
function adjust(el: HTMLElement, dir: 1 | -1): boolean {
  if (tvRemote() && el instanceof HTMLSelectElement) return false; // remote: a drop-down opens with OK; the arrows only move
  if (tvRemote() && el instanceof HTMLInputElement && el.type === "number") { // remote: a neighbour in the same row wins (language drop-down -> settings), the value changes only at the end of the row
    const n = rowMove(dir > 0 ? "right" : "left", el, candidates(document.querySelector(".settings, .confirm, .pairing-overlay") ?? document));
    if (n) { focus(n); return true; }
  }
  if (el instanceof HTMLInputElement && el.type === "number") {
    if (dir > 0) el.stepUp(); else el.stepDown();
    el.dispatchEvent(new Event("input", { bubbles: true }));
    return true;
  }
  if (el instanceof HTMLSelectElement) {
    const i = Math.min(el.options.length - 1, Math.max(0, el.selectedIndex + dir));
    if (i === el.selectedIndex) return true;
    el.selectedIndex = i;
    el.dispatchEvent(new Event("change", { bubbles: true }));
    return true;
  }
  return false;
}

/** The corner buttons (mute, device, settings, quit), left to right. */
const CORNER = ".mute, .micbtn, .devbtn, .gear, .quit, .exit, .skip-top, .icon-btn, .statusbar button"; // the top buttons of a round, incl. pause / skip
const toolbar = () => [...document.querySelectorAll<HTMLElement>(".mute, .micbtn, .devbtn, .gear, .quit")].filter((e) => e.getBoundingClientRect().width > 0).sort((a, b) => a.getBoundingClientRect().left - b.getBoundingClientRect().left);

function enterMenu() {
  const items = toolbar();
  if (!items.length) return false;
  setMenuMode(true);
  focus(items[0]);
  return true;
}
function exitMenu() {
  setMenuMode(false);
  if (document.activeElement instanceof HTMLElement) document.activeElement.blur();
}

/** Buttons while the corner menu is active: left/right between the corner buttons, an open panel is navigated like a menu. */
function onMenuButton(b: PadButtonName, src: "pad" | "key" = "pad"): void {
  if (src === "pad" && !menuActive()) return onButton(b);
  const dlg = document.querySelector<HTMLElement>(".confirm");
  if (dlg) { // a confirmation dialog has the pad (A / B); a remote's d-pad moves between its buttons
    if (src === "pad" && /^(up|down|left|right)$/.test(b) && !realPadConnected() && !dup(b, "pad")) move(b as "up" | "down" | "left" | "right", dlg, true);
    return;
  }
  if (b === "a" && src === "pad" && recentEnter()) return;
  if (dup(b, src)) return;
  document.documentElement.dataset.pad = "1";
  const panel = document.querySelector<HTMLElement>(".settings");
  const el = document.activeElement instanceof HTMLElement ? document.activeElement : undefined;
  if (b === "lb" || b === "select" || b === "b") {
    if (panel) { panel.querySelector<HTMLElement>(".btn.ghost:last-of-type")?.click(); setTimeout(() => focus(toolbar().find((t) => t.matches(".gear, .devbtn")) ?? toolbar()[0]), 50); if (b === "b") return; }
    return exitMenu();
  }
  if (panel) {
    if (b === "up" || b === "down" || b === "left" || b === "right") {
      if ((b === "left" || b === "right") && el && adjust(el, b === "right" ? 1 : -1)) return;
      if (!panel.contains(el ?? null)) return focus(candidates(panel)[0]);
      if (tvRemote()) return move(b, panel, true); // remote: arrows go where they point
      move(b === "left" ? "up" : b === "right" ? "down" : b, panel);
    } else if (b === "a") {
      if (!panel.contains(el ?? null)) return focus(candidates(panel)[0]);
      el?.click();
    }
    return;
  }
  if (tvRemote() && el && (b === "left" || b === "right")) { // remote: along the row the focus is in (pause, skip, settings, quit...)
    const n = rowMove(b, el, candidates());
    if (n) focus(n);
    return;
  }
  const items = toolbar();
  const i = el ? items.indexOf(el) : -1;
  if (b === "left") focus(items[Math.max(0, i - 1)]);
  else if (b === "right") focus(items[Math.min(items.length - 1, i + 1)]);
  else if (b === "down" || b === "up") exitMenu(); // the remote has no B/LB: up/down leave the corner buttons
  else if (b === "a" && el) {
    el.click();
    setTimeout(() => { const pn = document.querySelector<HTMLElement>(".settings"); if (pn) focus(candidates(pn)[0]); else if (!document.querySelector(".confirm")) exitMenu(); }, 120); // a panel opened: go into it; otherwise (mute, quit) back to the game
  }
}

function onButton(b: PadButtonName): void {
  if (tvRemote() && menuActive()) return onMenuButton(b); // a panel is open: the pad belongs to it
  document.documentElement.dataset.pad = "1"; // shows the focus ring
  const inGame = !!document.querySelector("[data-pad-game]");
  const hasTabs = !!document.querySelector(".tabs");
  // the corner menu: LB in a game or a screen without tabs, Select on menu screens
  if ((b === "lb" && (inGame || !hasTabs)) || (b === "select" && !inGame)) { if (enterMenu()) return; }
  if (inGame) {
    // a TV remote that registers as a gamepad has no LB: up leaves the round's controls for the corner buttons
    if (b === "up" && !realPadConnected() && !dup(b, "pad")) gameUp();
    return;
  }
  if (b === "a" && recentEnter()) return;
  if (dup(b, "pad")) return;
  const el = document.activeElement instanceof HTMLElement ? document.activeElement : undefined;
  if (b === "y") {
    // Y = Quickstart wherever it is on the page
    const q = document.querySelector<HTMLButtonElement>("[data-pad-quick]");
    if (q && !q.disabled) q.click();
  } else if (b === "up" || b === "down") move(b, document, tvRemote());
  else if (b === "left" || b === "right") {
    if (el && adjust(el, b === "right" ? 1 : -1)) return;
    move(b, document, tvRemote());
  } else if (b === "a") {
    if (!el || el === document.body) return move("down");
    if (el instanceof HTMLInputElement && /^(text|search|)$/.test(el.type)) window.dispatchEvent(new CustomEvent("tg-pad-text", { detail: el }));
    else if (el instanceof HTMLSelectElement) (el as any).showPicker?.();
    else el.click();
  } else if (b === "lb" || b === "rb") {
    const tabs = [...document.querySelectorAll<HTMLElement>(".tabs button")];
    const i = tabs.findIndex((t) => t.getAttribute("aria-selected") === "true");
    const next = tabs[i + (b === "rb" ? 1 : -1)];
    if (next) { next.click(); setTimeout(() => focus(document.querySelector<HTMLElement>("[data-pad-first]") ?? undefined), 50); }
  }
}

/**
 * An Android TV remote or controller can arrive as gamepad buttons AND as keys (arrows, Enter): one press, two events.
 * Whichever source acts first wins; the same press from the other source within a moment is dropped. (Events that did nothing do not count.)
 */
const actedAt = new Map<string, number>();
function dup(name: string, src: "pad" | "key"): boolean {
  const now = performance.now();
  const prev = actedAt.get(name + (src === "pad" ? "key" : "pad")) ?? -1e9;
  if (now - prev < 150) return true;
  actedAt.set(name + src, now);
  return false;
}

/** In a round the remote has no LB: up from the top of the screen (or from nothing) goes to the corner buttons (Settings...). */
function gameUp(): boolean {
  const before = document.activeElement;
  const none = !(before instanceof HTMLElement) || before === document.body || !candidates().includes(before);
  if (none) return enterMenu();
  move("up", document, true);
  if (document.activeElement === before) return enterMenu();
  if (document.activeElement instanceof HTMLElement && document.activeElement.matches(CORNER)) setMenuMode(true); // landed on a corner button: its keys are the menu's
  return true;
}

/**
 * Is the corner menu in charge? Yes while its settings panel or a dialog is open, or the focus sits on a top button. A panel opened with OK from an
 * ordinary focus never turned the mode on, and a closed one left it on: this keeps the mode in step with what is on screen.
 */
function menuActive(): boolean {
  const open = !!document.querySelector(".settings, .confirm");
  if (!inMenuMode()) {
    if (!open) return false;
    setMenuMode(true);
    return true;
  }
  if (open) return true;
  const f = document.activeElement;
  if (f instanceof HTMLElement && f.matches(CORNER)) return true;
  setMenuMode(false); // everything the menu opened is closed and the focus is back in the page
  return false;
}

/** A TV remote (Android TV / Nvidia Shield: the app, or a TV browser) sends arrow keys and Enter: use them like the d-pad and A. */
const tvRemote = () =>
  typeof window !== "undefined" && (!!(window as unknown as { TuneGuesserApp?: unknown }).TuneGuesserApp || /\b(TV|AFT\w*|SHIELD)\b/i.test(navigator.userAgent));

const KEY_DIR: Record<string, "up" | "down" | "left" | "right"> = { ArrowUp: "up", ArrowDown: "down", ArrowLeft: "left", ArrowRight: "right" };

function onKey(e: KeyboardEvent) {
  const dir = KEY_DIR[e.key];
  if (!dir || e.altKey || e.ctrlKey || e.metaKey || !tvRemote()) return;
  const t = e.target instanceof HTMLElement ? e.target : undefined;
  const typing = t instanceof HTMLTextAreaElement || (t instanceof HTMLInputElement && !t.dataset.tgLock && /^(text|search|email|url|tel|password|)$/.test(t.type));
  if (typing && (dir === "left" || dir === "right")) return; // moves the text cursor (only while editing: a locked field is just a stop on the way)
  e.preventDefault(); // up/down must not change a number box or a drop-down: they move the focus
  e.stopPropagation();
  document.documentElement.dataset.pad = "1"; // shows the focus ring
  if (dup(dir, "key")) return; // the same press already came as a gamepad button
  const dlg = document.querySelector<HTMLElement>(".confirm, .pairing-overlay");
  if (dlg) return move(dir, dlg, true); // a dialog: arrows move between its buttons
  if (menuActive()) return onMenuButton(dir, "key"); // the corner menu is active: arrows move along it
  if (dir === "up" && document.querySelector("[data-pad-game]") && gameUp()) return;
  if (t && (dir === "left" || dir === "right") && adjust(t, dir === "right" ? 1 : -1)) return;
  if (t && (dir === "left" || dir === "right") && t.parentElement?.matches(".seg")) {
    // a row of option buttons (Rounds | Score ...): left/right step through the row, then leave it
    const sib = (dir === "right" ? t.nextElementSibling : t.previousElementSibling) as HTMLElement | null;
    if (sib instanceof HTMLButtonElement && !sib.disabled) { focus(sib); return; }
  }
  move(dir, document.querySelector(".confirm, .pairing-overlay") ?? document, true);
}

/** OK on a locked field: unlock it and open the keyboard; leaving the field locks it again. */
function onEnter(e: KeyboardEvent) {
  if (e.key === "Enter") markEnter();
  if (e.key === "Enter" && tvRemote() && menuActive() && !document.querySelector(".confirm, .pairing-overlay") && !e.repeat && !(e.target instanceof HTMLSelectElement) && !isField(e.target)) { // the corner menu is active: OK = A
    e.preventDefault();
    e.stopPropagation();
    onMenuButton("a", "key");
    return;
  }
  if (e.key !== "Enter" || !tvRemote() || !isField(e.target) || !e.target.dataset.tgLock) return;
  const el = e.target;
  e.preventDefault();
  e.stopPropagation();
  unlockField(el);
  el.blur();
  el.focus();
  el.addEventListener("blur", () => lockField(el), { once: true });
}

let started = false;
export function startPadNav() {
  if (started || typeof window === "undefined") return;
  started = true;
  onPadButton(onButton);
  onPadMenuButton(onMenuButton);
  window.addEventListener("keydown", onEnter, true);
  window.addEventListener("keydown", onKey, true); // capture: before inputs and drop-downs act on the arrows
  const off = () => { delete document.documentElement.dataset.pad; };
  window.addEventListener("pointerdown", off);
}
