/**
 * Shared types, read-only annotations, and bounded GenUI envelope cache for
 * the AutumnFlow built-in `studio-ui` MCP server tool registrars.
 */
import type {
  CallToolResult,
  RegisteredTool,
  ToolAnnotations,
} from "@modelcontextprotocol/server";
import type { z } from "zod";
import type { PresentGenUiSpecEnvelope } from "../../shared/gen-ui";

export type ZodRawShapeCompat = Record<string, z.ZodType>;

export type RegisterStudioToolFn = <Shape extends ZodRawShapeCompat>(
  name: string,
  config: {
    title?: string;
    description?: string;
    inputSchema: Shape;
    annotations?: ToolAnnotations;
    _meta?: Record<string, unknown>;
  },
  cb: (args: z.infer<z.ZodObject<Shape>>) => CallToolResult | Promise<CallToolResult>,
) => RegisteredTool | undefined;

export const STUDIO_READONLY_ANNOTATIONS: ToolAnnotations = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
};

const GEN_UI_CACHE_MAX = 120;
const genUiRegistry = new Map<string, PresentGenUiSpecEnvelope>();

export function cacheGenUiEnvelope(envelope: PresentGenUiSpecEnvelope): void {
  if (genUiRegistry.has(envelope.id)) {
    genUiRegistry.delete(envelope.id);
  }
  genUiRegistry.set(envelope.id, envelope);
  if (genUiRegistry.size > GEN_UI_CACHE_MAX) {
    const oldestKey = genUiRegistry.keys().next().value;
    if (oldestKey !== undefined) genUiRegistry.delete(oldestKey);
  }
}

export function getCachedGenUiEnvelope(id: string): PresentGenUiSpecEnvelope | undefined {
  return genUiRegistry.get(id);
}
