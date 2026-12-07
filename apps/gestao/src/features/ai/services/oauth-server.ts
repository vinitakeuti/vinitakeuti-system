import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { prisma } from "@/lib/prisma";
import { hashToken } from "@/lib/crypto";
import { managementUrl, requestHost } from "@/features/auth/services/auth-host";
import { isManagementRole } from "@/features/auth/services/auth-session";
import { logEvent } from "@/features/system-logs/services/system-log";

/**
 * Servidor de autorização OAuth 2.1 do conector MCP (especificação de autorização do MCP): metadados do recurso
 * protegido (RFC 9728) e do servidor (RFC 8414), registro dinâmico de clientes (RFC 7591), código de autorização com
 * PKCE S256, tokens opacos com renovação trocada a cada uso e revogação (RFC 7009). Quem autoriza é uma conta da
 * gestão, na tela /oauth/autorizar; o token dá às ferramentas do escopo "owner", as mesmas da Eliza.
 */

export const OAUTH_SCOPE = "gestao";
const MCP_PATH = "/api/ia/mcp";
const ACCESS_TTL_SECONDS = 60 * 60;
const REFRESH_TTL_MS = 90 * 24 * 60 * 60 * 1000;
const CODE_TTL_MS = 5 * 60 * 1000;
/** Duas renovações com o mesmo token dentro deste intervalo são corrida do cliente; depois disso, sinal de vazamento. */
const REUSE_GRACE_MS = 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;
const USE_INTERVAL_MS = 5 * 60 * 1000;
const MAX_REGISTRATIONS_PER_HOUR = 30;
const LOOPBACK = new Set(["localhost", "127.0.0.1", "[::1]"]);

type HeaderReader = { get(name: string): string | null };
export type OAuthParams = Record<string, string | undefined>;
export type OAuthReply = { status: number; body: Record<string, unknown> };

/** Endereço público do servidor. No desenvolvimento, segue o localhost da requisição para o fluxo funcionar fora do domínio. */
export function oauthOrigin(requestHeaders: HeaderReader) {
  if (process.env.NODE_ENV !== "production") {
    const host = requestHost(requestHeaders)?.trim().toLowerCase() ?? "";
    if (LOOPBACK.has(host.replace(/:\d+$/, ""))) return `http://${host}`;
  }
  return managementUrl();
}

export const mcpResourceUrl = (origin: string) => `${origin}${MCP_PATH}`;
export const resourceMetadataUrl = (origin: string) => `${origin}/.well-known/oauth-protected-resource${MCP_PATH}`;

export function protectedResourceMetadata(origin: string) {
  return { resource: mcpResourceUrl(origin), authorization_servers: [origin], scopes_supported: [OAUTH_SCOPE], bearer_methods_supported: ["header"], resource_name: "VR Gestão" };
}

export function authorizationServerMetadata(origin: string) {
  const authMethods = ["none", "client_secret_post", "client_secret_basic"];
  return {
    issuer: origin,
    authorization_endpoint: `${origin}/oauth/autorizar`,
    token_endpoint: `${origin}/api/oauth/token`,
    registration_endpoint: `${origin}/api/oauth/registro`,
    revocation_endpoint: `${origin}/api/oauth/revogar`,
    scopes_supported: [OAUTH_SCOPE],
    response_types_supported: ["code"],
    response_modes_supported: ["query"],
    grant_types_supported: ["authorization_code", "refresh_token"],
    code_challenge_methods_supported: ["S256"],
    token_endpoint_auth_methods_supported: authMethods,
    revocation_endpoint_auth_methods_supported: authMethods,
    authorization_response_iss_parameter_supported: true,
  };
}

/** Desafio do cabeçalho WWW-Authenticate do 401: aponta os metadados para o cliente descobrir onde autorizar. */
export function bearerChallenge(origin: string, invalidToken: boolean) {
  return `Bearer ${invalidToken ? 'error="invalid_token", ' : ""}resource_metadata="${resourceMetadataUrl(origin)}", scope="${OAUTH_SCOPE}"`;
}

const fail = (status: number, error: string, description: string): OAuthReply => ({ status, body: { error, error_description: description } });
const secret = (prefix: string, bytes = 32) => `${prefix}${randomBytes(bytes).toString("base64url")}`;

function sameHash(stored: string, value: string) {
  const expected = Buffer.from(stored, "hex");
  const received = Buffer.from(hashToken(value), "hex");
  return expected.length === received.length && timingSafeEqual(expected, received);
}

