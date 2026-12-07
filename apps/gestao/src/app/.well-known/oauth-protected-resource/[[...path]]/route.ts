import { oauthJson, oauthOrigin, oauthPreflight, protectedResourceMetadata } from "@/features/ai/services/oauth-server";

/** Metadados do recurso protegido (RFC 9728), na raiz e no caminho do servidor MCP (/.well-known/oauth-protected-resource/api/ia/mcp). */
export function GET(request: Request) {
  return oauthJson({ status: 200, body: protectedResourceMetadata(oauthOrigin(request.headers)) });
}

export const OPTIONS = oauthPreflight;
