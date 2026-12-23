/* global window, history, fetch, AbortSignal */
/* The session and every request. */

let csrf = null;
export let operator = null;

export class ApiError extends Error {
  constructor(message, status, code) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

/** Only a 4xx that was read says the server refused before acting. No answer, an unreadable one or a 5xx leaves it not known. */
export const refused = (error) => error instanceof ApiError && error.code !== 'unreadable' && error.status >= 400 && error.status < 500;

const EXPIRED = 'The UI session expired. Start a new local UI server and use its printed URL.';

export async function api(path, options = {}) {
  const headers = { Accept: 'application/json', ...(options.body ? { 'Content-Type': 'application/json' } : {}), ...(options.headers || {}) };
  if (csrf && options.method && options.method !== 'GET') headers['X-CSRF-Token'] = csrf;
  const response = await fetch(path, { credentials: 'same-origin', ...options, headers });
  const payload = await response.json().catch((error) => {
    // Cut off by a time limit is no answer at all, not an answer that cannot be read.
    if (options.signal?.aborted) throw error;
    return undefined;
  });
  if (response.status === 401) {
    // Name the real cause: a bootstrap link that was already used or belongs to another server is not an expired session.
    const code = payload?.error?.code;
    throw new ApiError(code === 'bootstrap-used' ? 'This link was already used. Restart the UI server for a new one, or open the page without the #bootstrap part if this browser already has a session.'
      : code === 'bootstrap-invalid' ? 'This link is not from the running UI server. Use the URL it printed most recently.'
        : EXPIRED, 401, code || 'unauthorized');
  }
  if (!payload) throw new ApiError(`The answer could not be read (HTTP ${response.status}).`, response.status, 'unreadable');
  if (!response.ok && !payload.outcome && !payload.stdout) {
    throw new ApiError(payload.error?.message || `Request failed (${response.status}).`, response.status, payload.error?.code);
  }
  return payload;
}

export const post = (path, body = {}) => api(path, { method: 'POST', body: JSON.stringify(body) });

export async function apiText(path) {
  const response = await fetch(path, { credentials: 'same-origin', headers: { Accept: 'text/plain' } });
  if (response.status === 401) throw new ApiError(EXPIRED, 401, 'unauthorized');
  if (!response.ok) throw new ApiError(`Request failed (${response.status}).`, response.status);
  return response.text();
}

/** Exchange the one-time link for a session, or pick up the session this browser already has. */
export async function connect() {
  const match = /(?:^|#)bootstrap=([^&]+)/.exec(window.location.hash);
  const payload = match
    ? await api('/api/session/bootstrap', { method: 'POST', headers: { 'X-UI-Bootstrap': decodeURIComponent(match[1]) } })
    : await api('/api/session');
  csrf = payload.csrfToken;
  operator = payload.operator;
  if (match) history.replaceState(null, '', window.location.pathname);
}

/**
 * Ask after an operation until its end is known, whoever is still looking: a dispatch lasts as long as its run.
 * A poll that fails says nothing of the operation, so it is asked again, more slowly.
 */
export function follow(operation, heard) {
  let wait = 500;
  const ask = async () => {
    let now;
    let most = 5000;
    try {
      now = await api(`/api/operations/${encodeURIComponent(operation.id)}`, { signal: AbortSignal.timeout(15_000) });
    } catch (error) {
      // A restarted console has neither the session nor the operation: what became of it went with them.
      if (error.status === 401 || error.status === 404) now = { ...operation, state: 'unknown', error: `The console no longer knows of this ${operation.kind}.` };
      most = 30_000;
    }
    if (now && now.state !== 'running') return heard(now);
    wait = Math.min(wait * 2, most);
    window.setTimeout(ask, wait);
  };
  window.setTimeout(ask, wait);
}

/** A route of one project the server named at startup. */
export const projectPath = (id, rest) => `/api/projects/${encodeURIComponent(id)}/${rest}`;