/** HTTPS, ou HTTP só no próprio computador (Claude Code abre uma porta local). Sem fragmento nem credenciais. */
function parseRedirect(value: string) {
  let url: URL;
  try { url = new URL(value); } catch { return null; }
  if (url.hash || url.username || url.password) return null;
  if (url.protocol === "https:" || (url.protocol === "http:" && LOOPBACK.has(url.hostname))) return url;
  return null;
}

/** Igual ao registrado; no localhost a porta é ignorada (RFC 8252), porque muda a cada login. */
function redirectMatches(registered: string, requested: string) {
  if (registered === requested) return true;
  const a = parseRedirect(registered);
  const b = parseRedirect(requested);
  return Boolean(a && b && a.protocol === "http:" && b.protocol === "http:" && a.hostname === b.hostname && a.pathname === b.pathname && a.search === b.search);
}

export function redirectHost(uri: string) {
  try { return new URL(uri).host; } catch { return uri; }
}

/** Registro dinâmico (RFC 7591). Aberto, como pede o MCP: o acesso só vem depois do consentimento de uma conta da gestão. */
export async function registerClient(body: unknown): Promise<OAuthReply> {
  if (!body || typeof body !== "object" || Array.isArray(body)) return fail(400, "invalid_client_metadata", "Corpo JSON inválido.");
  const input = body as Record<string, unknown>;
  const uris = Array.isArray(input.redirect_uris) ? input.redirect_uris : [];
  if (!uris.length || uris.length > 10 || uris.some((uri) => typeof uri !== "string" || uri.length > 500 || !parseRedirect(uri))) return fail(400, "invalid_redirect_uri", "Informe de 1 a 10 redirect_uris em HTTPS (ou HTTP no localhost), sem fragmento.");
  const method = typeof input.token_endpoint_auth_method === "string" ? input.token_endpoint_auth_method : "none";
  if (!["none", "client_secret_post", "client_secret_basic"].includes(method)) return fail(400, "invalid_client_metadata", "token_endpoint_auth_method aceito: none, client_secret_post ou client_secret_basic.");
  const name = typeof input.client_name === "string" && input.client_name.trim() ? input.client_name.trim().slice(0, 100) : "Aplicativo MCP";

  const now = Date.now();
  // Registros que nunca viraram autorização somem depois de um dia; o limite por hora contém abuso do endpoint aberto.
  await prisma.oAuthClient.deleteMany({ where: { createdAt: { lt: new Date(now - DAY_MS) }, grants: { none: {} } } });
  const recent = await prisma.oAuthClient.count({ where: { createdAt: { gte: new Date(now - 60 * 60 * 1000) } } });
  if (recent >= MAX_REGISTRATIONS_PER_HOUR) return fail(429, "temporarily_unavailable", "Registros demais na última hora. Tente mais tarde.");

  const clientId = secret("mcp_", 18);
  const clientSecret = method === "none" ? null : secret("vrs_");
  const client = await prisma.oAuthClient.create({ data: { clientId, clientSecretHash: clientSecret ? hashToken(clientSecret) : null, name, redirectUris: uris as string[] }, select: { createdAt: true } });
  await logEvent({ event: "ai.oauth.client-registered", message: `Aplicativo "${name}" registrado no conector MCP.`, metadata: { clientId, redirectHosts: (uris as string[]).map(redirectHost) } });
  return {
    status: 201,
    body: {
      client_id: clientId,
      client_id_issued_at: Math.floor(client.createdAt.getTime() / 1000),
      ...(clientSecret ? { client_secret: clientSecret, client_secret_expires_at: 0 } : {}),
      client_name: name,
      redirect_uris: uris,
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      token_endpoint_auth_method: method,
      scope: OAUTH_SCOPE,
    },
  };
}

export type AuthorizeRequest = { clientId: string; clientName: string; redirectUri: string; state: string; codeChallenge: string; scope: string };
export type AuthorizeCheck = { ok: true; request: AuthorizeRequest } | { ok: false; fatal: string } | { ok: false; redirect: string };

function withParams(uri: string, params: Record<string, string>) {
  const url = new URL(uri);
  for (const [key, value] of Object.entries(params)) if (value) url.searchParams.set(key, value);
  return url.toString();
}

const sameResource = (a: string, b: string) => a.replace(/\/+$/, "") === b.replace(/\/+$/, "");

