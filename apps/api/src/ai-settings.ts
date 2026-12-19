import {
  createAiRuntime,
  createDeepSeekProvider,
  type AiModelDefinition,
  type AiService,
} from "@ai-os/ai";
import type { D1DatabaseLike } from "@ai-os/database/d1";
import type { Logger } from "@ai-os/logger";
import {
  AI_SETTINGS_DEFAULT_BASE_URL,
  AI_SETTINGS_DEFAULT_MODELS,
  AI_SETTINGS_PROVIDER_ID,
  aiSettingsBaseUrlSchema,
  aiSettingsModelsSchema,
  type AiSettingsStatus,
  type AiSettingsUpdateRequest,
} from "@ai-os/shared";

const CONFIG_ROW_ID = AI_SETTINGS_PROVIDER_ID;
const ENCRYPTION_VERSION = "v1";
const IV_BYTES = 12;
const AUTH_TAG_BYTES = 16;
const KEY_CONTEXT_PREFIX = "ai-os:ai-provider-config:v1:";
const AAD_PREFIX = "ai-provider-config:v1:";
const MAX_UPDATED_AT = 8_640_000_000_000_000;

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

export type AiSettingsErrorCode = "UNAVAILABLE" | "API_KEY_REQUIRED" | "INVALID_CONFIG";

export class AiSettingsError extends Error {
  readonly code: AiSettingsErrorCode;

  constructor(code: AiSettingsErrorCode, message: string) {
    super(message);
    this.name = "AiSettingsError";
    this.code = code;
  }
}

export interface AiSettingsService {
  getStatus(): Promise<AiSettingsStatus>;
  update(input: AiSettingsUpdateRequest): Promise<AiSettingsStatus>;
  clear(): Promise<AiSettingsStatus>;
  resolveAiService(): Promise<AiService | undefined>;
}

export interface CreateAiSettingsServiceOptions {
  readonly database?: D1DatabaseLike;
  readonly passwordHash?: string;
  readonly logger: Logger;
  readonly fallbackAi?: AiService;
  readonly fetch?: typeof globalThis.fetch;
  readonly now?: () => number;
}

