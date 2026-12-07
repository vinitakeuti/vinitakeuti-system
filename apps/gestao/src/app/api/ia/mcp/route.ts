import { verifyMcpToken } from "@/features/ai/services/ai-settings";
import { handleMcp } from "@/features/ai/services/mcp-server";
import { bearerChallenge, oauthOrigin } from "@/features/ai/services/oauth-server";

/**
 * Servidor MCP da gestão (transporte HTTP, respostas JSON). Endereço: https://gestao.viniciusriudi.com/api/ia/mcp.
 * O conector do Claude entra por OAuth (o 401 aponta os metadados de autorização); agentes que só enviam cabeçalho
 * usam "Authorization: Bearer <token de acesso externo>" (Integrações › IA › Acesso externo).
 */

const MAX_BODY_BYTES = 256 * 1024;

function unauthorized(request: Request) {
  const invalidToken = Boolean(request.headers.get("authorization"));
  return Response.json({ error: invalidToken ? "Token inválido ou expirado." : "Não autorizado." }, { status: 401, headers: { "www-authenticate": bearerChallenge(oauthOrigin(request.headers), invalidToken) } });
}

export async function POST(request: Request) {
  const caller = await verifyMcpToken(request.headers.get("authorization"));
  if (!caller) return unauthorized(request);
  const text = await request.text().catch(() => "");
  if (text.length > MAX_BODY_BYTES) return Response.json({ jsonrpc: "2.0", id: null, error: { code: -32600, message: "Mensagem grande demais." } }, { status: 413 });
  let body: unknown;
  try { body = JSON.parse(text); } catch { return Response.json({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "JSON inválido." } }, { status: 400 }); }
  const response = await handleMcp(body, caller);
  return response ? Response.json(response, { headers: { "cache-control": "no-store" } }) : new Response(null, { status: 202 });
}

/** Sem fluxo de eventos (SSE): o servidor só responde às chamadas. Sem token, responde 401 para o cliente descobrir o OAuth. */
export async function GET(request: Request) {
  if (!(await verifyMcpToken(request.headers.get("authorization")))) return unauthorized(request);
  return new Response(null, { status: 405, headers: { allow: "POST" } });
}
