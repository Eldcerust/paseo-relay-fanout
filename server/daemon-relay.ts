import { spawn } from "node:child_process";
import { chmodSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import type { Upstream } from "./config";

const OFFICIAL_RELAY = { endpoint: "relay.paseo.sh:443", useTls: true } as const;

type JsonObject = Record<string, unknown>;

export interface DaemonRelayEnsureInput {
  /** Paseo home directory that holds config.json. */
  home: string;
  /** Where the proxy is actually listening, not the configured listen address. */
  listen: { host: string; port: number };
  /** The proxy's upstream relays, used to pick a sensible public endpoint when none is configured. */
  upstreams: Upstream[];
}

export type DaemonRelayEnsureResult =
  | { status: "unchanged"; path: string; endpoint: string }
  | { status: "updated"; path: string; endpoint: string }
  | { status: "missing"; path: string; endpoint: string }
  | { status: "invalid"; path: string; endpoint: string; error: string }
  | { status: "error"; path: string; endpoint: string; error: string };

function isRecord(value: unknown): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** `host:port`, with IPv6 hosts in brackets, as Paseo's relay endpoint field expects. */
export function relayEndpointForListen(listen: { host: string; port: number }): string {
  const host = listen.host.includes(":") && !listen.host.startsWith("[") ? `[${listen.host}]` : listen.host;
  return `${host}:${listen.port}`;
}

/** The public relay a phone should dial for pairing links; the official one when it is present. */
export function publicRelayFor(upstreams: Upstream[]): { endpoint: string; useTls: boolean } {
  const official = upstreams.find((upstream) => upstream.name === "official") ?? upstreams.find((upstream) => upstream.endpoint === OFFICIAL_RELAY.endpoint);
  const chosen = official ?? upstreams[0];
  return chosen ? { endpoint: chosen.endpoint, useTls: chosen.useTls } : { ...OFFICIAL_RELAY };
}

/**
 * Pure config rewrite. Points `daemon.relay` at the proxy without touching other keys, and leaves
 * an existing `publicEndpoint`/`publicUseTls` alone because they only shape pairing links. When
 * those are absent, fills them from the public upstream so pairing links keep working.
 */
export function applyDaemonRelayConfig(
  raw: unknown,
  input: { endpoint: string; upstreams: Upstream[] },
): { config: JsonObject; changed: boolean } {
  const config: JsonObject = isRecord(raw) ? JSON.parse(JSON.stringify(raw)) : {};
  const before = JSON.stringify(config);
  const daemon: JsonObject = isRecord(config.daemon) ? (config.daemon as JsonObject) : (config.daemon = {});
  const relay: JsonObject = isRecord(daemon.relay) ? (daemon.relay as JsonObject) : (daemon.relay = {});

  relay.enabled = true;
  relay.endpoint = input.endpoint;
  relay.useTls = false;

  const publicRelay = publicRelayFor(input.upstreams);
  if (typeof relay.publicEndpoint !== "string" || relay.publicEndpoint.trim() === "") {
    relay.publicEndpoint = publicRelay.endpoint;
  }
  if (typeof relay.publicUseTls !== "boolean") {
    relay.publicUseTls = publicRelay.useTls;
  }

  return { config, changed: JSON.stringify(config) !== before };
}

/**
 * Make the daemon's config point at the running proxy. Returns `updated` when the caller still
 * needs to restart the daemon so it reads the new endpoint at startup. Never throws: a broken or
 * missing config is reported so the plugin can log it and keep running without the proxy.
 */
export function ensureDaemonRelayConfig(input: DaemonRelayEnsureInput): DaemonRelayEnsureResult {
  const endpoint = relayEndpointForListen(input.listen);
  const configPath = path.join(input.home, "config.json");

  let mode = 0o600;
  let text: string;
  try {
    const info = statSync(configPath);
    mode = info.mode & 0o777;
    text = readFileSync(configPath, "utf8");
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT") return { status: "missing", path: configPath, endpoint };
    return { status: "error", path: configPath, endpoint, error: (error as Error).message };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    return { status: "invalid", path: configPath, endpoint, error: (error as Error).message };
  }
  if (!isRecord(parsed)) {
    return { status: "invalid", path: configPath, endpoint, error: "config root is not an object" };
  }

  const applied = applyDaemonRelayConfig(parsed, { endpoint, upstreams: input.upstreams });
  if (!applied.changed) return { status: "unchanged", path: configPath, endpoint };

  const temporary = `${configPath}.tmp-${process.pid}`;
  try {
    writeFileSync(temporary, JSON.stringify(applied.config, null, 2) + "\n", "utf8");
    chmodSync(temporary, mode);
    renameSync(temporary, configPath);
  } catch (error) {
    try {
      unlinkSync(temporary);
    } catch {
      // The temporary file may not exist; nothing else to clean up.
    }
    return { status: "error", path: configPath, endpoint, error: (error as Error).message };
  }
  return { status: "updated", path: configPath, endpoint };
}

/**
 * Restart the daemon once so it dials the proxy. The command is detached: the worker this plugin
 * runs in is the one being replaced, and the replacement reads the config written above.
 */
export function restartDaemon(
  home: string,
  onError: (message: string) => void,
  spawnImpl: typeof spawn = spawn,
): void {
  const configured = process.env.PASEO_CLI_PATH?.trim();
  const command = configured || (process.platform === "win32" ? "paseo.cmd" : "paseo");
  const useShell = process.platform === "win32";
  let child;
  try {
    child = spawnImpl(command, ["daemon", "restart", "--home", home], {
      detached: true,
      stdio: "ignore",
      shell: useShell,
      env: { ...process.env, PASEO_HOME: home },
    });
  } catch (error) {
    onError((error as Error).message);
    return;
  }
  child.on("error", (error) => onError(error.message));
  child.unref();
}