interface ParsedStoredRow {
  readonly encryptedApiKey?: string;
  readonly baseUrl?: string;
  readonly models?: readonly string[];
  readonly updatedAt?: number;
  readonly corrupt: boolean;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function encodeHex(bytes: Uint8Array): string {
  let output = "";
  for (const byte of bytes) {
    output += byte.toString(16).padStart(2, "0");
  }
  return output;
}

function decodeHex(value: string): Uint8Array<ArrayBuffer> | null {
  if (value.length === 0 || value.length % 2 !== 0 || !/^[0-9a-f]+$/i.test(value)) {
    return null;
  }
  const bytes = new Uint8Array(new ArrayBuffer(value.length / 2));
  for (let index = 0; index < bytes.length; index += 1) {
    const byte = Number.parseInt(value.slice(index * 2, index * 2 + 2), 16);
    if (!Number.isFinite(byte)) {
      return null;
    }
    bytes[index] = byte;
  }
  return bytes;
}

async function deriveEncryptionKey(passwordHash: string): Promise<CryptoKey> {
  const digest = await crypto.subtle.digest(
    "SHA-256",
    textEncoder.encode(`${KEY_CONTEXT_PREFIX}${passwordHash}`),
  );
  return crypto.subtle.importKey("raw", digest, { name: "AES-GCM" }, false, ["encrypt", "decrypt"]);
}

async function encryptApiKey(apiKey: string, passwordHash: string): Promise<string> {
  const key = await deriveEncryptionKey(passwordHash);
  const iv = new Uint8Array(IV_BYTES);
  crypto.getRandomValues(iv);
  const ciphertext = await crypto.subtle.encrypt(
    {
      name: "AES-GCM",
      iv,
      additionalData: textEncoder.encode(`${AAD_PREFIX}${CONFIG_ROW_ID}`),
      tagLength: 128,
    },
    key,
    textEncoder.encode(apiKey),
  );
  return `${ENCRYPTION_VERSION}:${encodeHex(iv)}:${encodeHex(new Uint8Array(ciphertext))}`;
}

async function decryptApiKey(encoded: string, passwordHash: string): Promise<string | null> {
  const parts = encoded.split(":");
  if (parts.length !== 3) {
    return null;
  }
  const [version, ivPart, cipherPart] = parts;
  if (version !== ENCRYPTION_VERSION || ivPart === undefined || cipherPart === undefined) {
    return null;
  }
  const iv = decodeHex(ivPart);
  const ciphertext = decodeHex(cipherPart);
  if (
    iv === null ||
    ciphertext === null ||
    iv.length !== IV_BYTES ||
    ciphertext.length < AUTH_TAG_BYTES
  ) {
    return null;
  }
  try {
    const key = await deriveEncryptionKey(passwordHash);
    const plaintext = await crypto.subtle.decrypt(
      {
        name: "AES-GCM",
        iv,
        additionalData: textEncoder.encode(`${AAD_PREFIX}${CONFIG_ROW_ID}`),
        tagLength: 128,
      },
      key,
      ciphertext,
    );
    const decoded = textDecoder.decode(plaintext);
    return decoded.length > 0 ? decoded : null;
  } catch {
    return null;
  }
}

function parseStoredRow(row: unknown): ParsedStoredRow {
  if (!isRecord(row)) {
    return { corrupt: true };
  }
  const encryptedApiKey =
    typeof row.encrypted_api_key === "string" && row.encrypted_api_key.length > 0
      ? row.encrypted_api_key
      : undefined;

  let baseUrl: string | undefined;
  if (typeof row.base_url === "string") {
    const parsed = aiSettingsBaseUrlSchema.safeParse(row.base_url);
    if (parsed.success) {
      baseUrl = parsed.data;
    }
  }

  let models: readonly string[] | undefined;
  if (typeof row.models_json === "string") {
    try {
      const parsed = aiSettingsModelsSchema.safeParse(JSON.parse(row.models_json));
      if (parsed.success) {
        models = parsed.data;
      }
    } catch {
      // Malformed stored JSON is handled as a reconfiguration requirement.
    }
  }

  const updatedAt =
    typeof row.updated_at === "number" &&
    Number.isFinite(row.updated_at) &&
    row.updated_at > 0 &&
    row.updated_at <= MAX_UPDATED_AT
      ? row.updated_at
      : undefined;

  const corrupt =
    encryptedApiKey === undefined ||
    baseUrl === undefined ||
    models === undefined ||
    updatedAt === undefined;
  return {
    ...(encryptedApiKey !== undefined ? { encryptedApiKey } : {}),
    ...(baseUrl !== undefined ? { baseUrl } : {}),
    ...(models !== undefined ? { models } : {}),
    ...(updatedAt !== undefined ? { updatedAt } : {}),
    corrupt,
  };
}

function defaultStatus(): AiSettingsStatus {
  return {
    provider: AI_SETTINGS_PROVIDER_ID,
    configured: false,
    baseUrl: AI_SETTINGS_DEFAULT_BASE_URL,
    models: [...AI_SETTINGS_DEFAULT_MODELS],
    updatedAt: null,
  };
}

function statusFromParsed(
  parsed: ParsedStoredRow,
  configured: boolean,
  needsReconfiguration = false,
): AiSettingsStatus {
  return {
    provider: AI_SETTINGS_PROVIDER_ID,
    configured,
    baseUrl: parsed.baseUrl ?? AI_SETTINGS_DEFAULT_BASE_URL,
    models: parsed.models !== undefined ? [...parsed.models] : [...AI_SETTINGS_DEFAULT_MODELS],
    updatedAt: parsed.updatedAt !== undefined ? new Date(parsed.updatedAt).toISOString() : null,
    ...(needsReconfiguration ? { needsReconfiguration: true } : {}),
  };
}

function toModelDefinitions(modelIds: readonly string[]): AiModelDefinition[] {
  return modelIds.map((id) => ({
    id,
    capabilities: {
      streaming: true,
      systemPrompt: true,
      temperature: true,
      jsonOutput: false,
    },
  }));
}

function createDynamicAiService(options: {
  readonly apiKey: string;
  readonly baseUrl: string;
  readonly models: readonly string[];
  readonly logger: Logger;
  readonly fetch?: typeof globalThis.fetch;
}): AiService {
  const provider = createDeepSeekProvider({
    apiKey: options.apiKey,
    baseUrl: options.baseUrl,
    models: toModelDefinitions(options.models),
    ...(options.fetch !== undefined ? { fetch: options.fetch } : {}),
  });
  const runtime = createAiRuntime({
    providers: [provider],
    configured: true,
    logger: options.logger,
  });
  const stopRuntime = async (): Promise<void> => {
    try {
      await runtime.stop();
    } catch {
      // Cleanup failures must not mask the request outcome.
    }
  };

  return {
    listProviders: () => runtime.service.listProviders(),
    listModels: (providerId) => runtime.service.listModels(providerId),
    async complete(request, callOptions) {
      await runtime.start();
      try {
        return await runtime.service.complete(request, callOptions);
      } finally {
        await stopRuntime();
      }
    },
    stream(request, callOptions) {
      return (async function* () {
        await runtime.start();
        try {
          yield* runtime.service.stream(request, callOptions);
        } finally {
          await stopRuntime();
        }
      })();
    },
  };
}

export function createAiSettingsService(
  options: CreateAiSettingsServiceOptions,
): AiSettingsService {
  const database = options.database;
  const passwordHash =
    options.passwordHash !== undefined && options.passwordHash.length > 0
      ? options.passwordHash
      : undefined;
  const now = options.now ?? (() => Date.now());
  const logger = options.logger;

  function requireDatabase(): D1DatabaseLike {
    if (database === undefined) {
      throw new AiSettingsError("UNAVAILABLE", "AI settings storage is unavailable");
    }
    return database;
  }

  async function readRow(): Promise<unknown> {
    const db = requireDatabase();
    try {
      return await db
        .prepare(
          "SELECT encrypted_api_key, base_url, models_json, updated_at FROM ai_provider_config WHERE id = ?",
        )
        .bind(CONFIG_ROW_ID)
        .first();
    } catch {
      logger.warn(
        { provider: AI_SETTINGS_PROVIDER_ID, operation: "read" },
        "AI settings storage read failed",
      );
      throw new AiSettingsError("UNAVAILABLE", "AI settings storage is unavailable");
    }
  }

  async function decryptStoredKey(encrypted: string): Promise<string | null> {
    if (passwordHash === undefined) {
      return null;
    }
    return decryptApiKey(encrypted, passwordHash);
  }

  async function getStatus(): Promise<AiSettingsStatus> {
    const row = await readRow();
    if (row === null || row === undefined) {
      return defaultStatus();
    }
    const parsed = parseStoredRow(row);
    if (parsed.corrupt || parsed.encryptedApiKey === undefined) {
      logger.warn(
        { provider: AI_SETTINGS_PROVIDER_ID, reason: "stored_config_invalid" },
        "AI settings require reconfiguration",
      );
      return statusFromParsed(parsed, false, true);
    }
    const apiKey = await decryptStoredKey(parsed.encryptedApiKey);
    if (apiKey === null) {
      logger.warn(
        { provider: AI_SETTINGS_PROVIDER_ID, reason: "api_key_decrypt_failed" },
        "AI settings require reconfiguration",
      );
      return statusFromParsed(parsed, false, true);
    }
    return statusFromParsed(parsed, true);
  }

  async function update(input: AiSettingsUpdateRequest): Promise<AiSettingsStatus> {
    const row = await readRow();
    const parsed = row === null || row === undefined ? null : parseStoredRow(row);

    let encryptedApiKey: string;
    if (input.apiKey !== undefined) {
      if (passwordHash === undefined) {
        throw new AiSettingsError("UNAVAILABLE", "AI settings encryption is unavailable");
      }
      try {
        encryptedApiKey = await encryptApiKey(input.apiKey, passwordHash);
      } catch {
        logger.warn(
          { provider: AI_SETTINGS_PROVIDER_ID, operation: "encrypt" },
          "AI settings encryption failed",
        );
        throw new AiSettingsError("UNAVAILABLE", "AI settings encryption is unavailable");
      }
    } else {
      const existingEncrypted =
        parsed !== null && !parsed.corrupt ? parsed.encryptedApiKey : undefined;
      if (existingEncrypted === undefined) {
        throw new AiSettingsError("API_KEY_REQUIRED", "API key is required");
      }
      const existingKey = await decryptStoredKey(existingEncrypted);
      if (existingKey === null) {
        throw new AiSettingsError("API_KEY_REQUIRED", "API key must be re-entered");
      }
      encryptedApiKey = existingEncrypted;
    }

    const baseUrl = input.baseUrl ?? parsed?.baseUrl ?? AI_SETTINGS_DEFAULT_BASE_URL;
    const models = input.models ?? parsed?.models ?? [...AI_SETTINGS_DEFAULT_MODELS];
    const updatedAt = now();
    const db = requireDatabase();
    try {
      await db
        .prepare(
          "INSERT INTO ai_provider_config (id, provider, encrypted_api_key, base_url, models_json, updated_at) VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET provider = excluded.provider, encrypted_api_key = excluded.encrypted_api_key, base_url = excluded.base_url, models_json = excluded.models_json, updated_at = excluded.updated_at",
        )
        .bind(
          CONFIG_ROW_ID,
          AI_SETTINGS_PROVIDER_ID,
          encryptedApiKey,
          baseUrl,
          JSON.stringify(models),
          updatedAt,
        )
        .run();
    } catch {
      logger.warn(
        { provider: AI_SETTINGS_PROVIDER_ID, operation: "write" },
        "AI settings storage write failed",
      );
      throw new AiSettingsError("UNAVAILABLE", "AI settings storage is unavailable");
    }

    return {
      provider: AI_SETTINGS_PROVIDER_ID,
      configured: true,
      baseUrl,
      models: [...models],
      updatedAt: new Date(updatedAt).toISOString(),
    };
  }

  async function clear(): Promise<AiSettingsStatus> {
    const db = requireDatabase();
    try {
      await db.prepare("DELETE FROM ai_provider_config WHERE id = ?").bind(CONFIG_ROW_ID).run();
    } catch {
      logger.warn(
        { provider: AI_SETTINGS_PROVIDER_ID, operation: "delete" },
        "AI settings storage delete failed",
      );
      throw new AiSettingsError("UNAVAILABLE", "AI settings storage is unavailable");
    }
    return defaultStatus();
  }

  async function resolveAiService(): Promise<AiService | undefined> {
    if (database === undefined) {
      return options.fallbackAi;
    }

    let row: unknown;
    try {
      row = await database
        .prepare(
          "SELECT encrypted_api_key, base_url, models_json, updated_at FROM ai_provider_config WHERE id = ?",
        )
        .bind(CONFIG_ROW_ID)
        .first();
    } catch {
      logger.warn(
        { provider: AI_SETTINGS_PROVIDER_ID, operation: "resolve" },
        "AI settings storage read failed; using fallback",
      );
      return options.fallbackAi;
    }
    if (row === null || row === undefined) {
      return options.fallbackAi;
    }

    const parsed = parseStoredRow(row);
    if (
      parsed.corrupt ||
      parsed.encryptedApiKey === undefined ||
      parsed.baseUrl === undefined ||
      parsed.models === undefined
    ) {
      logger.warn(
        { provider: AI_SETTINGS_PROVIDER_ID, reason: "stored_config_invalid" },
        "Stored AI configuration is invalid; using fallback",
      );
      return options.fallbackAi;
    }

    const apiKey = await decryptStoredKey(parsed.encryptedApiKey);
    if (apiKey === null) {
      logger.warn(
        { provider: AI_SETTINGS_PROVIDER_ID, reason: "api_key_decrypt_failed" },
        "Stored AI configuration cannot be decrypted; using fallback",
      );
      return options.fallbackAi;
    }

    try {
      return createDynamicAiService({
        apiKey,
        baseUrl: parsed.baseUrl,
        models: parsed.models,
        logger,
        ...(options.fetch !== undefined ? { fetch: options.fetch } : {}),
      });
    } catch {
      logger.warn(
        { provider: AI_SETTINGS_PROVIDER_ID, reason: "provider_initialization_failed" },
        "Stored AI configuration could not be initialized; using fallback",
      );
      return options.fallbackAi;
    }
  }

  return {
    getStatus,
    update,
    clear,
    resolveAiService,
  };
}