/**
 * Confere o pedido de autorização. Cliente ou endereço de retorno desconhecidos param na tela (nunca redireciona para um
 * endereço não registrado); os demais erros voltam ao aplicativo, como manda o OAuth.
 */
export async function validateAuthorizeRequest(params: OAuthParams, origin: string): Promise<AuthorizeCheck> {
  const client = params.client_id ? await prisma.oAuthClient.findUnique({ where: { clientId: params.client_id.slice(0, 100) }, select: { clientId: true, name: true, redirectUris: true } }) : null;
  if (!client) return { ok: false, fatal: "Aplicativo não reconhecido. No Claude, remova o conector e adicione de novo para refazer o registro." };
  const requested = params.redirect_uri?.slice(0, 500);
  const redirectUri = requested ? (client.redirectUris.some((uri) => redirectMatches(uri, requested)) ? requested : null) : client.redirectUris.length === 1 ? client.redirectUris[0] : null;
  if (!redirectUri) return { ok: false, fatal: "O endereço de retorno não pertence a este aplicativo. Por segurança, a autorização foi interrompida." };

  const state = (params.state ?? "").slice(0, 500);
  const back = (error: string, description: string): AuthorizeCheck => ({ ok: false, redirect: withParams(redirectUri, { error, error_description: description, state, iss: origin }) });
  if (params.response_type !== "code") return back("unsupported_response_type", "Use response_type=code.");
  if (params.code_challenge_method !== "S256" || !/^[A-Za-z0-9._~-]{43,128}$/.test(params.code_challenge ?? "")) return back("invalid_request", "PKCE com code_challenge_method=S256 é obrigatório.");
  if (params.resource && !sameResource(params.resource, mcpResourceUrl(origin)) && !sameResource(params.resource, origin)) return back("invalid_target", "Recurso desconhecido.");
  return { ok: true, request: { clientId: client.clientId, clientName: client.name, redirectUri, state, codeChallenge: params.code_challenge as string, scope: OAUTH_SCOPE } };
}

/** Consentimento dado: grava o código (uso único) e devolve o endereço de retorno ao aplicativo. */
export async function issueAuthorizationCode(request: AuthorizeRequest, userId: string, origin: string) {
  const client = await prisma.oAuthClient.findUnique({ where: { clientId: request.clientId }, select: { id: true } });
  if (!client) throw new Error("Aplicativo não encontrado.");
  const code = secret("vrk_");
  await prisma.oAuthCode.deleteMany({ where: { expiresAt: { lt: new Date() } } });
  await prisma.oAuthCode.create({ data: { codeHash: hashToken(code), clientId: client.id, userId, redirectUri: request.redirectUri, codeChallenge: request.codeChallenge, scope: request.scope, expiresAt: new Date(Date.now() + CODE_TTL_MS) } });
  return withParams(request.redirectUri, { code, state: request.state, iss: origin });
}

export function authorizationDeniedUrl(request: AuthorizeRequest, origin: string) {
  return withParams(request.redirectUri, { error: "access_denied", error_description: "A pessoa recusou o acesso.", state: request.state, iss: origin });
}

/** Cliente da requisição ao token: client_id no corpo ou no cabeçalho Basic; o segredo só é exigido de quem tem um. */
async function authenticateClient(params: OAuthParams, authorization: string | null) {
  let clientId = params.client_id;
  let clientSecret = params.client_secret;
  const basic = authorization?.match(/^Basic\s+([A-Za-z0-9+/=]+)$/i);
  if (basic) {
    const decoded = Buffer.from(basic[1], "base64").toString("utf8");
    const separator = decoded.indexOf(":");
    if (separator > 0) {
      try {
        clientId = decodeURIComponent(decoded.slice(0, separator));
        clientSecret = decodeURIComponent(decoded.slice(separator + 1));
      } catch { return null; }
    }
  }
  if (!clientId || clientId.length > 100) return null;
  const client = await prisma.oAuthClient.findUnique({ where: { clientId }, select: { id: true, name: true, clientSecretHash: true } });
  if (!client) return null;
  if (client.clientSecretHash && (!clientSecret || !sameHash(client.clientSecretHash, clientSecret))) return null;
  return client;
}

