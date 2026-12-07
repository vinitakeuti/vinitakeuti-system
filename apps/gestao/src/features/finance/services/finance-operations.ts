import { FinanceScope, FinancialEntryOrigin, FinancialEntryStatus, FinancialEntryType } from "@prisma/client";
import { prisma } from "@/lib/prisma";
import { recalculateFinancialEntry } from "@/features/finance/services/finance-ledger";
import { MAX_INSTALLMENTS } from "@/features/finance/services/installments";
import { rebuildInstallments, syncQuotePayments } from "@/features/finance/services/payment-plan";
import { applyRecurringChanges, currentMonthKey, ensureRecurringEntries, isMonthKey, monthKeyOf, monthStart, removeOccurrencesAfter, syncExpensePayment, type MonthKey } from "@/features/finance/services/recurring-entries";
import { MAX_ACCOUNTS, MAX_CATEGORIES_PER_GROUP, ensureFinanceCategory, resolveFinanceAccount } from "@/features/finance/services/finance-catalog";
import { financeDueDate, financePaymentDate, financialPaymentProblem, resolveCounterparty, type FinanceResult } from "@/features/finance/services/finance-service";
import { cleanCatalogName, parseFinanceScope, type FinanceScopeKey, type FinanceTypeKey } from "@/features/finance/types/finance-scope";

/**
 * Alterações do Financeiro além de criar e receber: quitar, cancelar e reabrir, editar lançamento, recebimento e parcela,
 * refazer a condição de pagamento, custos fixos e o cadastro de categorias e contas. As telas (ações de formulário) e o
 * conector do Claude usam estas mesmas regras; cada função valida a entrada e devolve um erro legível.
 */

const reais = (cents: number) => (cents / 100).toLocaleString("pt-BR", { style: "currency", currency: "BRL" });

/* Lançamentos */

/** Registra o que falta receber numa entrada em aberto (na data informada ou hoje) e a deixa recebida. */
export async function settleFinancialEntry(id: string, paidAt?: string | null): Promise<FinanceResult<{ amountCents: number }>> {
  const date = paidAt ? financePaymentDate(paidAt) : new Date();
  if (!date) return { ok: false, error: "Use uma data no formato AAAA-MM-DD." };
  const entry = await prisma.financialEntry.findUnique({ where: { id }, select: { type: true, status: true, amountCents: true, paidCents: true } });
  if (!entry) return { ok: false, error: "Lançamento não encontrado." };
  if (entry.type !== FinancialEntryType.INCOME) return { ok: false, error: "Saídas já contam como pagas na data do vencimento." };
  if (entry.status !== FinancialEntryStatus.PENDING) return { ok: false, error: entry.status === FinancialEntryStatus.CANCELLED ? "O lançamento está cancelado; reabra antes de quitar." : "Esta entrada já foi recebida." };
  const remaining = entry.amountCents - entry.paidCents;
  await prisma.$transaction(async (tx) => {
    if (remaining > 0) await tx.financialPayment.create({ data: { entryId: id, amountCents: remaining, paidAt: date } });
    await recalculateFinancialEntry(tx, id, { syncSale: true });
  });
  return { ok: true, amountCents: Math.max(0, remaining) };
}

/** Cancela uma entrada em aberto ou uma saída (que já conta como paga). O que foi recebido continua registrado. */
export async function cancelFinancialEntry(id: string): Promise<FinanceResult<{ type: FinancialEntryType }>> {
  const entry = await prisma.financialEntry.findUnique({ where: { id }, select: { type: true, status: true } });
  if (!entry) return { ok: false, error: "Lançamento não encontrado." };
  if (entry.status === FinancialEntryStatus.CANCELLED) return { ok: false, error: "O lançamento já está cancelado." };
  if (entry.type === FinancialEntryType.INCOME && entry.status !== FinancialEntryStatus.PENDING) return { ok: false, error: "Esta entrada já foi recebida por inteiro. Remova recebimentos antes de cancelar." };
  await prisma.financialEntry.update({ where: { id }, data: { status: FinancialEntryStatus.CANCELLED } });
  return { ok: true, type: entry.type };
}

