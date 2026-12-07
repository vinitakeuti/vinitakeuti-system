import { revalidatePath } from "next/cache";
import { s } from "@/features/ai/tools/schema";
import { cancelStaleEntryCharges } from "@/features/integrations/services/asaas-charges";
import { ensureRecurringEntries } from "@/features/finance/services/recurring-entries";

/** Partes comuns às ferramentas do Financeiro (as da Eliza e as exclusivas do conector do Claude). */

/** As telas do Financeiro são renderizadas no servidor; depois de uma alteração pela IA, a próxima visita já mostra o novo dado. */
export function refreshFinance(entryId?: string) {
  try {
    revalidatePath("/financeiro");
    revalidatePath("/financeiro/custos-fixos");
    revalidatePath("/financeiro/receber");
    revalidatePath("/financeiro/condicoes");
    revalidatePath("/financeiro/categorias");
    revalidatePath("/vendas");
    revalidatePath("/");
    if (entryId) revalidatePath(`/financeiro/lancamentos/${entryId}`);
  } catch { /* fora de uma requisição (agendador): as páginas são dinâmicas e leem o banco na próxima visita */ }
}

/**
 * Depois de receber, quitar, cancelar ou mudar valores de uma venda, cancela já a cobrança do Asaas que deixou de valer,
 * para o cliente não pagar duas vezes. Uma falha aqui não desfaz a alteração: o ciclo de cobranças tenta de novo.
 */
export async function cancelStaleChargesSafely(entryId: string) {
  try {
    await cancelStaleEntryCharges(entryId);
  } catch { /* o ciclo de cobranças (a cada 30 minutos) tenta de novo */ }
}

/**
 * Os meses dos custos fixos são gerados quando alguém abre o Financeiro. Antes de consultar, a IA garante que existam até o
 * mês final do período pedido (no mínimo o atual, no máximo 24 meses à frente); quando já existem, é só uma consulta.
 */
export async function ensureFinanceMonths(until?: string | null) {
  await ensureRecurringEntries(until && /^\d{4}-\d{2}/.test(until) ? until.slice(0, 7) : null);
}

/** "empresa" ou "pessoal" (sem valor: os dois, nas consultas; empresa, ao lançar). */
export const scopeInput = s.optional(s.enum(["empresa", "pessoal"] as const, { description: "Dinheiro da empresa ou pessoal. Sem valor: os dois (consultas) ou empresa (novo lançamento)." }));
export const scopeOf = (value?: "empresa" | "pessoal") => (value === "pessoal" ? "PERSONAL" as const : value === "empresa" ? "BUSINESS" as const : undefined);
export const scopeName = (scope: string) => (scope === "PERSONAL" ? "pessoal" : "empresa");
export const typeName = (type: string) => (type === "INCOME" ? "entrada" : "saida");