async function issueTokens(grantId: string, scope: string) {
  const accessToken = secret("vra_");
  const refreshToken = secret("vrr_");
  const now = Date.now();
  await prisma.oAuthToken.createMany({
    data: [
      { grantId, kind: "access", tokenHash: hashToken(accessToken), expiresAt: new Date(now + ACCESS_TTL_SECONDS * 1000) },
      { grantId, kind: "refresh", tokenHash: hashToken(refreshToken), expiresAt: new Date(now + REFRESH_TTL_MS) },
    ],
  });
  return { access_token: accessToken, token_type: "Bearer", expires_in: ACCESS_TTL_SECONDS, refresh_token: refreshToken, scope };
}

const pkceMatches = (verifier: string, challenge: string) => /^[A-Za-z0-9._~-]{43,128}$/.test(verifier) && createHash("sha256").update(verifier).digest("base64url") === challenge;
const userCanUse = (user: { isActive: boolean; role: Parameters<typeof isManagementRole>[0] }) => user.isActive && isManagementRole(user.role);

/** Endpoint de token: troca o código (com PKCE) ou renova, trocando o token de renovação a cada uso. */
export async function exchangeToken(params: OAuthParams, authorization: string | null): Promise<OAuthReply> {
  if (params.grant_type !== "authorization_code" && params.grant_type !== "refresh_token") return fail(400, "unsupported_grant_type", "grant_type aceito: authorization_code ou refresh_token.");
  const client = await authenticateClient(params, authorization);
  if (!client) return fail(401, "invalid_client", "Cliente não reconhecido ou segredo incorreto.");

  if (params.grant_type === "authorization_code") {
    const found = params.code ? await prisma.oAuthCode.findUnique({ where: { codeHash: hashToken(params.code) }, select: { id: true, clientId: true, userId: true, redirectUri: true, codeChallenge: true, scope: true, expiresAt: true, user: { select: { isActive: true, role: true } } } }) : null;
    if (!found || found.clientId !== client.id || found.expiresAt.getTime() <= Date.now()) return fail(400, "invalid_grant", "Código inválido ou expirado.");
    // Uso único mesmo com duas trocas simultâneas: só quem apagar o código segue.
    const { count } = await prisma.oAuthCode.deleteMany({ where: { id: found.id } });
    if (count !== 1) return fail(400, "invalid_grant", "Código já usado.");
    if (params.redirect_uri && params.redirect_uri !== found.redirectUri) return fail(400, "invalid_grant", "redirect_uri diferente do usado na autorização.");
    if (!params.code_verifier || !pkceMatches(params.code_verifier, found.codeChallenge)) return fail(400, "invalid_grant", "code_verifier não confere (PKCE).");
    if (!userCanUse(found.user)) return fail(400, "invalid_grant", "A conta que autorizou não tem mais acesso à gestão.");
    const grant = await prisma.oAuthGrant.create({ data: { clientId: client.id, userId: found.userId, scope: found.scope }, select: { id: true } });
    await logEvent({ event: "ai.oauth.authorized", message: `Conector "${client.name}" recebeu acesso à gestão.`, metadata: { grantId: grant.id } });
    return { status: 200, body: await issueTokens(grant.id, found.scope) };
  }

  const token = params.refresh_token ? await prisma.oAuthToken.findUnique({ where: { tokenHash: hashToken(params.refresh_token) }, select: { id: true, kind: true, expiresAt: true, rotatedAt: true, grant: { select: { id: true, clientId: true, scope: true, user: { select: { isActive: true, role: true } } } } } }) : null;
  if (!token || token.kind !== "refresh" || token.grant.clientId !== client.id || token.expiresAt.getTime() <= Date.now()) return fail(400, "invalid_grant", "Token de renovação inválido ou expirado.");
  if (token.rotatedAt) {
    if (Date.now() - token.rotatedAt.getTime() > REUSE_GRACE_MS) {
      await prisma.oAuthGrant.deleteMany({ where: { id: token.grant.id } });
      await logEvent({ level: "warning", event: "ai.oauth.refresh-reused", message: `Token de renovação do conector "${client.name}" reutilizado: autorização revogada por segurança.` });
    }
    return fail(400, "invalid_grant", "Token de renovação já usado.");
  }
  if (!userCanUse(token.grant.user)) return fail(400, "invalid_grant", "A conta que autorizou não tem mais acesso à gestão.");
  const { count } = await prisma.oAuthToken.updateMany({ where: { id: token.id, rotatedAt: null }, data: { rotatedAt: new Date() } });
  if (count !== 1) return fail(400, "invalid_grant", "Token de renovação já usado.");
  await prisma.oAuthToken.deleteMany({ where: { grantId: token.grant.id, OR: [{ expiresAt: { lt: new Date() } }, { rotatedAt: { lt: new Date(Date.now() - DAY_MS) } }] } });
  return { status: 200, body: await issueTokens(token.grant.id, token.grant.scope) };
}

