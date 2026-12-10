// Request and event validation: maps invalid input to the 400 error codes.

export function parseBody(rawText) {
  // TODO: JSON.parse; MALFORMED_JSON if invalid or not an object.
  throw new Error('not implemented');
}

export function validateEvent(event) {
  // TODO: envelope and per-type field checks; return null or { status, error }.
  throw new Error('not implemented');
}