/** Desfaz o cancelamento: a situação volta a seguir o que foi recebido (saídas voltam a contar como pagas no vencimento). */
export async function reopenFinancialEntry(id: string): Promise<FinanceResult<object>> {
  const reopened = await prisma.$transaction(async (tx) => {
    const changed = await tx.financialEntry.updateMany({ where: { id, status: FinancialEntryStatus.CANCELLED }, data: { status: FinancialEntryStatus.PENDING } });
    if (!changed.count) return false;
    await syncExpensePayment(tx, id);
    await recalculateFinancialEntry(tx, id, { syncSale: true });
    return true;
  });
  return reopened ? { ok: true } : { ok: false, error: "Só lançamentos cancelados podem ser reabertos." };
}

/**
 * O que mudar num lançamento; campo ausente (undefined) fica como está. Contraparte: `clientId` vincula um cliente
 * cadastrado; só `counterparty` grava um nome sem vínculo. Conta: `accountId` (cadastrada) ou `accountName` (nova ou
 * existente pelo nome); os dois vazios tiram a conta.
 */
export type FinancialEntryChanges = {
  description?: string;
  amountCents?: number;
  /** AAAA-MM-DD */
  dueDate?: string;
  category?: string;
  scope?: FinanceScopeKey;
  clientId?: string | null;
  counterparty?: string | null;
  accountId?: string | null;
  accountName?: string | null;
  notes?: string | null;
  paymentCondition?: string | null;
};

/**
 * Edita um lançamento. Parcelado, o valor esperado é a soma das parcelas e o vencimento é o da próxima: mudar um dos
 * dois é recusado (edite a parcela ou refaça a condição). Vendas vindas de proposta são sempre da empresa. Com `fromForm`,
 * esses dois casos mantêm os valores atuais em silêncio, como a tela sempre fez.
 */
export async function updateFinancialEntry(id: string, changes: FinancialEntryChanges, options: { fromForm?: boolean } = {}): Promise<FinanceResult<object>> {
  const entry = await prisma.financialEntry.findUnique({ where: { id }, select: { type: true, origin: true, scope: true, description: true, category: true, amountCents: true, paidCents: true, dueDate: true, _count: { select: { installments: true } } } });
  if (!entry) return { ok: false, error: "Lançamento não encontrado." };
  const planned = entry._count.installments > 0;
  const nextDue = changes.dueDate !== undefined ? financeDueDate(changes.dueDate) : entry.dueDate;
  if (planned) {
    const amountChanged = changes.amountCents !== undefined && changes.amountCents !== entry.amountCents;
    const dueChanged = changes.dueDate !== undefined && nextDue?.getTime() !== entry.dueDate.getTime();
    if (!options.fromForm && (amountChanged || dueChanged)) return { ok: false, error: "Este lançamento tem parcelas: o valor esperado é a soma delas e o vencimento é o da próxima. Edite uma parcela ou refaça a condição de pagamento." };
  } else if (!nextDue) return { ok: false, error: "Use um vencimento no formato AAAA-MM-DD." };
  const description = (changes.description ?? entry.description).trim().slice(0, 180);
  const expected = planned ? entry.amountCents : Math.round(changes.amountCents ?? entry.amountCents);
  const dueDate = planned || !nextDue ? entry.dueDate : nextDue;
  if (!description || !Number.isFinite(expected) || expected < 1) return { ok: false, error: "Preencha descrição, valor esperado e vencimento." };
  if (entry.type === FinancialEntryType.INCOME && expected < entry.paidCents) return { ok: false, error: `O valor esperado não pode ficar abaixo do que já foi recebido (${reais(entry.paidCents)}). Ajuste ou remova recebimentos primeiro.` };
  let scope: FinanceScope = entry.scope;
  if (changes.scope && changes.scope !== entry.scope) {
    if (entry.origin === FinancialEntryOrigin.QUOTE) {
      if (!options.fromForm) return { ok: false, error: "Vendas vindas de proposta são sempre da empresa." };
    } else scope = parseFinanceScope(changes.scope);
  }
  const party = changes.clientId !== undefined || changes.counterparty !== undefined ? await resolveCounterparty(changes.clientId, changes.counterparty) : null;
  if (party && !party.ok) return party;
  const account = changes.accountId !== undefined || changes.accountName !== undefined ? await resolveFinanceAccount(prisma, { accountId: changes.accountId, accountName: changes.accountName }) : null;
  if (account && !account.ok) return account;
  const category = await ensureFinanceCategory(prisma, scope, entry.type, changes.category ?? entry.category);
  await prisma.$transaction(async (tx) => {
    await tx.financialEntry.update({
      where: { id },
      data: {
        description, category, scope, amountCents: expected, dueDate,
        ...(party?.ok ? { counterparty: party.counterparty, clientId: party.clientId } : {}),
        ...(account?.ok ? { accountId: account.accountId } : {}),
        ...(changes.notes !== undefined ? { notes: changes.notes?.trim().slice(0, 500) || null } : {}),
        ...(changes.paymentCondition !== undefined ? { paymentCondition: entry.type === FinancialEntryType.INCOME ? changes.paymentCondition?.trim().slice(0, 80) || null : null } : {}),
      },
    });
    if (entry.type === FinancialEntryType.EXPENSE) await syncExpensePayment(tx, id);
    else await recalculateFinancialEntry(tx, id, { syncSale: true });
  });
  return { ok: true };
}

