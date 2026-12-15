/**
 * `/api/universal/artifacts/*` — stateless server-side TSX compilation for sandbox previews.
 */
import { Hono } from "hono";
import { json } from "./shared";
import { compileReactArtifactSource } from "../react-artifact-compiler";

export const artifactsRouter = new Hono();

artifactsRouter.post("/compile-react", async (c) => {
  let body: unknown;
  try {
    body = await c.req.json();
  } catch {
    return json({ ok: false, error: "请求体必须是合法 JSON" }, 400);
  }

  const rec =
    body !== null && typeof body === "object" && !Array.isArray(body)
      ? (body as Record<string, unknown>)
      : null;

  try {
    const result = compileReactArtifactSource(rec?.code);
    return json({
      ok: true,
      compiled: result.compiled,
      hasDefaultExport: result.hasDefaultExport,
    });
  } catch (err) {
    return json(
      {
        ok: false,
        error: err instanceof Error ? err.message : String(err),
      },
      400,
    );
  }
});
