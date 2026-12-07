"use server";

import { UserRole } from "@prisma/client";
import { headers } from "next/headers";
import { redirect } from "next/navigation";
import { prisma } from "@/lib/prisma";
import { portalForRequest, safeReturnPath } from "@/features/auth/services/auth-host";
import { createAuthenticatedSession, destroyAuthenticatedSession, getAuthenticatedUser, isManagementRole } from "@/features/auth/services/auth-session";
import { hashPassword, verifyPassword } from "@/features/auth/services/passwords";
import { isAuthSecretConfigured } from "@/features/auth/services/session-token";
import { logEvent } from "@/features/system-logs/services/system-log";

type LoginError = "credenciais" | "acesso" | "configuracao";
const LOCAL_TEST_ACCOUNT = {
  name: "Conta de teste",
  email: "teste@vinitakeuti.com",
  password: "Teste@Gestao2026",
};

function loginRedirect(error: LoginError, returnTo: string | null = null): never {
  redirect(`/entrar?${new URLSearchParams({ erro: error, ...(returnTo ? { voltar: returnTo } : {}) })}`);
}

function formText(formData: FormData, name: string, maxLength: number) {
  const value = formData.get(name);
  return typeof value === "string" ? value.trim().slice(0, maxLength) : "";
}

function passwordText(formData: FormData) {
  const value = formData.get("password");
  return typeof value === "string" ? value.slice(0, 512) : "";
}

async function ensureLocalTestAccount() {
  if (process.env.NODE_ENV === "production") return;
  await prisma.user.upsert({
    where: { email: LOCAL_TEST_ACCOUNT.email },
    update: { name: LOCAL_TEST_ACCOUNT.name, passwordHash: await hashPassword(LOCAL_TEST_ACCOUNT.password), role: UserRole.PROFESSIONAL, clientId: null, isActive: true },
    create: { name: LOCAL_TEST_ACCOUNT.name, email: LOCAL_TEST_ACCOUNT.email, passwordHash: await hashPassword(LOCAL_TEST_ACCOUNT.password), role: UserRole.PROFESSIONAL },
  });
}

export async function loginAction(formData: FormData) {
  const requestHeaders = await headers();
  const portal = portalForRequest(requestHeaders);
  if (portal === "landing") redirect("/");

  const email = formText(formData, "email", 254).toLowerCase();
  const password = passwordText(formData);
  const returnTo = portal === "management" ? safeReturnPath(formData.get("voltar")) : null;
  if (!email || !password) loginRedirect("credenciais", returnTo);
  if (!isAuthSecretConfigured()) loginRedirect("configuracao", returnTo);

  await ensureLocalTestAccount();
  const user = await prisma.user.findUnique({
    where: { email },
    select: { id: true, name: true, email: true, passwordHash: true, role: true, clientId: true, isActive: true, mustChangePassword: true },
  });
  if (!user || !user.isActive || !(await verifyPassword(password, user.passwordHash))) {
    await logEvent({ level: "warning", event: "auth.login.failed", message: !user ? "Login com e-mail não cadastrado." : !user.isActive ? "Login de conta desativada." : "Login com senha incorreta.", actorEmail: email });
    loginRedirect("credenciais", returnTo);
  }

  const allowsPortal = portal === "management" ? isManagementRole(user.role) : user.role === UserRole.CLIENT && Boolean(user.clientId);
  if (!allowsPortal) {
    await logEvent({ level: "warning", event: "auth.login.denied", message: `Conta sem acesso a este portal (${user.role}).`, actorEmail: user.email });
    loginRedirect("acesso", returnTo);
  }

  await prisma.$transaction([
    prisma.authSession.deleteMany({ where: { userId: user.id, expiresAt: { lt: new Date() } } }),
    prisma.user.update({ where: { id: user.id }, data: { lastLoginAt: new Date() } }),
  ]);
  await createAuthenticatedSession(user);
  await logEvent({ event: "auth.login.success", message: `Login de ${user.name}.`, actorEmail: user.email, metadata: { role: user.role } });
  // Senha provisória (enviada por e-mail): o cliente cria a senha dele antes de usar o portal.
  redirect(portal === "client" && user.mustChangePassword ? "/configuracoes?senha=provisoria" : returnTo ?? "/");
}

export async function logoutAction() {
  const requestHeaders = await headers();
  const portal = portalForRequest(requestHeaders);
  const current = await getAuthenticatedUser();
  await destroyAuthenticatedSession();
  if (current) await logEvent({ event: "auth.logout", message: `Saída de ${current.user.name}.`, actorEmail: current.user.email });
  redirect(portal === "landing" ? "/" : "/entrar");
}