/* Recebimentos */

/** Corrige valor, data ou observação de um recebimento (campo ausente fica como está). Só entradas têm recebimentos editáveis. */
export async function updateFinancialPayment(paymentId: string, changes: { amountCents?: number; paidAt?: string; notes?: string | null }): Promise<FinanceResult<{ entryId: string }>> {
  const current = await prisma.financialPayment.findUnique({ where: { id: paymentId }, select: { entryId: true, amountCents: true, paidAt: true, notes: true } });
  if (!current) return { ok: false, error: "Recebimento não encontrado." };
  const amountCents = Math.round(changes.amountCents ?? current.amountCents);
  const paidAt = changes.paidAt !== undefined ? financePaymentDate(changes.paidAt) : current.paidAt;
  if (!Number.isFinite(amountCents) || amountCents < 1 || !paidAt) return { ok: false, error: "Informe o valor e a data do recebimento." };
  const problem = await financialPaymentProblem(current.entryId, amountCents, paymentId);
  if (problem) return { ok: false, error: problem };
  const notes = changes.notes !== undefined ? changes.notes?.trim().slice(0, 300) || null : current.notes;
  await prisma.$transaction(async (tx) => {
    await tx.financialPayment.update({ where: { id: paymentId }, data: { amountCents, paidAt, notes, fromSale: false } });
    await recalculateFinancialEntry(tx, current.entryId, { syncSale: true });
  });
  return { ok: true, entryId: current.entryId };
}

/** Remove um recebimento de uma entrada; o que falta receber volta a ficar em aberto. */
export async function deleteFinancialPayment(paymentId: string): Promise<FinanceResult<{ entryId: string; amountCents: number }>> {
  const current = await prisma.financialPayment.findUnique({ where: { id: paymentId }, select: { entryId: true, amountCents: true, entry: { select: { type: true } } } });
  if (!current) return { ok: false, error: "Recebimento não encontrado." };
  if (current.entry.type !== FinancialEntryType.INCOME) return { ok: false, error: "Saídas contam como pagas na data do vencimento; para tirar do caixa, cancele o lançamento." };
  await prisma.$transaction(async (tx) => {
    await tx.financialPayment.delete({ where: { id: paymentId } });
    await recalculateFinancialEntry(tx, current.entryId, { syncSale: true });
  });
  return { ok: true, entryId: current.entryId, amountCents: current.amountCents };
}

/* Parcelas e condição de pagamento */

