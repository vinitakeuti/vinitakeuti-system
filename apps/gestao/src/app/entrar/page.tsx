import { headers } from "next/headers";
import { redirect } from "next/navigation";
import { LoginForm } from "@/features/auth/components/login-form";
import { portalForRequest, safeReturnPath } from "@/features/auth/services/auth-host";
import { getAuthenticatedUser } from "@/features/auth/services/auth-session";
import { isAuthSecretConfigured } from "@/features/auth/services/session-token";

export const dynamic = "force-dynamic";

export default async function LoginPage({ searchParams }: { searchParams: Promise<{ erro?: string; voltar?: string }> }) {
  const requestHeaders = await headers();
  const portal = portalForRequest(requestHeaders);
  if (portal === "landing") redirect("/");
  const { erro, voltar } = await searchParams;
  const returnTo = portal === "management" ? safeReturnPath(voltar) : null;
  const current = await getAuthenticatedUser();
  if (current?.audience === portal) redirect(returnTo ?? "/");
  return <LoginForm portal={portal} error={isAuthSecretConfigured() ? erro : "configuracao"} returnTo={returnTo} />;
}
