/**
 * In-page DOM element picker scripts injected via `webContents.executeJavaScript`
 * (zero CDP debugger required). Hovering highlights elements with a floating box + badge;
 * clicking returns selector, text, bounding box, attributes, and key computed styles;
 * pressing Escape or cancelling cleans up all listeners and overlays.
 */

export function buildStartElementPickerScript(): string {
  return `(() => {
    const KEY = "__afElementPickerCleanup";
    if (typeof window[KEY] === "function") {
      try { window[KEY](null); } catch {}
    }

    return new Promise((resolve) => {
      const box = document.createElement("div");
      box.setAttribute("data-af-picker", "box");
      Object.assign(box.style, {
        position: "fixed",
        zIndex: "2147483646",
        pointerEvents: "none",
        border: "2px solid #2563eb",
        background: "rgba(37, 99, 235, 0.12)",
        borderRadius: "3px",
        boxSizing: "border-box",
        transition: "all 40ms ease-out",
        display: "none",
      });

      const tip = document.createElement("div");
      tip.setAttribute("data-af-picker", "tip");
      Object.assign(tip.style, {
        position: "fixed",
        zIndex: "2147483647",
        pointerEvents: "none",
        background: "#0f172a",
        color: "#f8fafc",
        fontFamily: "ui-monospace, SFMono-Regular, Menlo, monospace",
        fontSize: "11px",
        lineHeight: "1.35",
        padding: "3px 7px",
        borderRadius: "4px",
        boxShadow: "0 4px 12px rgba(0,0,0,0.35)",
        whiteSpace: "nowrap",
        maxWidth: "360px",
        overflow: "hidden",
        textOverflow: "ellipsis",
        display: "none",
      });

      const root = document.documentElement || document.body;
      if (!root) {
        resolve(null);
        return;
      }
      root.appendChild(box);
      root.appendChild(tip);

      const cssEscape = (val) => {
        if (typeof CSS !== "undefined" && typeof CSS.escape === "function") return CSS.escape(val);
        return String(val).replace(/[^a-zA-Z0-9_-]/g, "\\\\$&");
      };

      const buildSelector = (el) => {
        if (!(el instanceof Element)) return "";
        if (el.id) {
          const byId = "#" + cssEscape(el.id);
          try { if (document.querySelectorAll(byId).length === 1) return byId; } catch {}
        }
        const testId = el.getAttribute("data-testid");
        if (testId) {
          const byTestId = '[data-testid="' + testId.replace(/"/g, '\\\\"') + '"]';
          try { if (document.querySelectorAll(byTestId).length === 1) return byTestId; } catch {}
        }
        const parts = [];
        let cur = el;
        let depth = 0;
        while (cur && cur.nodeType === 1 && cur !== document.documentElement && depth < 6) {
          let part = cur.tagName.toLowerCase();
          if (cur.id) {
            part = "#" + cssEscape(cur.id);
            parts.unshift(part);
            break;
          }
          const classes = Array.from(cur.classList || [])
            .filter((c) => c && c.length <= 32 && !/[:/\\[\\]]/.test(c))
            .slice(0, 2);
          if (classes.length > 0) {
            part += "." + classes.map(cssEscape).join(".");
          }
          const parent = cur.parentElement;
          if (parent) {
            const sameTag = Array.from(parent.children).filter((c) => c.tagName === cur.tagName);
            if (sameTag.length > 1) {
              part += ":nth-of-type(" + (sameTag.indexOf(cur) + 1) + ")";
            }
          }
          parts.unshift(part);
          const candidate = parts.join(" > ");
          try { if (document.querySelectorAll(candidate).length === 1) return candidate; } catch {}
          cur = cur.parentElement;
          depth += 1;
        }
        return parts.join(" > ");
      };

      let settled = false;
      let hovered = null;
      const prevCursor = root.style.cursor;
      root.style.cursor = "crosshair";

      const cleanup = (result) => {
        if (settled) return;
        settled = true;
        delete window[KEY];
        root.style.cursor = prevCursor;
        window.removeEventListener("mousemove", onMove, true);
        window.removeEventListener("click", onClick, true);
        window.removeEventListener("mousedown", onBlock, true);
        window.removeEventListener("keydown", onKeyDown, true);
        box.remove();
        tip.remove();
        resolve(result);
      };

      const onMove = (e) => {
        const el = document.elementFromPoint(e.clientX, e.clientY);
        if (!el || el === box || el === tip || el.getAttribute("data-af-picker")) return;
        hovered = el;
        const r = el.getBoundingClientRect();
        box.style.display = "block";
        box.style.left = Math.max(0, r.left) + "px";
        box.style.top = Math.max(0, r.top) + "px";
        box.style.width = Math.max(2, r.width) + "px";
        box.style.height = Math.max(2, r.height) + "px";

        const tag = el.tagName.toLowerCase();
        const idPart = el.id ? "#" + el.id : "";
        const clsPart = Array.from(el.classList || []).slice(0, 2).map((c) => "." + c).join("");
        tip.textContent = tag + idPart + clsPart + "  " + Math.round(r.width) + "×" + Math.round(r.height) + "  (点击选取 · Esc 取消)";
        tip.style.display = "block";
        const tipTop = r.top > 28 ? r.top - 26 : Math.min(window.innerHeight - 28, r.bottom + 6);
        tip.style.left = Math.max(6, Math.min(window.innerWidth - 260, r.left)) + "px";
        tip.style.top = Math.max(6, tipTop) + "px";
      };

      const onBlock = (e) => {
        e.preventDefault();
        e.stopPropagation();
      };

      const onClick = (e) => {
        e.preventDefault();
        e.stopPropagation();
        const el = document.elementFromPoint(e.clientX, e.clientY) || hovered;
        if (!el || !(el instanceof Element)) {
          cleanup(null);
          return;
        }
        const r = el.getBoundingClientRect();
        const cs = window.getComputedStyle(el);
        const attrNames = ["id", "class", "role", "aria-label", "data-testid", "name", "type", "href", "placeholder"];
        const attributes = {};
        for (const k of attrNames) {
          const v = el.getAttribute(k);
          if (v) attributes[k] = v.slice(0, 160);
        }
        const styleKeys = ["display", "position", "fontSize", "fontWeight", "color", "backgroundColor", "padding", "margin", "borderRadius", "zIndex"];
        const styles = {};
        for (const k of styleKeys) {
          const v = cs[k];
          if (v && v !== "none" && v !== "normal" && v !== "auto" && v !== "0px" && v !== "rgba(0, 0, 0, 0)") {
            styles[k] = String(v);
          }
        }
        const rawText = (el.innerText || el.textContent || "").replace(/\\s+/g, " ").trim();
        cleanup({
          tag: el.tagName.toLowerCase(),
          selector: buildSelector(el),
          text: rawText.slice(0, 240),
          rect: {
            x: Math.round(r.left),
            y: Math.round(r.top),
            width: Math.round(r.width),
            height: Math.round(r.height),
          },
          styles,
          attributes,
        });
      };

      const onKeyDown = (e) => {
        if (e.key === "Escape") {
          e.preventDefault();
          e.stopPropagation();
          cleanup(null);
        }
      };

      window[KEY] = cleanup;
      window.addEventListener("mousemove", onMove, true);
      window.addEventListener("mousedown", onBlock, true);
      window.addEventListener("click", onClick, true);
      window.addEventListener("keydown", onKeyDown, true);
    });
  })()`;
}

export function buildCancelElementPickerScript(): string {
  return `(() => {
    const fn = window["__afElementPickerCleanup"];
    if (typeof fn === "function") fn(null);
  })()`;
}