/** Ajusta a data ou o valor de uma parcela; o valor esperado da entrada passa a ser a soma das parcelas. */
export async function updateFinancialInstallment(installmentId: string, changes: { dueDate?: string; amountCents?: number }): Promise<FinanceResult<{ entryId: string; totalCents: number }>> {
  const installment = await prisma.financialInstallment.findUnique({ where: { id: installmentId }, select: { entryId: true, dueDate: true, amountCents: true } });
  if (!installment) return { ok: false, error: "Parcela não encontrada." };
  const dueDate = changes.dueDate !== undefined ? financeDueDate(changes.dueDate) : installment.dueDate;
  const amountCents = Math.round(changes.amountCents ?? installment.amountCents);
  if (!dueDate || !Number.isFinite(amountCents) || amountCents < 1) return { ok: false, error: "Informe a data e o valor da parcela." };
  const [others, entry] = await Promise.all([
    prisma.financialInstallment.aggregate({ where: { entryId: installment.entryId, id: { not: installmentId } }, _sum: { amountCents: true } }),
    prisma.financialEntry.findUnique({ where: { id: installment.entryId }, select: { paidCents: true } }),
  ]);
  const total = (others._sum.amountCents ?? 0) + amountCents;
  if (!entry || total < entry.paidCents) return { ok: false, error: "A soma das parcelas não pode ficar abaixo do que já foi recebido." };
  await prisma.$transaction(async (tx) => {
    await tx.financialInstallment.update({ where: { id: installmentId }, data: { dueDate, amountCents } });
    await tx.financialEntry.update({ where: { id: installment.entryId }, data: { amountCents: total } });
    await recalculateFinancialEntry(tx, installment.entryId, { syncSale: true });
  });
  return { ok: true, entryId: installment.entryId, totalCents: total };
}

export type PaymentPlanInput = {
  totalCents: number;
  /** Parcelas do que falta. Sem ela, sai do valor de cada parcela (`monthlyCents`). */
  count?: number | null;
  /** Valor de cada parcela; a última fica com o resto. */
  monthlyCents?: number | null;
  dayOfMonth: number;
  firstMonth: MonthKey;
  paymentCondition?: string | null;
};

/**
 * Condição de pagamento de uma entrada: valor total, quantas parcelas (ou o valor de cada uma), dia do vencimento e
 * primeiro mês. O que já foi pago vira parcelas pagas; o restante é dividido nas parcelas seguintes.
 */
export async function saveFinancialPaymentPlan(entryId: string, input: PaymentPlanInput): Promise<FinanceResult<{ installments: number }>> {
  const entry = await prisma.financialEntry.findUnique({ where: { id: entryId }, select: { type: true, status: true, paidCents: true } });
  if (!entry || entry.type !== FinancialEntryType.INCOME || entry.status === FinancialEntryStatus.CANCELLED) return { ok: false, error: "Só entradas ativas têm condição de pagamento." };
  const totalCents = Math.round(input.totalCents);
  const dayOfMonth = Math.floor(input.dayOfMonth);
  const monthlyCents = input.monthlyCents && input.monthlyCents > 0 ? Math.round(input.monthlyCents) : null;
  if (!Number.isFinite(totalCents) || totalCents < 1) return { ok: false, error: "Informe o valor total da venda." };
  if (totalCents < entry.paidCents) return { ok: false, error: `O valor total não pode ficar abaixo do que já foi pago (${reais(entry.paidCents)}).` };
  const remaining = totalCents - entry.paidCents;
  const count = input.count ? Math.floor(input.count) : monthlyCents && remaining > 0 ? Math.ceil(remaining / monthlyCents) : NaN;
  if (remaining > 0 && (!Number.isInteger(count) || count < 1 || count > MAX_INSTALLMENTS)) return { ok: false, error: `Escolha de 1 a ${MAX_INSTALLMENTS} parcelas.` };
  if (remaining > 0 && count > remaining) return { ok: false, error: "O valor que falta é pequeno demais para tantas parcelas." };
  if (!Number.isInteger(dayOfMonth) || dayOfMonth < 1 || dayOfMonth > 31) return { ok: false, error: "Escolha o dia do vencimento (1 a 31)." };
  if (!isMonthKey(input.firstMonth)) return { ok: false, error: "Informe o mês da primeira parcela (AAAA-MM)." };
  const installments = await prisma.$transaction(async (tx) => {
    if (input.paymentCondition !== undefined) await tx.financialEntry.update({ where: { id: entryId }, data: { paymentCondition: input.paymentCondition?.trim().slice(0, 80) || null } });
    await rebuildInstallments(tx, entryId, { count: Number.isInteger(count) ? Math.max(1, count) : 1, monthlyCents, dayOfMonth, firstMonth: input.firstMonth }, totalCents);
    await recalculateFinancialEntry(tx, entryId, { syncSale: true });
    return tx.financialInstallment.count({ where: { entryId } });
  });
  return { ok: true, installments };
}

