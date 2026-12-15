import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  applyDaemonRelayConfig,
  ensureDaemonRelayConfig,
  publicRelayFor,
  relayEndpointForListen,
} from "../server/daemon-relay";
import type { Upstream } from "../server/config";

const OFFICIAL: Upstream[] = [{ name: "official", endpoint: "relay.paseo.sh:443", useTls: true }];
const HOMES: string[] = [];

function homeWithConfig(config?: unknown): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), "relay-fanout-test-"));
  HOMES.push(dir);
  if (config !== undefined) {
    writeFileSync(
      path.join(dir, "config.json"),
      typeof config === "string" ? config : JSON.stringify(config),
      "utf8",
    );
  }
  return dir;
}

afterEach(() => {
  for (const dir of HOMES.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("relayEndpointForListen", () => {
  it("formats IPv4 and hostnames as host:port", () => {
    expect(relayEndpointForListen({ host: "127.0.0.1", port: 7733 })).toBe("127.0.0.1:7733");
    expect(relayEndpointForListen({ host: "localhost", port: 7733 })).toBe("localhost:7733");
  });

  it("brackets IPv6 hosts", () => {
    expect(relayEndpointForListen({ host: "::1", port: 7733 })).toBe("[::1]:7733");
  });
});

describe("publicRelayFor", () => {
  it("prefers the official relay wherever it sits in the list", () => {
    expect(
      publicRelayFor([
        { name: "home", endpoint: "paseo.example.com:443", useTls: true },
        { name: "official", endpoint: "relay.paseo.sh:443", useTls: true },
      ]),
    ).toEqual({ endpoint: "relay.paseo.sh:443", useTls: true });
  });

  it("falls back to the first upstream", () => {
    expect(publicRelayFor([{ name: "home", endpoint: "paseo.example.com:443", useTls: true }])).toEqual({
      endpoint: "paseo.example.com:443",
      useTls: true,
    });
  });
});

describe("applyDaemonRelayConfig", () => {
  it("points the daemon at the proxy and keeps unrelated settings", () => {
    const before = {
      version: 1,
      daemon: {
        listen: "127.0.0.1:6767",
        relay: { enabled: false, endpoint: "relay.paseo.sh:443", useTls: true, requireProtectedSecurity: true },
      },
      pluginsEnabled: true,
    };
    const result = applyDaemonRelayConfig(before, { endpoint: "127.0.0.1:7733", upstreams: OFFICIAL });
    expect(result.changed).toBe(true);
    expect(result.config).toEqual({
      version: 1,
      daemon: {
        listen: "127.0.0.1:6767",
        relay: {
          enabled: true,
          endpoint: "127.0.0.1:7733",
          useTls: false,
          requireProtectedSecurity: true,
          publicEndpoint: "relay.paseo.sh:443",
          publicUseTls: true,
        },
      },
      pluginsEnabled: true,
    });
    // Does not mutate its input.
    expect((before.daemon.relay as { endpoint: string }).endpoint).toBe("relay.paseo.sh:443");
  });

  it("does not overwrite a configured public endpoint", () => {
    const result = applyDaemonRelayConfig(
      {
        daemon: {
          relay: { enabled: true, endpoint: "127.0.0.1:7733", useTls: false, publicEndpoint: "my.relay:443", publicUseTls: true },
        },
      },
      { endpoint: "127.0.0.1:7733", upstreams: OFFICIAL },
    );
    expect(result.changed).toBe(false);
    expect(result.config.daemon).toMatchObject({ relay: { publicEndpoint: "my.relay:443" } });
  });
});

describe("ensureDaemonRelayConfig", () => {
  it("writes the proxy endpoint and reports updated once, then unchanged", () => {
    const home = homeWithConfig({
      version: 1,
      daemon: { relay: { enabled: false, endpoint: "relay.paseo.sh:443", useTls: true } },
    });
    const first = ensureDaemonRelayConfig({ home, listen: { host: "127.0.0.1", port: 7733 }, upstreams: OFFICIAL });
    expect(first.status).toBe("updated");
    expect(first.endpoint).toBe("127.0.0.1:7733");
    const written = JSON.parse(readFileSync(path.join(home, "config.json"), "utf8"));
    expect(written.daemon.relay).toMatchObject({
      enabled: true,
      endpoint: "127.0.0.1:7733",
      useTls: false,
      publicEndpoint: "relay.paseo.sh:443",
      publicUseTls: true,
    });
    expect(statSync(path.join(home, "config.json")).mode & 0o600).toBe(0o600);

    const second = ensureDaemonRelayConfig({ home, listen: { host: "127.0.0.1", port: 7733 }, upstreams: OFFICIAL });
    expect(second.status).toBe("unchanged");
  });

  it("reports a missing config instead of creating one", () => {
    const home = homeWithConfig();
    const result = ensureDaemonRelayConfig({ home, listen: { host: "127.0.0.1", port: 7733 }, upstreams: OFFICIAL });
    expect(result.status).toBe("missing");
  });

  it("reports invalid JSON and non-object roots", () => {
    const invalid = homeWithConfig("{not json");
    expect(
      ensureDaemonRelayConfig({ home: invalid, listen: { host: "127.0.0.1", port: 7733 }, upstreams: OFFICIAL }).status,
    ).toBe("invalid");
    const arrayRoot = homeWithConfig("[]");
    expect(
      ensureDaemonRelayConfig({ home: arrayRoot, listen: { host: "127.0.0.1", port: 7733 }, upstreams: OFFICIAL }).status,
    ).toBe("invalid");
  });
});
