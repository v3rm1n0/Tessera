/** Section columns for the validity window from a create/edit body. Throws HttpError on bad input. */
export function parseWindow(body) {
  return {};
}

/** Null when `at` lies inside the ticket's window (read in `event.timezone`), else NOT_YET_VALID or EXPIRED. */
export function checkWindow(ticket, event, at) {
  return null;
}