/** Traz para a entrada os pagamentos registrados na proposta comercial da venda. */
export async function importQuotePayments(entryId: string): Promise<FinanceResult<object>> {
  const entry = await prisma.financialEntry.findUnique({ where: { id: entryId }, select: { sourceKey: true } });
  const quoteId = entry?.sourceKey?.startsWith("quote:") ? entry.sourceKey.slice("quote:".length) : null;
  if (!quoteId) return { ok: false, error: "Este lançamento não veio de uma proposta." };
  await prisma.$transaction(async (tx) => {
    await syncQuotePayments(tx, quoteId);
    await recalculateFinancialEntry(tx, entryId, { syncSale: true });
  });
  return { ok: true };
}

/* Custos fixos (recorrências mensais) */

export type RecurringFields = {
  type: FinanceTypeKey;
  scope: FinanceScopeKey;
  description: string;
  category?: string | null;
  counterparty?: string | null;
  clientId?: string | null;
  accountId?: string | null;
  accountName?: string | null;
  amountCents: number;
  dayOfMonth: number;
  notes?: string | null;
};

async function recurringData(input: RecurringFields) {
  const description = input.description.trim().slice(0, 180);
  const amountCents = Math.round(input.amountCents);
  const dayOfMonth = Math.floor(input.dayOfMonth);
  if (!description || !Number.isFinite(amountCents) || amountCents < 1) return { ok: false as const, error: "Preencha descrição e valor." };
  if (!Number.isInteger(dayOfMonth) || dayOfMonth < 1 || dayOfMonth > 31) return { ok: false as const, error: "Escolha um dia de vencimento entre 1 e 31." };
  const party = await resolveCounterparty(input.clientId, input.counterparty);
  if (!party.ok) return party;
  const account = await resolveFinanceAccount(prisma, { accountId: input.accountId, accountName: input.accountName });
  if (!account.ok) return account;
  const type = input.type === FinancialEntryType.INCOME ? FinancialEntryType.INCOME : FinancialEntryType.EXPENSE;
  const scope = parseFinanceScope(input.scope);
  const category = await ensureFinanceCategory(prisma, scope, type, input.category);
  return { ok: true as const, data: { type, scope, description, category, counterparty: party.counterparty, clientId: party.clientId, accountId: account.accountId, amountCents, dayOfMonth, notes: input.notes?.trim().slice(0, 500) || null } };
}

/** Cadastra uma recorrência mensal (custo fixo ou entrada mensal) a partir de um mês; os meses são gerados na hora. */
export async function createRecurringEntry(input: RecurringFields & { startsOn?: MonthKey | null }): Promise<FinanceResult<{ id: string }>> {
  const prepared = await recurringData(input);
  if (!prepared.ok) return prepared;
  const month = isMonthKey(input.startsOn) ? input.startsOn : currentMonthKey();
  const created = await prisma.recurringEntry.create({ data: { ...prepared.data, startsOn: monthStart(month) }, select: { id: true } });
  await ensureRecurringEntries(month);
  return { ok: true, id: created.id };
}

/**
 * Altera uma recorrência e leva as mudanças para os meses a partir de `applyFrom` (padrão: o mês atual); os anteriores
 * ficam como estavam. Campo ausente fica como está. O tipo (entrada ou saída) não muda depois de criado.
 */
export async function updateRecurringEntry(id: string, changes: Partial<Omit<RecurringFields, "type">>, applyFrom?: MonthKey | null): Promise<FinanceResult<{ from: MonthKey }>> {
  const current = await prisma.recurringEntry.findUnique({ where: { id }, select: { type: true, scope: true, description: true, category: true, counterparty: true, clientId: true, accountId: true, amountCents: true, dayOfMonth: true, notes: true } });
  if (!current) return { ok: false, error: "Custo fixo não encontrado." };
  const partyChanged = changes.clientId !== undefined || changes.counterparty !== undefined;
  const accountChanged = changes.accountId !== undefined || changes.accountName !== undefined;
  const prepared = await recurringData({
    type: current.type,
    scope: changes.scope ?? current.scope,
    description: changes.description ?? current.description,
    category: changes.category ?? current.category,
    clientId: partyChanged ? changes.clientId : current.clientId,
    counterparty: partyChanged ? changes.counterparty : current.counterparty,
    accountId: accountChanged ? changes.accountId : current.accountId,
    accountName: accountChanged ? changes.accountName : null,
    amountCents: changes.amountCents ?? current.amountCents,
    dayOfMonth: changes.dayOfMonth ?? current.dayOfMonth,
    notes: changes.notes !== undefined ? changes.notes : current.notes,
  });
  if (!prepared.ok) return prepared;
  const from = isMonthKey(applyFrom) ? applyFrom : currentMonthKey();
  await prisma.$transaction(async (tx) => {
    await tx.recurringEntry.update({ where: { id }, data: { ...prepared.data, type: current.type } });
    await applyRecurringChanges(tx, id, from);
  });
  return { ok: true, from };
}

