"use server";

import { revalidatePath } from "next/cache";
import { headers } from "next/headers";
import { redirect } from "next/navigation";
import { requireManagementUser } from "@/features/auth/services/auth-session";
import { logEvent } from "@/features/system-logs/services/system-log";
import { authorizationDeniedUrl, issueAuthorizationCode, oauthOrigin, revokeOAuthGrant, validateAuthorizeRequest, type OAuthParams } from "@/features/ai/services/oauth-server";

/** Campos do pedido de autorização que a tela de consentimento devolve escondidos no formulário. */
const AUTHORIZE_FIELDS = ["response_type", "client_id", "redirect_uri", "state", "code_challenge", "code_challenge_method", "scope", "resource"] as const;

/** Permitir ou recusar o acesso do aplicativo. O pedido é conferido de novo antes de emitir o código. */
export async function decideOAuthAction(formData: FormData) {
  const user = await requireManagementUser();
  const origin = oauthOrigin(await headers());
  const params: OAuthParams = Object.fromEntries(AUTHORIZE_FIELDS.map((field) => {
    const value = formData.get(field);
    return [field, typeof value === "string" ? value : undefined];
  }));
  const check = await validateAuthorizeRequest(params, origin);
  if (!check.ok) redirect("redirect" in check ? check.redirect : `/oauth/autorizar?${new URLSearchParams(Object.entries(params).filter((entry): entry is [string, string] => Boolean(entry[1])))}`);
  if (formData.get("decisao") !== "permitir") {
    await logEvent({ event: "ai.oauth.denied", message: `Acesso do aplicativo "${check.request.clientName}" recusado.`, actorEmail: user.email });
    redirect(authorizationDeniedUrl(check.request, origin));
  }
  const destination = await issueAuthorizationCode(check.request, user.id, origin);
  await logEvent({ level: "warning", event: "ai.oauth.consented", message: `Acesso à gestão permitido para o aplicativo "${check.request.clientName}".`, actorEmail: user.email });
  redirect(destination);
}

/** Revoga uma autorização em Integrações › IA › Acesso externo. */
export async function revokeOAuthGrantAction(formData: FormData) {
  const user = await requireManagementUser();
  const grantId = formData.get("grantId");
  const name = typeof grantId === "string" && grantId.length <= 40 ? await revokeOAuthGrant(grantId) : null;
  if (name) await logEvent({ level: "warning", event: "ai.oauth.revoked", message: `Acesso do aplicativo "${name}" revogado pela gestão.`, actorEmail: user.email });
  revalidatePath("/integracoes/ia");
  redirect(`/integracoes/ia?${new URLSearchParams({ aba: "acesso", aviso: name ? "oauth-revogado" : "oauth-inexistente" })}`);
}
