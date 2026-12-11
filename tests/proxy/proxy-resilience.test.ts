import { describe, it, expect } from "vitest";
import type { ConfigEnv } from "vite";
import viteConfig from "@/../vite.config";
import { resolveRuntimeConfig } from "../../shared/runtime-config";

function loadConfig() {
  const env: ConfigEnv = { command: "serve", mode: "development" };
  return typeof viteConfig === "function"
    ? (viteConfig as unknown as (environment: ConfigEnv) => typeof viteConfig)(env)
    : viteConfig;
}

describe("Vite Proxy Network Resilience Configuration", () => {
  it("configures /api proxy with correct upstream target and options", () => {
    const config = loadConfig();
    const expectedTarget = `http://127.0.0.1:${
      resolveRuntimeConfig(process.env, process.argv, "development").gatewayPort
    }`;
    const proxy = config.server?.proxy?.["/api"];
    if (!proxy || typeof proxy === "string") throw new Error("expected proxy options");

    expect(proxy).toBeDefined();
    expect(proxy.target).toBe(expectedTarget);
    expect(proxy.changeOrigin).toBe(true);
    // ws MUST be false to prevent http-proxy from treating SSE long-polling/streams as WebSocket upgrades
    expect(proxy.ws).toBe(false);
  });

  it("includes a proxy error configure hook to suppress benign ECONNRESET", () => {
    const config = loadConfig();
    const proxy = config.server?.proxy?.["/api"];
    if (!proxy || typeof proxy === "string") throw new Error("expected proxy options");

    expect(typeof proxy.configure).toBe("function");

    // Test the configure error handler
    let registeredErrorHandler: ((err: unknown) => void) | null = null;
    const mockProxyInstance = {
      on: (event: string, handler: unknown) => {
        if (event === "error") {
          registeredErrorHandler = handler as (err: unknown) => void;
        }
      },
    };

    if (!proxy.configure) throw new Error("expected configure hook");
    proxy.configure(mockProxyInstance as never, {} as never);
    expect(registeredErrorHandler).toBeDefined();

    // Call with ECONNRESET - should be absorbed quietly
    expect(() => {
      registeredErrorHandler!({ code: "ECONNRESET", message: "read ECONNRESET" });
    }).not.toThrow();
  });
});