/** Encerra a recorrência no mês informado (padrão: o atual); os meses seguintes deixam de existir. */
export async function endRecurringEntry(id: string, lastMonth?: MonthKey | null): Promise<FinanceResult<{ last: MonthKey }>> {
  const template = await prisma.recurringEntry.findUnique({ where: { id }, select: { startsOn: true } });
  if (!template) return { ok: false, error: "Custo fixo não encontrado." };
  const month = isMonthKey(lastMonth) ? lastMonth : currentMonthKey();
  if (month < monthKeyOf(template.startsOn)) return { ok: false, error: "O último mês não pode ser anterior ao início da recorrência." };
  await prisma.$transaction(async (tx) => {
    await tx.recurringEntry.update({ where: { id }, data: { endsOn: monthStart(month) } });
    await removeOccurrencesAfter(tx, id, month);
  });
  return { ok: true, last: month };
}

/** Reativa uma recorrência encerrada: os meses depois do encerramento voltam a ser gerados. */
export async function reactivateRecurringEntry(id: string): Promise<FinanceResult<object>> {
  const template = await prisma.recurringEntry.findUnique({ where: { id }, select: { endsOn: true, generatedThrough: true } });
  if (!template) return { ok: false, error: "Custo fixo não encontrado." };
  if (!template.endsOn) return { ok: false, error: "Este custo fixo já está ativo." };
  const resumeAfter = template.generatedThrough && template.generatedThrough < template.endsOn ? template.generatedThrough : template.endsOn;
  await prisma.recurringEntry.update({ where: { id }, data: { endsOn: null, generatedThrough: resumeAfter } });
  await ensureRecurringEntries();
  return { ok: true };
}

/* Categorias e contas */

export async function createFinanceCategory(input: { scope: FinanceScopeKey; type: FinanceTypeKey; name: string }): Promise<FinanceResult<{ id: string; name: string }>> {
  const scope = parseFinanceScope(input.scope);
  const type = input.type === FinancialEntryType.EXPENSE ? FinancialEntryType.EXPENSE : FinancialEntryType.INCOME;
  const name = cleanCatalogName(input.name, 80);
  if (!name) return { ok: false, error: "Digite o nome da categoria." };
  const exists = await prisma.financeCategory.findFirst({ where: { scope, type, name: { equals: name, mode: "insensitive" } }, select: { id: true } });
  if (exists) return { ok: false, error: `A categoria "${name}" já existe nesta lista.` };
  if (await prisma.financeCategory.count({ where: { scope, type } }) >= MAX_CATEGORIES_PER_GROUP) return { ok: false, error: `Limite de ${MAX_CATEGORIES_PER_GROUP} categorias por lista.` };
  const created = await prisma.financeCategory.create({ data: { scope, type, name }, select: { id: true } });
  return { ok: true, id: created.id, name };
}

/**
 * Renomeia a categoria e os lançamentos e custos fixos que usam o nome antigo. Se o novo nome já existir na mesma lista
 * (mesmo escopo e tipo), as duas viram uma só e os lançamentos passam para a existente.
 */
