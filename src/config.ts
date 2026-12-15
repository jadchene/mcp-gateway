import { validateWebConfig } from "./web-config/options.ts";
import { readFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import type {
  GatewayConfig,
  HttpTransportConfig,
  LoggingConfig,
  ServiceConfig,
  TransportConfig
} from "./types.ts";

const DEFAULT_LOG_MAX_BYTES = 10 * 1024 * 1024;
const MAX_SERVICES = 128;

/**
 * Provides config loading and validation for the gateway service pool definition.
 */
export class ConfigLoader {
  /**
   * Loads, parses, and validates the config file from disk.
   */
  public async load(configPath: string): Promise<GatewayConfig> {
    const absolutePath = resolve(configPath);
    const rawText = await readFile(absolutePath, "utf8");
    const parsed = JSON.parse(rawText) as unknown;
    return validateGatewayConfig(parsed, dirname(absolutePath));
  }
}

/**
 * Validates the top-level config object and normalizes optional fields.
 */
export function validateGatewayConfig(input: unknown, baseDir = process.cwd()): GatewayConfig {
  if (!isRecord(input)) {
    throw new Error("The gateway config must be a JSON object.");
  }

  if (!Array.isArray(input.services)) {
    throw new Error("The 'services' field must be an array.");
  }
  if (input.services.length > MAX_SERVICES) {
    throw new Error(`The 'services' field cannot contain more than ${MAX_SERVICES} entries.`);
  }

  validateWebConfig(input.web);
  const services = input.services.map(validateServiceConfig);
  const seenServiceIds = new Set<string>();

  for (const service of services) {
    if (seenServiceIds.has(service.serviceId)) {
      throw new Error(`Duplicate serviceId '${service.serviceId}' was found in the config.`);
    }
    seenServiceIds.add(service.serviceId);
  }

  return {
    transparentTools: optionalBoolean(input.transparentTools, "transparentTools") ?? false,
    logging: validateLoggingConfig(input.logging, baseDir),
    services: services.filter((service) => service.enable)
  };
}

/**
 * Validates the optional logging config and resolves the log path.
 */
function validateLoggingConfig(input: unknown, baseDir: string): LoggingConfig {
  if (input === undefined) {
    return {
      enable: false,
      path: null,
      maxBytes: DEFAULT_LOG_MAX_BYTES
    };
  }

  if (!isRecord(input)) {
    throw new Error("The 'logging' field must be a JSON object when present.");
  }

  const enable = optionalBoolean(input.enable, "logging.enable") ?? false;
  const path = optionalString(input.path, "logging.path");
  const maxBytes = optionalInteger(input.maxBytes, "logging.maxBytes", 1024, Number.MAX_SAFE_INTEGER)
    ?? DEFAULT_LOG_MAX_BYTES;

  if (!enable) {
    return {
      enable: false,
      path: path ? resolve(baseDir, path) : null,
      maxBytes
    };
  }

  if (!path || path.trim() === "") {
    throw new Error("The 'logging.path' field must be a non-empty string when logging is enabled.");
  }

  return {
    enable: true,
    path: resolve(baseDir, path),
    maxBytes
  };
}

/**
 * Validates one logical service definition.
 */
function validateServiceConfig(input: unknown): ServiceConfig {
  if (!isRecord(input)) {
    throw new Error("Each service must be a JSON object.");
  }

  const serviceId = requireNonEmptyString(input.serviceId, "service.serviceId");
  const enable = optionalBoolean(input.enable, `service '${serviceId}' enable`) ?? true;
  const exclusive = optionalBoolean(input.exclusive, `service '${serviceId}' exclusive`) ?? false;
  const lockIdleTimeoutSeconds = optionalInteger(
    input.lockIdleTimeoutSeconds, `service '${serviceId}' lockIdleTimeoutSeconds`, 1, 86400
  );
  const codexAutoReview = optionalBoolean(input.codexAutoReview, `service '${serviceId}' codexAutoReview`) ?? false;
  const name = requireNonEmptyString(input.name, `service '${serviceId}' name`);
  const webUrl = optionalString(input.webUrl, `service ${serviceId} webUrl`);
  if (webUrl) {
    const parsed = new URL(webUrl);
    if (!["http:", "https:"].includes(parsed.protocol) || parsed.username || parsed.password) throw new Error("webUrl must be an HTTP(S) URL without credentials");
  }
  const description = optionalString(input.description, `service '${serviceId}' description`);
  const callTimeoutMs = optionalInteger(
    input.callTimeoutMs,
    `service '${serviceId}' callTimeoutMs`,
    1,
    24 * 60 * 60 * 1000
  );
  const confirmationRequiredTools = optionalUniqueStringArray(
    input.confirmationRequiredTools,
    `service '${serviceId}' confirmationRequiredTools`
  );
  const disabledTools = optionalUniqueStringArray(
    input.disabledTools,
    `service '${serviceId}' disabledTools`
  );

  return {
    serviceId,
    ...(webUrl === undefined ? {} : { webUrl }),
    enable,
    exclusive,
    ...(lockIdleTimeoutSeconds === undefined ? {} : { lockIdleTimeoutSeconds }),
    codexAutoReview,
    name,
    description,
    transport: validateTransportConfig(serviceId, input.transport),
    ...(callTimeoutMs === undefined ? {} : { callTimeoutMs }),
    ...(confirmationRequiredTools === undefined ? {} : { confirmationRequiredTools }),
    ...(disabledTools === undefined ? {} : { disabledTools })
  };
}

/**
 * Validates the supported transport definition.
 */
function validateTransportConfig(serviceId: string, input: unknown): TransportConfig {
  if (!isRecord(input)) {
    throw new Error(`Service '${serviceId}' transport must be a JSON object.`);
  }

  const type = requireNonEmptyString(input.type, `service '${serviceId}' transport.type`);
  if (type === "http") {
    return validateHttpTransportConfig(serviceId, input);
  }

  if (type !== "stdio") {
    throw new Error(`Service '${serviceId}' uses unsupported transport type '${type}'.`);
  }

  const command = requireNonEmptyString(input.command, `service '${serviceId}' transport.command`);
  const args = optionalStringArray(input.args, `service '${serviceId}' transport.args`);
  const cwd = optionalString(input.cwd, `service '${serviceId}' transport.cwd`);
  const env = optionalStringRecord(input.env, `service '${serviceId}' transport.env`);
  const inheritEnv = optionalBoolean(input.inheritEnv, `service '${serviceId}' transport.inheritEnv`);
  const envAllowlist = optionalUniqueStringArray(
    input.envAllowlist,
    `service '${serviceId}' transport.envAllowlist`
  );
  if (input.protocolMode !== undefined) {
    throw new Error(`Service '${serviceId}' transport.protocolMode is no longer supported; protocol negotiation is automatic.`);
  }
  if (input.framing !== undefined) {
    throw new Error(`Service '${serviceId}' transport.framing is no longer supported; stdio always uses newline-delimited JSON-RPC.`);
  }

  return {
    type: "stdio",
    command,
    args,
    cwd,
    env,
    ...(inheritEnv === undefined ? {} : { inheritEnv }),
    ...(envAllowlist === undefined ? {} : { envAllowlist })
  };
}

/**
 * Validates a downstream Streamable HTTP transport definition.
 */
function validateHttpTransportConfig(serviceId: string, input: Record<string, unknown>): HttpTransportConfig {
  const url = requireNonEmptyString(input.url, `service '${serviceId}' transport.url`);
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      throw new Error("invalid protocol");
    }
  } catch {
    throw new Error(`The 'service ${serviceId} transport.url' field must be a valid http or https URL.`);
  }

  if (input.mode !== undefined) {
    throw new Error(`Service '${serviceId}' transport.mode is no longer supported; HTTP always uses Streamable HTTP.`);
  }
  if (input.protocolMode !== undefined) {
    throw new Error(`Service '${serviceId}' transport.protocolMode is no longer supported; protocol negotiation is automatic.`);
  }

  return {
    type: "http",
    url,
    headers: optionalStringRecord(input.headers, `service '${serviceId}' transport.headers`)
  };
}

