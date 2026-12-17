// =============================================================
// VISHVA FOODS — HTTP errors
// HttpError = an expected, customer-safe failure (4xx/503) whose
// message can be shown in the UI. Anything else is treated as an
// internal error: logged in full, returned as a generic 500 so DB
// or provider internals never leak to the browser.
// =============================================================
import type { Response } from "express";

export class HttpError extends Error {
  constructor(
    public status: number,
    message: string,
    public code?: string,
    public details?: Record<string, unknown>
  ) {
    super(message);
    this.name = "HttpError";
  }
}

export function sendError(res: Response, err: unknown, context: string) {
  if (err instanceof HttpError) {
    if (err.status >= 500) console.error(`[${context}]`, err.message);
    return res.status(err.status).json({
      error: err.message,
      ...(err.code ? { code: err.code } : {}),
      ...(err.details ?? {}),
    });
  }
  console.error(`[${context}] unexpected error:`, err);
  return res.status(500).json({ error: "Something went wrong on our side. Please try again." });
}
