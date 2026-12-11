// @vitest-environment node
import { describe, it, expect } from "vitest";
import { createServer } from "node:http";
import {
  assertPortAvailable,
  resolveAvailablePort,
  PortUnavailableError,
} from "../../server/port-availability";

describe("gateway port", () => {
  it("keeps the first port when its injected probe succeeds", async () => {
    const probed: number[] = [];
    const port = await resolveAvailablePort(25015, {
      probe: async (candidate) => {
        probed.push(candidate);
      },
    });

    expect(port).toBe(25015);
    expect(probed).toEqual([25015]);
  });

  it("skips ports occupied by a Windows temporary outbound connection", async () => {
    const probed: number[] = [];
    const port = await resolveAvailablePort(25015, {
      probe: async (candidate, host) => {
        probed.push(candidate);
        expect(host).toBe("127.0.0.1");
        if (candidate < 25017) {
          throw new PortUnavailableError(
            "被临时端口占用",
            "EACCES",
            candidate,
            host,
          );
        }
      },
    });

    expect(port).toBe(25017);
    expect(probed).toEqual([25015, 25016, 25017]);
  });

  it("does not move on when another process is really listening", async () => {
    const probed: number[] = [];
    const error = new PortUnavailableError(
      "端口已被占用",
      "EADDRINUSE",
      25015,
      "127.0.0.1",
    );

    await expect(
      resolveAvailablePort(25015, {
        probe: async (candidate) => {
          probed.push(candidate);
          throw error;
        },
      }),
    ).rejects.toBe(error);
    expect(probed).toEqual([25015]);
  });

  it("propagates unexpected probe failures without searching another port", async () => {
    const probed: number[] = [];
    const error = new Error("probe exploded");

    await expect(
      resolveAvailablePort(25015, {
        probe: async (candidate) => {
          probed.push(candidate);
          throw error;
        },
      }),
    ).rejects.toBe(error);
    expect(probed).toEqual([25015]);
  });

  it("stops after the configured attempts and rethrows the last EACCES", async () => {
    const probed: number[] = [];
    const failures = new Map<number, PortUnavailableError>();
    for (const port of [25015, 25016, 25017]) {
      failures.set(
        port,
        new PortUnavailableError("被临时端口占用", "EACCES", port, "127.0.0.1"),
      );
    }

    await expect(
      resolveAvailablePort(25015, {
        attempts: 3,
        probe: async (candidate) => {
          probed.push(candidate);
          throw failures.get(candidate)!;
        },
      }),
    ).rejects.toBe(failures.get(25017));
    expect(probed).toEqual([25015, 25016, 25017]);
  });

  it("checks the real listener lifecycle without racing another process for a port", async () => {
    const holder = createServer((_request, response) => response.end("still running"));
    await new Promise<void>((resolve) => holder.listen(0, "127.0.0.1", resolve));
    const { port } = holder.address() as { port: number };
    try {
      await expect(assertPortAvailable(port)).rejects.toMatchObject({
        name: "PortUnavailableError",
        code: "EADDRINUSE",
        port,
        host: "127.0.0.1",
      });
      expect(await (await fetch(`http://127.0.0.1:${port}`)).text()).toBe("still running");
    } finally {
      await new Promise<void>((resolve, reject) =>
        holder.close((error) => (error ? reject(error) : resolve())),
      );
    }
  });

  it("accepts an OS-assigned ephemeral port", async () => {
    await expect(assertPortAvailable(0)).resolves.toBeUndefined();
  });
});