/** Revogação (RFC 7009): qualquer token da autorização a encerra inteira. Responde 200 mesmo para token desconhecido. */
export async function revokeToken(params: OAuthParams, authorization: string | null): Promise<OAuthReply> {
  const client = await authenticateClient(params, authorization);
  if (!client) return fail(401, "invalid_client", "Cliente não reconhecido ou segredo incorreto.");
  const token = params.token ? await prisma.oAuthToken.findUnique({ where: { tokenHash: hashToken(params.token) }, select: { grant: { select: { id: true, clientId: true } } } }) : null;
  if (token && token.grant.clientId === client.id) {
    await prisma.oAuthGrant.deleteMany({ where: { id: token.grant.id } });
    await logEvent({ event: "ai.oauth.revoked", message: `Conector "${client.name}" encerrou o próprio acesso.` });
  }
  return { status: 200, body: {} };
}

/** Token de acesso do servidor MCP: devolve o nome do aplicativo, ou null quando não vale mais. */
export async function verifyOAuthAccessToken(token: string) {
  const row = await prisma.oAuthToken.findUnique({ where: { tokenHash: hashToken(token) }, select: { kind: true, expiresAt: true, grant: { select: { id: true, lastUsedAt: true, client: { select: { name: true } }, user: { select: { isActive: true, role: true } } } } } });
  if (!row || row.kind !== "access" || row.expiresAt.getTime() <= Date.now() || !userCanUse(row.grant.user)) return null;
  // Último uso gravado no máximo a cada 5 minutos, para não escrever no banco a cada chamada.
  if (!row.grant.lastUsedAt || Date.now() - row.grant.lastUsedAt.getTime() > USE_INTERVAL_MS) await prisma.oAuthGrant.updateMany({ where: { id: row.grant.id }, data: { lastUsedAt: new Date() } });
  return { clientName: row.grant.client.name };
}

/** Autorizações ativas (com token de renovação válido), para a tela de Acesso externo. */
export async function listOAuthGrants() {
  return prisma.oAuthGrant.findMany({
    where: { tokens: { some: { kind: "refresh", rotatedAt: null, expiresAt: { gt: new Date() } } } },
    orderBy: [{ createdAt: "desc" }, { id: "desc" }],
    take: 50,
    select: { id: true, createdAt: true, lastUsedAt: true, client: { select: { name: true, redirectUris: true } }, user: { select: { name: true } } },
  });
}

export type OAuthGrantView = Awaited<ReturnType<typeof listOAuthGrants>>[number];

/** Revoga uma autorização pela gestão: apaga a autorização e os tokens dela. Devolve o nome do aplicativo. */
export async function revokeOAuthGrant(grantId: string) {
  const grant = await prisma.oAuthGrant.findUnique({ where: { id: grantId }, select: { client: { select: { name: true } } } });
  if (!grant) return null;
  await prisma.oAuthGrant.deleteMany({ where: { id: grantId } });
  return grant.client.name;
}

/** Corpo da requisição ao token ou à revogação: formulário (padrão do OAuth) ou JSON, até 16 KB. */
export async function readOAuthParams(request: Request): Promise<OAuthParams | null> {
  const text = await request.text().catch(() => "");
  if (text.length > 16_000) return null;
  if ((request.headers.get("content-type") ?? "").includes("application/json")) {
    try {
      const parsed: unknown = JSON.parse(text);
      if (!parsed || typeof parsed !== "object") return {};
      return Object.fromEntries(Object.entries(parsed).filter(([, value]) => typeof value === "string")) as OAuthParams;
    } catch { return {}; }
  }
  return Object.fromEntries(new URLSearchParams(text));
}

/** Respostas dos endpoints OAuth: JSON sem cache e liberadas para clientes no navegador (inspetores MCP). */
export function oauthJson(reply: OAuthReply) {
  return Response.json(reply.body, { status: reply.status, headers: { "cache-control": "no-store", pragma: "no-cache", "access-control-allow-origin": "*" } });
}

export function oauthPreflight() {
  return new Response(null, { status: 204, headers: { "access-control-allow-origin": "*", "access-control-allow-methods": "GET, POST, OPTIONS", "access-control-allow-headers": "authorization, content-type, mcp-protocol-version", "access-control-max-age": "86400" } });
}
