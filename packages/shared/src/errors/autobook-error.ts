import type { LogStage } from '../types/domain.js';

export interface AutoBookErrorOptions {
  code: string;
  stage: LogStage;
  source: string;
  message: string;
  url?: string | null;
  selector?: string | null;
  cause?: unknown;
}

export class AutoBookError extends Error {
  readonly code: string;
  readonly stage: LogStage;
  readonly source: string;
  readonly url: string | null;
  readonly selector: string | null;

  constructor(options: AutoBookErrorOptions) {
    const causeMsg =
      options.cause instanceof Error
        ? options.cause.message
        : options.cause !== undefined
          ? String(options.cause)
          : null;
    const fullMessage = causeMsg && !options.message.includes(causeMsg)
      ? `${options.message} — ${causeMsg}`
      : options.message;
    super(fullMessage);
    this.name = 'AutoBookError';
    this.code = options.code;
    this.stage = options.stage;
    this.source = options.source;
    this.url = options.url ?? null;
    this.selector = options.selector ?? null;
    if (options.cause instanceof Error && options.cause.stack) {
      this.stack = `${this.stack ?? ''}\nCaused by: ${options.cause.stack}`;
    }
  }
}

export interface ExtractedErrorMeta {
  code: string;
  stage: LogStage;
  source: string;
  message: string;
  url: string | null;
  selector: string | null;
  stack: string | null;
}

export function extractErrorMeta(
  err: unknown,
  fallback: { code: string; stage: LogStage; source: string; url?: string | null; selector?: string | null }
): ExtractedErrorMeta {
  if (err instanceof AutoBookError) {
    return {
      code: err.code,
      stage: err.stage,
      source: err.source,
      message: err.message,
      url: err.url ?? fallback.url ?? null,
      selector: err.selector ?? fallback.selector ?? null,
      stack: err.stack ? err.stack.split('\n').slice(0, 8).join('\n') : null,
    };
  }
  if (err instanceof Error) {
    return {
      code: fallback.code,
      stage: fallback.stage,
      source: fallback.source,
      message: err.message,
      url: fallback.url ?? null,
      selector: fallback.selector ?? null,
      stack: err.stack ? err.stack.split('\n').slice(0, 8).join('\n') : null,
    };
  }
  return {
    code: fallback.code,
    stage: fallback.stage,
    source: fallback.source,
    message: String(err),
    url: fallback.url ?? null,
    selector: fallback.selector ?? null,
    stack: null,
  };
}