export async function renameFinanceCategory(id: string, rawName: string): Promise<FinanceResult<{ name: string; merged: boolean; scope: FinanceScope; type: FinancialEntryType; changed: number }>> {
  const name = cleanCatalogName(rawName, 80);
  const category = await prisma.financeCategory.findUnique({ where: { id }, select: { id: true, scope: true, type: true, name: true } });
  if (!category) return { ok: false, error: "Categoria não encontrada." };
  if (!name) return { ok: false, error: "Digite o novo nome da categoria." };
  if (name === category.name) return { ok: true, name, merged: false, scope: category.scope, type: category.type, changed: 0 };
  const target = await prisma.financeCategory.findFirst({ where: { scope: category.scope, type: category.type, name: { equals: name, mode: "insensitive" }, id: { not: category.id } }, select: { id: true, name: true } });
  const finalName = target?.name ?? name;
  const where = { scope: category.scope, type: category.type, category: category.name };
  const changed = await prisma.$transaction(async (tx) => {
    const entries = await tx.financialEntry.updateMany({ where, data: { category: finalName } });
    await tx.recurringEntry.updateMany({ where, data: { category: finalName } });
    if (target) await tx.financeCategory.delete({ where: { id: category.id } });
    else await tx.financeCategory.update({ where: { id: category.id }, data: { name: finalName } });
    return entries.count;
  });
  return { ok: true, name: finalName, merged: Boolean(target), scope: category.scope, type: category.type, changed };
}

/** Tira a categoria da lista de sugestões. Lançamentos que já usam o nome continuam com ele. */
export async function deleteFinanceCategory(id: string): Promise<FinanceResult<{ scope: FinanceScope; type: FinancialEntryType; name: string }>> {
  const category = await prisma.financeCategory.findUnique({ where: { id }, select: { scope: true, type: true, name: true } });
  if (!category) return { ok: false, error: "Categoria não encontrada." };
  await prisma.financeCategory.delete({ where: { id } });
  return { ok: true, ...category };
}

/** Cadastra uma conta; se existir arquivada com o mesmo nome, ela volta a valer. */
export async function createFinanceAccount(rawName: string): Promise<FinanceResult<{ id: string; name: string; restored: boolean }>> {
  const name = cleanCatalogName(rawName, 60);
  if (!name) return { ok: false, error: "Digite o nome da conta." };
  const exists = await prisma.financeAccount.findFirst({ where: { name: { equals: name, mode: "insensitive" } }, select: { id: true, name: true, archivedAt: true } });
  if (exists && !exists.archivedAt) return { ok: false, error: `A conta "${exists.name}" já existe.` };
  if (exists) {
    await prisma.financeAccount.update({ where: { id: exists.id }, data: { archivedAt: null } });
    return { ok: true, id: exists.id, name: exists.name, restored: true };
  }
  if (await prisma.financeAccount.count() >= MAX_ACCOUNTS) return { ok: false, error: `Limite de ${MAX_ACCOUNTS} contas.` };
  const created = await prisma.financeAccount.create({ data: { name }, select: { id: true } });
  return { ok: true, id: created.id, name, restored: false };
}

export async function renameFinanceAccount(id: string, rawName: string): Promise<FinanceResult<{ name: string }>> {
  const name = cleanCatalogName(rawName, 60);
  if (!id || !name) return { ok: false, error: "Digite o novo nome da conta." };
  const clash = await prisma.financeAccount.findFirst({ where: { name: { equals: name, mode: "insensitive" }, id: { not: id } }, select: { id: true } });
  if (clash) return { ok: false, error: `Já existe uma conta chamada "${name}".` };
  const updated = await prisma.financeAccount.updateMany({ where: { id }, data: { name } });
  return updated.count ? { ok: true, name } : { ok: false, error: "Conta não encontrada." };
}

/** Arquivada, a conta sai do formulário e continua nos lançamentos que já a usam. */
export async function setFinanceAccountArchived(id: string, archived: boolean): Promise<FinanceResult<object>> {
  const updated = id ? await prisma.financeAccount.updateMany({ where: { id }, data: { archivedAt: archived ? new Date() : null } }) : { count: 0 };
  return updated.count ? { ok: true } : { ok: false, error: "Conta não encontrada." };
}

/** Só contas sem nenhum lançamento ou custo fixo podem ser excluídas; as demais são arquivadas. */
export async function deleteFinanceAccount(id: string): Promise<FinanceResult<object>> {
  const account = id ? await prisma.financeAccount.findUnique({ where: { id }, select: { _count: { select: { entries: true, recurring: true } } } }) : null;
  if (!account) return { ok: false, error: "Conta não encontrada." };
  if (account._count.entries + account._count.recurring > 0) return { ok: false, error: "Esta conta já tem lançamentos. Arquive em vez de excluir." };
  await prisma.financeAccount.delete({ where: { id } });
  return { ok: true };
}
