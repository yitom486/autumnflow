/**
 * Keyboard chord parser (CDP `Input.dispatchKeyEvent`) and native browser shortcut
 * matcher (`webContents.on("before-input-event")`) for AutumnFlow's built-in browser.
 */

export interface CdpKeyDef {
  key: string;
  code: string;
  windowsVirtualKeyCode: number;
  text?: string;
}

export interface ParsedKeyChord {
  key: string;
  code: string;
  windowsVirtualKeyCode: number;
  modifiers: number;
  text?: string;
  commands?: string[];
  /** True when dispatching a standalone printable character with no Ctrl/Alt/Meta modifier. */
  insertOnly?: boolean;
}

/** CDP modifier bitmask: Alt=1, Control=2, Meta=4, Shift=8. */
export const CDP_MODIFIER_ALT = 1;
export const CDP_MODIFIER_CONTROL = 2;
export const CDP_MODIFIER_META = 4;
export const CDP_MODIFIER_SHIFT = 8;

const NAMED_KEYS: Record<string, CdpKeyDef> = {
  Enter: { key: "Enter", code: "Enter", windowsVirtualKeyCode: 13, text: "\r" },
  Return: { key: "Enter", code: "Enter", windowsVirtualKeyCode: 13, text: "\r" },
  Tab: { key: "Tab", code: "Tab", windowsVirtualKeyCode: 9 },
  Escape: { key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 },
  Esc: { key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 },
  Backspace: { key: "Backspace", code: "Backspace", windowsVirtualKeyCode: 8 },
  Delete: { key: "Delete", code: "Delete", windowsVirtualKeyCode: 46 },
  ArrowUp: { key: "ArrowUp", code: "ArrowUp", windowsVirtualKeyCode: 38 },
  ArrowDown: { key: "ArrowDown", code: "ArrowDown", windowsVirtualKeyCode: 40 },
  ArrowLeft: { key: "ArrowLeft", code: "ArrowLeft", windowsVirtualKeyCode: 37 },
  ArrowRight: { key: "ArrowRight", code: "ArrowRight", windowsVirtualKeyCode: 39 },
  Home: { key: "Home", code: "Home", windowsVirtualKeyCode: 36 },
  End: { key: "End", code: "End", windowsVirtualKeyCode: 35 },
  PageUp: { key: "PageUp", code: "PageUp", windowsVirtualKeyCode: 33 },
  PageDown: { key: "PageDown", code: "PageDown", windowsVirtualKeyCode: 34 },
  Space: { key: " ", code: "Space", windowsVirtualKeyCode: 32, text: " " },
  " ": { key: " ", code: "Space", windowsVirtualKeyCode: 32, text: " " },
  F1: { key: "F1", code: "F1", windowsVirtualKeyCode: 112 },
  F2: { key: "F2", code: "F2", windowsVirtualKeyCode: 113 },
  F3: { key: "F3", code: "F3", windowsVirtualKeyCode: 114 },
  F4: { key: "F4", code: "F4", windowsVirtualKeyCode: 115 },
  F5: { key: "F5", code: "F5", windowsVirtualKeyCode: 116 },
  F6: { key: "F6", code: "F6", windowsVirtualKeyCode: 117 },
  F7: { key: "F7", code: "F7", windowsVirtualKeyCode: 118 },
  F8: { key: "F8", code: "F8", windowsVirtualKeyCode: 119 },
  F9: { key: "F9", code: "F9", windowsVirtualKeyCode: 120 },
  F10: { key: "F10", code: "F10", windowsVirtualKeyCode: 121 },
  F11: { key: "F11", code: "F11", windowsVirtualKeyCode: 122 },
  F12: { key: "F12", code: "F12", windowsVirtualKeyCode: 123 },
};

const NAMED_KEYS_LOWER = new Map<string, CdpKeyDef>(
  Object.entries(NAMED_KEYS).map(([k, v]) => [k.toLowerCase(), v]),
);

const PUNCTUATION_CODES: Record<string, { code: string; vk: number }> = {
  "-": { code: "Minus", vk: 189 },
  "=": { code: "Equal", vk: 187 },
  "+": { code: "Equal", vk: 187 },
  "[": { code: "BracketLeft", vk: 219 },
  "]": { code: "BracketRight", vk: 221 },
  "\\": { code: "Backslash", vk: 220 },
  ";": { code: "Semicolon", vk: 186 },
  "'": { code: "Quote", vk: 222 },
  ",": { code: "Comma", vk: 188 },
  ".": { code: "Period", vk: 190 },
  "/": { code: "Slash", vk: 191 },
  "`": { code: "Backquote", vk: 192 },
};

