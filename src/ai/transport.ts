import { isRecord } from "../utils/isRecord";

export type GeminiModelId = "gemini-helium" | "gemini-3.5-flash-lite";

export const DEFAULT_GEMINI_MODEL: GeminiModelId = "gemini-helium";

export type GeminiThinkingLevel = "minimal" | "low";

export interface GeminiModelConfig {
  readonly id: GeminiModelId;
  readonly label: string;
  readonly description: string;
  readonly thinkingLevel: GeminiThinkingLevel;
  readonly freeTierGa: true;
}

export const GEMINI_MODEL_CONFIGS: Readonly<Record<GeminiModelId, GeminiModelConfig>> = {
  "gemini-helium": {
    id: "gemini-helium",
    label: "Gemini Helium",
    description: "Balanced reasoning model for multi-step planning and workspace edits.",
    thinkingLevel: "low",
    freeTierGa: true,
  },
  "gemini-3.5-flash-lite": {
    id: "gemini-3.5-flash-lite",
    label: "Gemini 3.5 Flash-Lite",
    description: "Fast, lightweight model optimized for low-latency task assistance.",
    thinkingLevel: "minimal",
    freeTierGa: true,
  },
};

export function isGeminiModelId(value: unknown): value is GeminiModelId {
  return value === "gemini-helium" || value === "gemini-3.5-flash-lite";
}

export type AgentStep =
  | {
      readonly type: "user_input";
      readonly text: string;
    }
  | {
      readonly type: "model_text";
      readonly text: string;
    }
  | {
      readonly type: "thought";
      readonly signature?: string;
      readonly summary?: string;
      readonly raw?: unknown;
    }
  | {
      readonly type: "function_call";
      readonly id: string;
      readonly name: string;
      readonly arguments: Record<string, unknown>;
    }
  | {
      readonly type: "function_result";
      readonly callId: string;
      readonly name: string;
      readonly result: string;
      readonly isError?: boolean;
    };

export interface AgentFunctionCall {
  readonly id: string;
  readonly name: string;
  readonly arguments: Record<string, unknown>;
}

export interface AgentToolDeclaration {
  readonly name: string;
  readonly description: string;
  readonly parameters: Record<string, unknown>;
}

export interface AgentUsage {
  readonly inputTokens?: number;
  readonly outputTokens?: number;
  readonly thoughtTokens?: number;
  readonly totalTokens?: number;
}

export interface AgentTransportRequest {
  readonly apiKey: string;
  readonly model: GeminiModelId;
  readonly systemInstruction: string;
  readonly steps: readonly AgentStep[];
  readonly tools: readonly AgentToolDeclaration[];
  readonly signal?: AbortSignal;
  readonly timeoutMs?: number;
  readonly onTextDelta?: (delta: string) => void;
}

export interface AgentTransportResponse {
  readonly steps: readonly AgentStep[];
  readonly outputText: string;
  readonly functionCalls: readonly AgentFunctionCall[];
  readonly usage?: AgentUsage;
}

export interface AgentTransport {
  createTurn(request: AgentTransportRequest): Promise<AgentTransportResponse>;
}

export type AgentErrorCode =
  | "INVALID_API_KEY"
  | "PERMISSION_DENIED"
  | "RATE_LIMITED"
  | "ABORTED"
  | "TIMEOUT"
  | "OFFLINE"
  | "NETWORK_ERROR"
  | "SERVER_ERROR"
  | "BAD_REQUEST"
  | "INVALID_RESPONSE";

export interface TransportErrorContext {
  readonly userAborted: boolean;
  readonly timedOut: boolean;
  readonly isOnline: boolean;
  readonly apiKey?: string;
}

export interface AgentTransportErrorOptions {
  readonly status?: number;
  readonly retryable: boolean;
  readonly cause?: unknown;
}

const GOOGLE_API_KEY_PATTERN = /AIza[0-9A-Za-z_-]{20,}/g;
const QUERY_KEY_PATTERN = /([?&]key=)[^&\s]+/gi;
const REDACTED_TOKEN = "[REDACTED]";

/**
 * Scrubs any known API key value or Google API key pattern from an error message
 * so secrets are never surfaced in UI logs or serialized diagnostics.
 */
export function redactApiKeys(message: string, apiKey?: string): string {
  let sanitized = message;
  const trimmedKey = apiKey?.trim();
  if (trimmedKey && trimmedKey.length > 0) {
    sanitized = sanitized.split(trimmedKey).join(REDACTED_TOKEN);
  }
  sanitized = sanitized.replace(GOOGLE_API_KEY_PATTERN, REDACTED_TOKEN);
  sanitized = sanitized.replace(QUERY_KEY_PATTERN, `$1${REDACTED_TOKEN}`);
  return sanitized;
}

export class AgentTransportError extends Error {
  readonly code: AgentErrorCode;
  readonly status?: number;
  readonly retryable: boolean;

  constructor(code: AgentErrorCode, message: string, options: AgentTransportErrorOptions) {
    super(redactApiKeys(message));
    this.name = "AgentTransportError";
    this.code = code;
    this.status = options.status;
    this.retryable = options.retryable;
    if (options.cause !== undefined) {
      this.cause = options.cause;
    }
  }
}

function readFiniteNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function readNonEmptyString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim().length > 0 ? value : undefined;
}

function extractStatus(error: unknown): number | undefined {
  if (!isRecord(error)) {
    return undefined;
  }

  const direct =
    readFiniteNumber(error.status) ??
    readFiniteNumber(error.statusCode) ??
    readFiniteNumber(error.code);
  if (direct !== undefined) {
    return direct;
  }

  if (isRecord(error.response)) {
    const responseStatus = readFiniteNumber(error.response.status);
    if (responseStatus !== undefined) {
      return responseStatus;
    }
  }

  if (isRecord(error.error)) {
    const nested =
      readFiniteNumber(error.error.status) ??
      readFiniteNumber(error.error.statusCode) ??
      readFiniteNumber(error.error.code);
    if (nested !== undefined) {
      return nested;
    }
  }

  return undefined;
}

