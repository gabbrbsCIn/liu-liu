import { safeEqual } from "../auth";

/** Shortest MCP_TOKEN accepted: anything shorter could be guessed, so the server stays off. */
export const MIN_TOKEN = 32;

export type McpAuth = { ok: true } | { ok: false; status: 401 | 503; error: string };

/**
 * The MCP endpoint has its own key, MCP_TOKEN, separate from the app password: it can be revoked on its own
 * and only reads. Sent as `Authorization: Bearer <token>`, or as the last part of the URL
 * (`/api/mcp/<token>`) for clients that can't send headers.
 */
export function checkMcpAuth(headers: Headers, pathKey: string | undefined): McpAuth {
  const token = process.env.MCP_TOKEN?.trim() ?? "";
  if (token.length < MIN_TOKEN) return { ok: false, status: 503, error: `Servidor MCP desligado: defina MCP_TOKEN (${MIN_TOKEN}+ caracteres) nas variáveis de ambiente.` };
  const bearer = headers.get("authorization")?.match(/^Bearer\s+(\S+)$/i)?.[1];
  const got = bearer ?? pathKey ?? "";
  return safeEqual(got, token) ? { ok: true } : { ok: false, status: 401, error: "Token inválido." };
}
