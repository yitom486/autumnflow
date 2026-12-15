import { expect } from "vitest";
import { act } from "react";
import { createRoot } from "react-dom/client";

// Suites may remount a view mid-test. Clean up failed assertions before resetting shared stores.
const mounted = new Set<() => Promise<void>>();

export function createTestRoot() {
  const el = document.createElement("div");
  document.body.appendChild(el);
  const root = createRoot(el);
  const unmount = async () => {
    if (!mounted.delete(unmount)) return;
    try {
      await act(async () => root.unmount());
    } finally {
      el.remove();
    }
  };
  mounted.add(unmount);
  return { el, root, unmount };
}

export async function cleanupTestRoots() {
  for (const unmount of mounted) await unmount();
}

// TanStack Query batches notifications on the next task. Flush React before reading the DOM.
export async function waitForText(el: HTMLElement, text: string) {
  await expect.poll(async () => {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    return el.textContent;
  }).toContain(text);
}
