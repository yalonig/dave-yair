/**
 * Errors the inventory client can raise. Callers decide what to do from the
 * class alone; none of these are retried again by the caller, because the
 * client has already retried everything that can be retried.
 */
export class InventoryError extends Error {
  constructor(
    message: string,
    readonly status?: number,
    readonly code?: string,
  ) {
    super(message);
    this.name = new.target.name;
  }
}

/** 403 AccessDenied: this (type, region) is unreadable right now. Never retried. */
export class AccessDeniedError extends InventoryError {}

/** 400 InvalidCursor: the cursor no longer applies. The listing must start over. */
export class InvalidCursorError extends InventoryError {}

/** Any other 4xx: our request is wrong. Retrying would not help. */
export class InventoryRequestError extends InventoryError {}

/** The response did not have the shape we rely on. */
export class InventoryResponseError extends InventoryError {}

/** 429 / 5xx / timeout / network error that did not clear within the retry budget. */
export class RetriesExhaustedError extends InventoryError {
  constructor(
    message: string,
    readonly attempts: number,
    readonly lastFailure: string,
  ) {
    super(message);
  }
}
