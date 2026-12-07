"use server";

import { FinanceScope, FinancialEntryType } from "@prisma/client";
import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import { prisma } from "@/lib/prisma";
import { requireManagementUser } from "@/features/auth/services/auth-session";
import { createFinanceAccount, createFinanceCategory, deleteFinanceAccount, deleteFinanceCategory, renameFinanceAccount, renameFinanceCategory, setFinanceAccountArchived } from "@/features/finance/services/finance-operations";

/** Cadastro de categorias e contas (tela Categorias e contas do Financeiro). */

const PAGE = "/financeiro/categorias";

function text(formData: FormData, name: string, max: number) {
  const value = formData.get(name);
  return typeof value === "string" ? value.trim().slice(0, max) : "";
}

function go(params: { error?: string; notice?: string }, anchor: string): never {
  const query = new URLSearchParams();
  if (params.error) query.set("error", params.error);
  if (params.notice) query.set("notice", params.notice);
  redirect(`${PAGE}?${query.toString()}#${anchor}`);
}

function refresh() {
  revalidatePath(PAGE);
  revalidatePath("/financeiro");
  revalidatePath("/financeiro/custos-fixos");
}

const scopeOf = (value: string) => (value === FinanceScope.PERSONAL ? FinanceScope.PERSONAL : FinanceScope.BUSINESS);
const typeOf = (value: string) => (value === FinancialEntryType.EXPENSE ? FinancialEntryType.EXPENSE : FinancialEntryType.INCOME);
const listAnchor = (scope: string, type: string) => `categorias-${scope}-${type}`.toLowerCase();

export async function createCategoryAction(formData: FormData) {
  await requireManagementUser();
  const scope = scopeOf(text(formData, "scope", 20));
  const type = typeOf(text(formData, "type", 20));
  const result = await createFinanceCategory({ scope, type, name: text(formData, "name", 120) });
  if (!result.ok) go({ error: result.error }, listAnchor(scope, type));
  refresh();
  go({ notice: "category-created" }, listAnchor(scope, type));
}

/**
 * Renomeia a categoria e os lançamentos e custos fixos que usam o nome antigo. Se o novo nome já existir na mesma
 * lista, as duas viram uma só (os lançamentos passam para a existente).
 */
export async function renameCategoryAction(formData: FormData) {
  await requireManagementUser();
  const id = text(formData, "id", 50);
  const category = id ? await prisma.financeCategory.findUnique({ where: { id }, select: { scope: true, type: true, name: true } }) : null;
  if (!category) go({ error: "Categoria não encontrada." }, "categorias");
  const anchor = listAnchor(category.scope, category.type);
  const result = await renameFinanceCategory(id, text(formData, "name", 120));
  if (!result.ok) go({ error: result.error }, anchor);
  if (result.name === category.name) go({}, anchor);
  refresh();
  go({ notice: result.merged ? "category-merged" : "category-renamed" }, anchor);
}

/** Tira a categoria da lista. Lançamentos que já usam o nome continuam com ele. */
export async function deleteCategoryAction(formData: FormData) {
  await requireManagementUser();
  const result = await deleteFinanceCategory(text(formData, "id", 50));
  if (!result.ok) go({ error: result.error }, "categorias");
  refresh();
  go({ notice: "category-deleted" }, listAnchor(result.scope, result.type));
}

export async function createAccountAction(formData: FormData) {
  await requireManagementUser();
  const result = await createFinanceAccount(text(formData, "name", 120));
  if (!result.ok) go({ error: result.error }, "contas");
  refresh();
  go({ notice: result.restored ? "account-restored" : "account-created" }, "contas");
}

export async function renameAccountAction(formData: FormData) {
  await requireManagementUser();
  const result = await renameFinanceAccount(text(formData, "id", 50), text(formData, "name", 120));
  if (!result.ok) go({ error: result.error }, "contas");
  refresh();
  go({ notice: "account-renamed" }, "contas");
}

/** Arquivada, a conta sai do formulário e continua nos lançamentos que já a usam. */
export async function toggleAccountArchiveAction(formData: FormData) {
  await requireManagementUser();
  const archive = text(formData, "archive", 5) === "1";
  const result = await setFinanceAccountArchived(text(formData, "id", 50), archive);
  if (!result.ok) go({ error: result.error }, "contas");
  refresh();
  go({ notice: archive ? "account-archived" : "account-restored" }, "contas");
}

/** Só contas sem nenhum lançamento ou custo fixo podem ser excluídas; as demais são arquivadas. */
export async function deleteAccountAction(formData: FormData) {
  await requireManagementUser();
  const result = await deleteFinanceAccount(text(formData, "id", 50));
  if (!result.ok) go({ error: result.error }, "contas");
  refresh();
  go({ notice: "account-deleted" }, "contas");
}