function extractErrorName(error: unknown): string | undefined {
  if (error instanceof Error) {
    return error.name;
  }
  if (isRecord(error)) {
    return readNonEmptyString(error.name);
  }
  return undefined;
}

function extractErrorCodeString(error: unknown): string | undefined {
  if (!isRecord(error)) {
    return undefined;
  }

  const direct = readNonEmptyString(error.code);
  if (direct !== undefined) {
    return direct;
  }

  if (isRecord(error.error)) {
    return readNonEmptyString(error.error.code) ?? readNonEmptyString(error.error.status);
  }

  return readNonEmptyString(error.status);
}

function extractErrorMessage(error: unknown, fallback: string): string {
  if (typeof error === "string" && error.trim().length > 0) {
    return error;
  }
  if (error instanceof Error && error.message.trim().length > 0) {
    return error.message;
  }
  if (isRecord(error)) {
    const direct = readNonEmptyString(error.message);
    if (direct !== undefined) {
      return direct;
    }
    if (isRecord(error.error)) {
      const nested = readNonEmptyString(error.error.message);
      if (nested !== undefined) {
        return nested;
      }
    }
  }
  return fallback;
}

function classifyByHttpStatus(status: number, message: string): AgentTransportError | undefined {
  if (status === 401) {
    return new AgentTransportError("INVALID_API_KEY", message, {
      status,
      retryable: false,
    });
  }
  if (status === 403) {
    return new AgentTransportError("PERMISSION_DENIED", message, {
      status,
      retryable: false,
    });
  }
  if (status === 429) {
    return new AgentTransportError("RATE_LIMITED", message, {
      status,
      retryable: true,
    });
  }
  if (status >= 500) {
    return new AgentTransportError("SERVER_ERROR", message, {
      status,
      retryable: true,
    });
  }
  if (status >= 400 && status < 500) {
    return new AgentTransportError("BAD_REQUEST", message, {
      status,
      retryable: false,
    });
  }
  return undefined;
}

function classifyByStringCode(rawCode: string, message: string): AgentTransportError | undefined {
  const normalized = rawCode.trim().toLowerCase();
  if (
    normalized === "unauthenticated" ||
    normalized === "invalid_api_key" ||
    normalized === "api_key_invalid"
  ) {
    return new AgentTransportError("INVALID_API_KEY", message, {
      status: 401,
      retryable: false,
    });
  }
  if (normalized === "permission_denied" || normalized === "forbidden") {
    return new AgentTransportError("PERMISSION_DENIED", message, {
      status: 403,
      retryable: false,
    });
  }
  if (
    normalized === "resource_exhausted" ||
    normalized === "rate_limit_exceeded" ||
    normalized === "rate_limited"
  ) {
    return new AgentTransportError("RATE_LIMITED", message, {
      status: 429,
      retryable: true,
    });
  }
  if (normalized === "invalid_argument" || normalized === "bad_request") {
    return new AgentTransportError("BAD_REQUEST", message, {
      status: 400,
      retryable: false,
    });
  }
  if (normalized === "deadline_exceeded" || normalized === "timeout") {
    return new AgentTransportError("TIMEOUT", message, {
      retryable: true,
    });
  }
  if (normalized === "internal" || normalized === "unavailable" || normalized === "server_error") {
    return new AgentTransportError("SERVER_ERROR", message, {
      retryable: true,
    });
  }
  return undefined;
}

/**
 * Classifies an unknown transport error using structural inspection only (no `instanceof` checks
 * against unexported SDK classes). Always redacts API keys from the resulting error message.
 */
export function classifyTransportError(
  error: unknown,
  context: TransportErrorContext,
): AgentTransportError {
  if (context.userAborted) {
    return new AgentTransportError("ABORTED", "Request was aborted.", {
      retryable: false,
    });
  }

  if (context.timedOut) {
    return new AgentTransportError("TIMEOUT", "Request timed out.", {
      retryable: true,
    });
  }

  if (error instanceof AgentTransportError) {
    const scrubbed = redactApiKeys(error.message, context.apiKey);
    if (scrubbed === error.message) {
      return error;
    }
    return new AgentTransportError(error.code, scrubbed, {
      status: error.status,
      retryable: error.retryable,
    });
  }

  const message = redactApiKeys(
    extractErrorMessage(error, "Unexpected AI transport error."),
    context.apiKey,
  );

  const status = extractStatus(error);
  if (status !== undefined) {
    const mapped = classifyByHttpStatus(status, message);
    if (mapped) {
      return mapped;
    }
  }

  const stringCode = extractErrorCodeString(error);
  if (stringCode !== undefined) {
    const mapped = classifyByStringCode(stringCode, message);
    if (mapped) {
      return mapped;
    }
  }

  const name = extractErrorName(error);
  if (name === "TimeoutError" || name === "RequestTimeoutError") {
    return new AgentTransportError("TIMEOUT", message, {
      retryable: true,
    });
  }
  if (name === "AbortError" || name === "RequestAbortedError") {
    return new AgentTransportError("ABORTED", "Request was aborted.", {
      retryable: false,
    });
  }

  if (!context.isOnline) {
    return new AgentTransportError("OFFLINE", "You appear to be offline.", {
      retryable: true,
    });
  }

  return new AgentTransportError("NETWORK_ERROR", message, {
    retryable: true,
  });
}
