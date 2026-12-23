/**
 * Shared runtime interfaces and safe prop-coercion primitives for the
 * AutumnFlow Declarative Generative UI component catalog.
 */
import type React from "react";

export interface GenUiRenderRuntime {
  state: Record<string, unknown>;
  scope: Record<string, unknown>;
  setStateValue: (key: string, value: unknown) => void;
  resetState: () => void;
  submit: (extraPayload?: Record<string, unknown>, buttonLabel?: string) => void;
  renderChild: (id: string, depth: number) => React.ReactNode;
}

export interface GenUiElementRenderArgs {
  id: string;
  type: string;
  props: Record<string, unknown>;
  children: string[];
  depth: number;
  runtime: GenUiRenderRuntime;
}

export function asStr(v: unknown, fallback = ""): string {
  if (typeof v === "string") return v;
  if (typeof v === "number" || typeof v === "boolean") return String(v);
  return fallback;
}

export function asNum(v: unknown, fallback = 0): number {
  if (typeof v === "number" && Number.isFinite(v)) return v;
  if (typeof v === "string" && v.trim() !== "") {
    const n = Number(v);
    if (Number.isFinite(n)) return n;
  }
  return fallback;
}

export function asRecord(v: unknown): Record<string, unknown> | null {
  return v !== null && typeof v === "object" && !Array.isArray(v)
    ? (v as Record<string, unknown>)
    : null;
}

export function asArray(v: unknown): unknown[] {
  return Array.isArray(v) ? v : [];
}

export function gapClass(gap: unknown): string {
  if (typeof gap === "number" && Number.isFinite(gap)) {
    if (gap <= 8) return "gap-2";
    if (gap >= 16) return "gap-4";
    return "gap-3";
  }
  if (gap === "xs" || gap === "sm") return "gap-2";
  if (gap === "lg") return "gap-4";
  return "gap-3";
}

export function badgeVariant(
  tone: unknown,
): "default" | "secondary" | "destructive" | "outline" | "success" | "warning" | "neutral" {
  if (tone === "success" || tone === "good") return "success";
  if (tone === "warning" || tone === "warn") return "warning";
  if (tone === "destructive" || tone === "danger" || tone === "error") return "destructive";
  if (tone === "secondary") return "secondary";
  if (tone === "neutral") return "neutral";
  if (tone === "default" || tone === "primary") return "default";
  return "outline";
}
