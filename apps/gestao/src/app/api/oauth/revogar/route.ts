import { oauthJson, oauthPreflight, readOAuthParams, revokeToken } from "@/features/ai/services/oauth-server";

/** Revogação de token (RFC 7009): o aplicativo encerra o próprio acesso. */
export async function POST(request: Request) {
  const params = await readOAuthParams(request);
  if (!params) return oauthJson({ status: 413, body: { error: "invalid_request", error_description: "Corpo grande demais." } });
  return oauthJson(await revokeToken(params, request.headers.get("authorization")));
}

export const OPTIONS = oauthPreflight;
