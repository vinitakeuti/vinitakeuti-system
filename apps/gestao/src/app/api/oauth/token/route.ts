import { exchangeToken, oauthJson, oauthPreflight, readOAuthParams } from "@/features/ai/services/oauth-server";

/** Endpoint de token do OAuth: código de autorização (com PKCE) ou renovação. */
export async function POST(request: Request) {
  const params = await readOAuthParams(request);
  if (!params) return oauthJson({ status: 413, body: { error: "invalid_request", error_description: "Corpo grande demais." } });
  return oauthJson(await exchangeToken(params, request.headers.get("authorization")));
}

export const OPTIONS = oauthPreflight;
