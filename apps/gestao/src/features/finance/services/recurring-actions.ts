"use server";

import { FinancialEntryType } from "@prisma/client";
import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import { createRecurringEntry, endRecurringEntry, reactivateRecurringEntry, updateRecurringEntry, type RecurringFields } from "@/features/finance/services/finance-operations";
import { parseFinanceScope } from "@/features/finance/types/finance-scope";
import { requireManagementUser } from "@/features/auth/services/auth-session";

const LIST_HREF = "/financeiro/custos-fixos";

function text(formData: FormData, name: string, max: number) {
  const value = formData.get(name);
  return typeof value === "string" ? value.trim().slice(0, max) : "";
}

function amountToCents(value: string) {
  const normalized = value.includes(",") ? value.replace(/\./g, "").replace(",", ".") : value.replace(/[^\d.-]/g, "");
  const parsed = Number(normalized);
  return Number.isFinite(parsed) ? Math.round(parsed * 100) : 0;
}

function detailHref(id: string) {
  return `${LIST_HREF}/${encodeURIComponent(id)}`;
}

function go(href: string, params: { error?: string; notice?: string }): never {
  const query = new URLSearchParams();
  if (params.error) query.set("error", params.error);
  if (params.notice) query.set("notice", params.notice);
  redirect(`${href}?${query.toString()}`);
}

function revalidateRecurring(id?: string) {
  revalidatePath("/financeiro");
  revalidatePath(LIST_HREF);
  if (id) revalidatePath(detailHref(id));
}

/** Campos do formulário de custo fixo, no formato do serviço. */
function recurringFromForm(formData: FormData): RecurringFields {
  return {
    type: text(formData, "type", 20) === FinancialEntryType.INCOME ? FinancialEntryType.INCOME : FinancialEntryType.EXPENSE,
    scope: parseFinanceScope(text(formData, "scope", 20)),
    description: text(formData, "description", 180),
    category: text(formData, "category", 80),
    counterparty: text(formData, "counterparty", 160),
    clientId: text(formData, "clientId", 50) || null,
    accountId: text(formData, "accountId", 50) || null,
    accountName: text(formData, "accountName", 60) || null,
    amountCents: amountToCents(text(formData, "amount", 24)),
    dayOfMonth: Number(text(formData, "dayOfMonth", 2)),
    notes: text(formData, "notes", 500) || null,
  };
}

export async function createRecurringEntryAction(formData: FormData) {
  await requireManagementUser();
  const result = await createRecurringEntry({ ...recurringFromForm(formData), startsOn: text(formData, "startsOn", 7) });
  if (!result.ok) go(LIST_HREF, { error: result.error });
  revalidateRecurring();
  go(LIST_HREF, { notice: "created" });
}

/** Salva a recorrência e leva as mudanças para as ocorrências a partir do mês escolhido. */
export async function updateRecurringEntryAction(formData: FormData) {
  await requireManagementUser();
  const id = text(formData, "id", 50);
  if (!id) redirect(LIST_HREF);
  const { type: _type, ...changes } = recurringFromForm(formData);
  void _type;
  const result = await updateRecurringEntry(id, changes, text(formData, "applyFrom", 7));
  if (!result.ok) {
    if (result.error === "Custo fixo não encontrado.") redirect(LIST_HREF);
    go(detailHref(id), { error: result.error });
  }
  revalidateRecurring(id);
  go(detailHref(id), { notice: "updated" });
}

/** Encerra a recorrência no mês escolhido: os meses seguintes deixam de existir. */
export async function endRecurringEntryAction(formData: FormData) {
  await requireManagementUser();
  const id = text(formData, "id", 50);
  if (!id) redirect(LIST_HREF);
  const result = await endRecurringEntry(id, text(formData, "endsOn", 7));
  if (!result.ok) {
    if (result.error === "Custo fixo não encontrado.") redirect(LIST_HREF);
    go(detailHref(id), { error: result.error });
  }
  revalidateRecurring(id);
  go(detailHref(id), { notice: "ended" });
}

/** Reativa: os meses depois do encerramento voltam a ser gerados. */
export async function reactivateRecurringEntryAction(formData: FormData) {
  await requireManagementUser();
  const id = text(formData, "id", 50);
  if (!id) redirect(LIST_HREF);
  const result = await reactivateRecurringEntry(id);
  if (!result.ok) {
    if (result.error === "Custo fixo não encontrado.") redirect(LIST_HREF);
    redirect(detailHref(id));
  }
  revalidateRecurring(id);
  go(detailHref(id), { notice: "reactivated" });
}
