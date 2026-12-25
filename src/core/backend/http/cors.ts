const DEFAULT_ALLOWED_ORIGINS = [
  "http://localhost:1420",
  "http://127.0.0.1:1420",
  "http://localhost:3000",
  "http://127.0.0.1:3000",
  "tauri://localhost",
  "https://tauri.localhost",
];

export interface CorsConfig {
  allowedOrigins?: string[];
}

export const BASE_CORS_HEADERS: Record<string, string> = {
  "Access-Control-Allow-Methods": "GET, POST, PUT, DELETE, PATCH, OPTIONS",
  // Mcp-Session-Id / MCP-Protocol-Version / Last-Event-ID carry the MCP
  // Streamable HTTP session and resumption state. Idempotency-Key is required by
  // AgentKit message submission (the renderer is always cross-origin to the backend).
  "Access-Control-Allow-Headers":
    "Content-Type, Authorization, X-OpenPCB-Token, If-Unmodified-Since, X-Request-Id, X-Cloud-Bearer, X-Cloud-Api-Url, Mcp-Session-Id, MCP-Protocol-Version, Last-Event-ID, Idempotency-Key",
  // Without this, the browser hides non-CORS-safelisted response headers from
  // fetch().headers.get(...). Required so the manufacturing-export route's
  // bundle-name and warning-count metadata are readable from packaged
  // Electron (cross-origin to backend localhost).
  "Access-Control-Expose-Headers":
    "Content-Disposition, X-OpenPCB-Bundle-Name, X-OpenPCB-Warnings, X-OpenPCB-DRC, X-Request-Id, Mcp-Session-Id",
  Vary: "Origin",
};

function parseEnvAllowedOrigins(): string[] {
  const raw = process.env.OPENPCB_ALLOWED_ORIGINS;
  if (!raw || raw.trim().length === 0) {
    return DEFAULT_ALLOWED_ORIGINS;
  }
  const values = raw
    .split(",")
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0);
  return values.length > 0 ? values : DEFAULT_ALLOWED_ORIGINS;
}

export function resolveAllowedOrigins(config?: CorsConfig): Set<string> {
  const fromConfig = config?.allowedOrigins;
  if (fromConfig && fromConfig.length > 0) {
    return new Set(fromConfig);
  }
  return new Set(parseEnvAllowedOrigins());
}

export function isTrustedOrigin(
  origin: string | null,
  allowedOrigins: Set<string>,
): boolean {
  if (!origin || origin.trim().length === 0) {
    return true;
  }
  return allowedOrigins.has(origin);
}

export function buildCorsHeaders(
  origin: string | null,
  allowedOrigins: Set<string>,
): Record<string, string> {
  if (!origin || !isTrustedOrigin(origin, allowedOrigins)) {
    return { ...BASE_CORS_HEADERS };
  }
  return {
    ...BASE_CORS_HEADERS,
    "Access-Control-Allow-Origin": origin,
  };
}

export function withCorsHeaders(
  response: Response,
  headers: Record<string, string>,
): Response {
  const merged = new Headers(response.headers);
  for (const [key, value] of Object.entries(headers)) {
    merged.set(key, value);
  }
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers: merged,
  });
}
