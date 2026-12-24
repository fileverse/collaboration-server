import type { NextFunction, Request, Response } from "express";

const ID_FIELDS = ["documentId", "sessionDid"] as const;

/** True when a documentId or sessionDid is present but not a string: an object would act as a Mongo operator. */
export function hasNonStringId(source: unknown): boolean {
  if (source === null || typeof source !== "object") return false;
  return ID_FIELDS.some((field) => {
    const value = (source as Record<string, unknown>)[field];
    return value !== undefined && value !== null && typeof value !== "string";
  });
}

export const NON_STRING_ID_ERROR = "documentId and sessionDid must be strings";

export function rejectNonStringIds(req: Request, res: Response, next: NextFunction): void {
  if (hasNonStringId(req.body) || hasNonStringId(req.query)) {
    res.status(400).json({ error: NON_STRING_ID_ERROR });
    return;
  }
  next();
}
