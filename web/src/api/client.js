export const API_BASE_URL =
  import.meta.env.VITE_API_BASE_URL?.replace(/\/+$/, '') || 'http://localhost:4000';

export class ApiError extends Error {
  /**
   * @param {string} message
   * @param {number} status
   * @param {string} code
   * @param {Record<string, unknown>} [details]
   * @param {boolean} [isNetworkError]
   */
  constructor(message, status, code, details = {}, isNetworkError = false) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.code = code;
    this.details = details;
    this.isNetworkError = isNetworkError;
  }
}

async function request(path, options = {}) {
  const url = `${API_BASE_URL}${path}`;
  let response;
  try {
    response = await fetch(url, {
      ...options,
      headers: {
        'Content-Type': 'application/json',
        ...(options.headers || {}),
      },
    });
  } catch (err) {
    throw new ApiError(
      'Unable to reach interlock backend service',
      0,
      'BACKEND_OFFLINE',
      { cause: err?.message },
      true,
    );
  }

  let body = null;
  const text = await response.text();
  if (text) {
    try {
      body = JSON.parse(text);
    } catch {
      body = null;
    }
  }

  if (!response.ok) {
    const errObj = body?.error;
    throw new ApiError(
      errObj?.message || `Request failed with status ${response.status}`,
      response.status,
      errObj?.code || 'HTTP_ERROR',
      errObj?.details || {},
      false,
    );
  }

  return body;
}

export const apiClient = {
  getHealth() {
    return request('/api/health');
  },
  listJunctions() {
    return request('/api/junctions');
  },
  getJunction(id) {
    return request(`/api/junctions/${encodeURIComponent(id)}`);
  },
  createJunction(payload) {
    return request('/api/junctions', {
      method: 'POST',
      body: JSON.stringify(payload),
    });
  },
  ingestTelemetry(payload) {
    return request('/api/telemetry/events', {
      method: 'POST',
      body: JSON.stringify(payload),
    });
  },
  submitCommand(id, payload) {
    return request(`/api/junctions/${encodeURIComponent(id)}/commands`, {
      method: 'POST',
      body: JSON.stringify(payload),
    });
  },
  submitControllerAck(payload) {
    return request('/api/controller/ack', {
      method: 'POST',
      body: JSON.stringify(payload),
    });
  },
  setControllerBehavior(payload) {
    return request('/api/controller/behavior', {
      method: 'POST',
      body: JSON.stringify(payload),
    });
  },
  getHistory(id, params = {}) {
    const qs = new URLSearchParams();
    for (const [k, v] of Object.entries(params)) {
      if (v !== undefined && v !== null && v !== '') {
        qs.set(k, String(v));
      }
    }
    const suffix = qs.toString() ? `?${qs.toString()}` : '';
    return request(`/api/junctions/${encodeURIComponent(id)}/history${suffix}`);
  },
};