function resolveModifierBit(token: string, isMac: boolean): number | null {
  switch (token.toLowerCase()) {
    case "alt":
    case "option":
      return CDP_MODIFIER_ALT;
    case "control":
    case "ctrl":
      return CDP_MODIFIER_CONTROL;
    case "meta":
    case "cmd":
    case "command":
    case "super":
      return CDP_MODIFIER_META;
    case "shift":
      return CDP_MODIFIER_SHIFT;
    case "mod":
    case "controlormeta":
    case "cmdorctrl":
      return isMac ? CDP_MODIFIER_META : CDP_MODIFIER_CONTROL;
    default:
      return null;
  }
}

/**
 * Parse a single key or modifier chord (e.g. `"Enter"`, `"Control+a"`, `"Shift+Tab"`,
 * `"Meta+Shift+k"`, `"Alt+ArrowLeft"`) into CDP `Input.dispatchKeyEvent` fields.
 */
export function parseKeyChord(
  rawKey: string,
  opts?: { isMac?: boolean },
): ParsedKeyChord | null {
  if (!rawKey) return null;
  if (rawKey === " " || rawKey === "+") {
    const def = rawKey === " " ? NAMED_KEYS.Space! : { key: "+", code: "Equal", windowsVirtualKeyCode: 187, text: "+" };
    return { ...def, modifiers: 0, insertOnly: rawKey === "+" };
  }

  const isMac = opts?.isMac ?? process.platform === "darwin";
  // Split chord on '+' while preserving a trailing literal '+' (e.g. "Control++").
  const tokens: string[] = [];
  let remaining = rawKey.trim();
  while (remaining.length > 0) {
    const idx = remaining.indexOf("+");
    if (idx === -1) {
      tokens.push(remaining);
      break;
    }
    if (idx === 0) {
      // Literal '+' key at end (after stripping previous '+')
      tokens.push("+");
      remaining = remaining.slice(1);
      continue;
    }
    tokens.push(remaining.slice(0, idx).trim());
    remaining = remaining.slice(idx + 1);
  }
  const nonEmpty = tokens.filter((t) => t.length > 0);
  if (nonEmpty.length === 0) return null;

  let modifiers = 0;
  let mainToken = nonEmpty[nonEmpty.length - 1]!;
  for (let i = 0; i < nonEmpty.length - 1; i++) {
    const bit = resolveModifierBit(nonEmpty[i]!, isMac);
    if (bit === null) return null;
    modifiers |= bit;
  }

  const named = NAMED_KEYS[mainToken] ?? NAMED_KEYS_LOWER.get(mainToken.toLowerCase());
  if (named) {
    const hasCommandModifier = (modifiers & (CDP_MODIFIER_CONTROL | CDP_MODIFIER_META | CDP_MODIFIER_ALT)) !== 0;
    return {
      key: named.key,
      code: named.code,
      windowsVirtualKeyCode: named.windowsVirtualKeyCode,
      modifiers,
      ...(named.text && !hasCommandModifier ? { text: named.text } : {}),
    };
  }

  if (mainToken.length === 1) {
    const hasCommandModifier = (modifiers & (CDP_MODIFIER_CONTROL | CDP_MODIFIER_META | CDP_MODIFIER_ALT)) !== 0;
    if (!hasCommandModifier && modifiers === 0) {
      return {
        key: mainToken,
        code: "",
        windowsVirtualKeyCode: mainToken.toUpperCase().charCodeAt(0),
        modifiers: 0,
        text: mainToken,
        insertOnly: true,
      };
    }

    const upper = mainToken.toUpperCase();
    const charCode = upper.charCodeAt(0);
    if (charCode >= 65 && charCode <= 90) {
      const shifted = (modifiers & CDP_MODIFIER_SHIFT) !== 0;
      const key = shifted ? upper : mainToken.toLowerCase();
      const primaryEditMod =
        (modifiers & (CDP_MODIFIER_CONTROL | CDP_MODIFIER_META)) !== 0 &&
        (modifiers & CDP_MODIFIER_ALT) === 0;
      let commands: string[] | undefined;
      if (primaryEditMod) {
        const lowerChar = mainToken.toLowerCase();
        if (lowerChar === "a" && !shifted) commands = ["selectAll"];
        else if (lowerChar === "c" && !shifted) commands = ["copy"];
        else if (lowerChar === "x" && !shifted) commands = ["cut"];
        else if (lowerChar === "v" && !shifted) commands = ["paste"];
        else if (lowerChar === "z" && !shifted) commands = ["undo"];
        else if ((lowerChar === "z" && shifted) || (lowerChar === "y" && !shifted)) {
          commands = ["redo"];
        }
      }
      return {
        key,
        code: `Key${upper}`,
        windowsVirtualKeyCode: charCode,
        modifiers,
        ...(!hasCommandModifier ? { text: key } : {}),
        ...(commands ? { commands } : {}),
      };
    }
    if (charCode >= 48 && charCode <= 57) {
      return {
        key: mainToken,
        code: `Digit${mainToken}`,
        windowsVirtualKeyCode: charCode,
        modifiers,
        ...(!hasCommandModifier ? { text: mainToken } : {}),
      };
    }
    const punct = PUNCTUATION_CODES[mainToken];
    if (punct) {
      return {
        key: mainToken,
        code: punct.code,
        windowsVirtualKeyCode: punct.vk,
        modifiers,
        ...(!hasCommandModifier ? { text: mainToken } : {}),
      };
    }
    return {
      key: mainToken,
      code: "",
      windowsVirtualKeyCode: charCode,
      modifiers,
      ...(!hasCommandModifier ? { text: mainToken } : {}),
    };
  }

  return null;
}

