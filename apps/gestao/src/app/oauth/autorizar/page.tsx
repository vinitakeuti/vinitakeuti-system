import Link from "next/link";
import { headers } from "next/headers";
import { redirect } from "next/navigation";
import { AuthFrame } from "@/features/auth/components/auth-frame";
import { requireManagementUser } from "@/features/auth/services/auth-session";
import { decideOAuthAction } from "@/features/ai/services/oauth-actions";
import { oauthOrigin, redirectHost, validateAuthorizeRequest, type OAuthParams } from "@/features/ai/services/oauth-server";

export const dynamic = "force-dynamic";

type AuthorizePageProps = { searchParams: Promise<Record<string, string | string[] | undefined>> };

/** Endpoint de autorização do OAuth: a conta da gestão revisa o pedido do aplicativo (o Claude) e permite ou recusa. */
export default async function OAuthAuthorizePage({ searchParams }: AuthorizePageProps) {
  const user = await requireManagementUser();
  const raw = await searchParams;
  const params: OAuthParams = Object.fromEntries(Object.entries(raw).map(([key, value]) => [key, Array.isArray(value) ? value[0] : value]));
  const check = await validateAuthorizeRequest(params, oauthOrigin(await headers()));
  if (!check.ok && "redirect" in check) redirect(check.redirect);
  if (!check.ok) {
    return <AuthFrame portal="management" title="Não foi possível autorizar." description={check.fatal}>
      <div className="auth-form"><Link className="primary-action" href="/integracoes/ia?aba=acesso">Voltar para a gestão</Link></div>
    </AuthFrame>;
  }

  const { request } = check;
  const hidden: [string, string | undefined][] = [["response_type", "code"], ["client_id", request.clientId], ["redirect_uri", request.redirectUri], ["state", request.state], ["code_challenge", request.codeChallenge], ["code_challenge_method", "S256"], ["scope", params.scope], ["resource", params.resource]];
  return <AuthFrame portal="management" title="Autorizar acesso." description={<><b>{request.clientName}</b> quer consultar e alterar a gestão com a sua conta.</>}>
    <form className="auth-form" action={decideOAuthAction}>
      {hidden.map(([name, value]) => value ? <input key={name} type="hidden" name={name} value={value.slice(0, 500)} /> : null)}
      <dl className="auth-consent-facts">
        <div><dt>Conta</dt><dd>{user.name} · {user.email}</dd></div>
        <div><dt>Aplicativo</dt><dd>{request.clientName}</dd></div>
        <div><dt>Retorna para</dt><dd>{redirectHost(request.redirectUri)}</dd></div>
        <div><dt>Acesso</dt><dd>As mesmas ferramentas da Eliza: Financeiro, vendas, propostas, documentos, clientes, agenda, projetos e sistemas monitorados.</dd></div>
      </dl>
      <p className="auth-consent-note">Só permita se foi você que pediu esta conexão agora. O acesso continua até ser revogado em Integrações, Inteligência artificial, Acesso externo.</p>
      <div className="auth-consent-actions">
        <button className="secondary-action" type="submit" name="decisao" value="recusar">Recusar</button>
        <button className="primary-action" type="submit" name="decisao" value="permitir">Permitir acesso</button>
      </div>
    </form>
  </AuthFrame>;
}