/**
 * Checks whether a value is a record-like object.
 */
function isRecord(input: unknown): input is Record<string, unknown> {
  return typeof input === "object" && input !== null && !Array.isArray(input);
}

/**
 * Reads a required non-empty string field.
 */
function requireNonEmptyString(input: unknown, label: string): string {
  if (typeof input !== "string" || input.trim() === "") {
    throw new Error(`The '${label}' field must be a non-empty string.`);
  }
  return input;
}
/**
 * Reads an optional string field.
 */
function optionalString(input: unknown, label: string): string | undefined {
  if (input === undefined) {
    return undefined;
  }
  if (typeof input !== "string") {
    throw new Error(`The '${label}' field must be a string when present.`);
  }
  return input;
}

/**
 * Reads an optional boolean field.
 */
function optionalBoolean(input: unknown, label: string): boolean | undefined {
  if (input === undefined) {
    return undefined;
  }
  if (typeof input !== "boolean") {
    throw new Error(`The '${label}' field must be a boolean when present.`);
  }
  return input;
}

/**
 * Reads an optional string array field.
 */
function optionalStringArray(input: unknown, label: string): string[] | undefined {
  if (input === undefined) {
    return undefined;
  }
  if (!Array.isArray(input) || input.some((item) => typeof item !== "string")) {
    throw new Error(`The '${label}' field must be an array of strings when present.`);
  }
  return input;
}

/**
 * Reads an optional string-to-string object field.
 */
function optionalStringRecord(input: unknown, label: string): Record<string, string> | undefined {
  if (input === undefined) {
    return undefined;
  }
  if (!isRecord(input)) {
    throw new Error(`The '${label}' field must be an object when present.`);
  }

  const entries = Object.entries(input);
  for (const [key, value] of entries) {
    if (typeof value !== "string") {
      throw new Error(`The '${label}.${key}' field must be a string.`);
    }
  }

  return Object.fromEntries(entries) as Record<string, string>;
}

/**
 * Reads an optional bounded integer.
 */
function optionalInteger(input: unknown, label: string, minimum: number, maximum: number): number | undefined {
  if (input === undefined) {
    return undefined;
  }
  if (!Number.isInteger(input) || (input as number) < minimum || (input as number) > maximum) {
    throw new Error(`The '${label}' field must be an integer from ${minimum} to ${maximum}.`);
  }
  return input as number;
}

/**
 * Reads an optional unique array of non-empty strings.
 */
function optionalUniqueStringArray(input: unknown, label: string): string[] | undefined {
  if (input === undefined) {
    return undefined;
  }
  if (
    !Array.isArray(input)
    || input.some((value) => typeof value !== "string" || value.trim() === "")
    || new Set(input).size !== input.length
  ) {
    throw new Error(`The '${label}' field must be an array of unique non-empty strings.`);
  }
  return input;
}