export interface BrowserInputEventLike {
  type: string;
  key: string;
  control: boolean;
  meta: boolean;
  alt: boolean;
  shift: boolean;
}

export type MatchedBrowserShortcut =
  | "focus_url"
  | "find"
  | "new_tab"
  | "close_tab"
  | "reload"
  | "hard_reload"
  | "back"
  | "forward"
  | "zoom_in"
  | "zoom_out"
  | "zoom_reset";

/**
 * Map a `webContents` `before-input-event` keyDown into a native browser shortcut
 * so shortcuts keep working even when OS focus is inside the embedded WebContentsView.
 */
export function matchBrowserShortcut(
  input: BrowserInputEventLike,
  isMac = process.platform === "darwin",
): MatchedBrowserShortcut | null {
  if (input.type !== "keyDown") return null;
  const mod = isMac ? input.meta && !input.control : input.control && !input.meta;
  const key = input.key;
  const lower = key.toLowerCase();

  if (key === "F5") {
    return input.control || input.shift ? "hard_reload" : "reload";
  }

  if (input.alt && !input.control && !input.meta && !input.shift) {
    if (key === "ArrowLeft") return "back";
    if (key === "ArrowRight") return "forward";
  }

  if (isMac && input.meta && !input.control && !input.alt && !input.shift) {
    if (key === "[") return "back";
    if (key === "]") return "forward";
  }

  if (!mod || input.alt) return null;

  if (lower === "l" && !input.shift) return "focus_url";
  if (lower === "f" && !input.shift) return "find";
  if (lower === "t" && !input.shift) return "new_tab";
  if (lower === "w" && !input.shift) return "close_tab";
  if (lower === "r") return input.shift ? "hard_reload" : "reload";
  if (key === "=" || key === "+") return "zoom_in";
  if (key === "-" || key === "_") return "zoom_out";
  if (key === "0" && !input.shift) return "zoom_reset";

  return null;
}

export const BROWSER_ZOOM_STEPS = [0.5, 0.67, 0.75, 0.8, 0.9, 1, 1.1, 1.25, 1.5, 1.75, 2] as const;

export function nextBrowserZoomStep(current: number, direction: "in" | "out"): number {
  const safe = Number.isFinite(current) ? current : 1;
  if (direction === "in") {
    return (
      BROWSER_ZOOM_STEPS.find((step) => step > safe + 0.01) ??
      BROWSER_ZOOM_STEPS[BROWSER_ZOOM_STEPS.length - 1]
    );
  }
  for (let i = BROWSER_ZOOM_STEPS.length - 1; i >= 0; i--) {
    if (BROWSER_ZOOM_STEPS[i]! < safe - 0.01) return BROWSER_ZOOM_STEPS[i]!;
  }
  return BROWSER_ZOOM_STEPS[0];
}
