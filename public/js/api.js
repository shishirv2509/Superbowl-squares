// Thin fetch wrapper for the game API. The player token travels only in the
// x-player-token header, never in a URL or query string.
const TOKEN_KEY = 'squares.token'

export const getToken = () => { try { return localStorage.getItem(TOKEN_KEY) } catch { return null } }
export const setToken = (t) => { try { localStorage.setItem(TOKEN_KEY, t) } catch { /* private mode: keep in memory */ } }
export const clearToken = () => { try { localStorage.removeItem(TOKEN_KEY) } catch { /* ignore */ } }

export class ApiError extends Error {
  constructor(status, code, message, data) { super(message || code || `HTTP ${status}`); this.status = status; this.code = code; this.data = data }
}

/** request('/api/player/view', { method, body, token }) -> parsed JSON, or throws ApiError. */
export async function request(path, opts = {}) {
  const headers = { accept: 'application/json' }
  const token = opts.token ?? getToken()
  if (token) headers['x-player-token'] = token
  const init = { method: opts.method || 'GET', headers, cache: 'no-store', credentials: 'same-origin', referrerPolicy: 'no-referrer', keepalive: !!opts.keepalive }
  if (opts.body !== undefined) { headers['content-type'] = 'application/json'; init.body = JSON.stringify(opts.body) }
  let res
  try { res = await fetch(path, init) } catch { throw new ApiError(0, 'NETWORK', 'No connection') }
  let data = null
  try { data = await res.json() } catch { /* empty or non-JSON body */ }
  if (!res.ok) throw new ApiError(res.status, data?.error, data?.message, data)
  return data
}
