import { FinancialEntryType } from "@prisma/client";
import { defineTool, day, reais, todayIso } from "@/features/ai/tools/tool";
import { object, s } from "@/features/ai/tools/schema";
import { cancelStaleChargesSafely, ensureFinanceMonths, refreshFinance, scopeInput, scopeName, scopeOf, typeName } from "@/features/ai/tools/finance-shared";
import { FINANCE_REPORT_GROUPS, financeEntryStatusLabel, getConditionSummary, getFinanceCatalogOverview, getFinanceReport, getFinancialEntryDetail, getRecurringEntryDetail, getRecurringSummary, getSeriesEntries, listConditionEntries, listOpenInstallments, listPaymentConditions, listRecurringEntries } from "@/features/finance/queries/finance-queries";
import { allocateInstallments } from "@/features/finance/services/installments";
import { currentPlanParams } from "@/features/finance/services/payment-plan";
import { cancelFinancialEntry, createFinanceAccount, createFinanceCategory, createRecurringEntry, deleteFinanceAccount, deleteFinanceCategory, deleteFinancialPayment, endRecurringEntry, importQuotePayments, reactivateRecurringEntry, renameFinanceAccount, renameFinanceCategory, reopenFinancialEntry, saveFinancialPaymentPlan, setFinanceAccountArchived, settleFinancialEntry, updateFinancialEntry, updateFinancialInstallment, updateFinancialPayment, updateRecurringEntry } from "@/features/finance/services/finance-operations";

/**
 * O Financeiro completo para a Eliza, o WhatsApp do dono e o conector do Claude: detalhe e relatórios, editar, quitar,
 * cancelar e reabrir lançamentos, recebimentos e parcelas, custos fixos, categorias e contas. As regras são as mesmas
 * das telas (features/finance/services/finance-operations).
 */

/** Lista do que muda, para o resumo da confirmação. */
const changes = (parts: Array<string | number | false | null | undefined>) => parts.filter(Boolean).join(", ")

const month = (options: { description?: string } = {}) => s.string({ max: 7, pattern: /^\d{4}-(0[1-9]|1[0-2])$/, description: `${options.description ?? "Mês"} no formato AAAA-MM.` });
const entryLink = (id: string) => `/financeiro/lancamentos/${id}`;
const recurringLink = (id: string) => `/financeiro/custos-fixos/${id}`;
const installmentState = { paid: "paga", partial: "paga em parte", open: "em aberto" } as const;

function currentMonthRange() {
  const today = todayIso();
  const [year, monthNumber] = today.split("-").map(Number);
  return { from: `${today.slice(0, 7)}-01`, to: `${today.slice(0, 7)}-${String(new Date(Date.UTC(year, monthNumber, 0)).getUTCDate()).padStart(2, "0")}` };
}

function paymentSource(payment: { fromSale: boolean; fromQuote: boolean; chargeId: string | null }) {
  if (payment.chargeId) return "asaas";
  if (payment.fromQuote) return "proposta";
  if (payment.fromSale) return "venda";
  return "manual";
}

const editableFields = ["observacoes", "contraparte", "conta", "condicao_pagamento"] as const;
const clearLabel: Record<(typeof editableFields)[number], string> = { observacoes: "observações", contraparte: "contraparte", conta: "conta", condicao_pagamento: "condição de pagamento" };

export const financeAdminTools = [
  /* Consultas */

  defineTool({
    name: "financeiro_detalhe_lancamento",
    title: "Detalhe do lançamento",
    description: "Tudo sobre um lançamento: valores, situação, categoria, conta, contraparte e cliente, as parcelas (com id e quanto falta em cada uma), os recebimentos (com id), a série de uma compra parcelada e o custo fixo de origem. Use antes de editar parcelas ou recebimentos.",
    scopes: ["owner"],
    mutates: false,
    input: object({ lancamento_id: s.id() }),
    async run(input) {
      const entry = await getFinancialEntryDetail(input.lancamento_id);
      if (!entry) return { erro: "Lançamento não encontrado." };
      const series = entry.seriesId ? await getSeriesEntries(entry.seriesId) : [];
      const income = entry.type === FinancialEntryType.INCOME;
      return {
        id: entry.id,
        tipo: typeName(entry.type),
        situacao: financeEntryStatusLabel(entry),
        descricao: entry.description,
        escopo: scopeName(entry.scope),
        categoria: entry.category,
        conta: entry.account ? { id: entry.account.id, nome: entry.account.name } : null,
        contraparte: entry.counterparty,
        cliente: entry.client ? { id: entry.client.id, nome: entry.client.name, empresa: entry.client.company } : null,
        valor_esperado: reais(entry.amountCents),
        [income ? "recebido" : "pago"]: reais(entry.paidCents),
        falta: entry.status === "CANCELLED" ? reais(0) : reais(Math.max(0, entry.amountCents - entry.paidCents)),
        vencimento: day(entry.dueDate),
        realizado_em: day(entry.settledAt),
        criado_em: day(entry.createdAt),
        observacoes: entry.notes,
        condicao_pagamento: entry.paymentCondition,
        origem: entry.origin === "QUOTE" ? "venda de proposta" : "manual",
        custo_fixo: entry.recurringEntry ? { id: entry.recurringEntry.id, descricao: entry.recurringEntry.description } : null,
        parcelas: allocateInstallments(entry.installments, entry.paidCents).map((item) => ({ id: item.id, numero: item.number, vencimento: day(item.dueDate), valor: reais(item.amountCents), situacao: installmentState[item.state], falta: reais(item.remaining) })),
        recebimentos: income ? entry.payments.map((payment) => ({ id: payment.id, valor: reais(payment.amountCents), data: day(payment.paidAt), observacoes: payment.notes, origem: paymentSource(payment) })) : undefined,
        compra_parcelada: series.length > 1 ? series.map((item) => ({ id: item.id, descricao: item.description, valor: reais(item.amountCents), vencimento: day(item.dueDate), cancelada: item.status === "CANCELLED" })) : undefined,
        link: entryLink(entry.id),
      };
    },
  }),

  defineTool({
    name: "financeiro_relatorio",
    title: "Relatório do Financeiro",
    description: "Soma entradas e saídas de um período agrupadas por categoria, mês, conta, contraparte ou escopo, direto no banco (até 100 grupos). Base \"realizado\" (padrão): pelo dia de cada recebimento e pagamento; saídas contam na data do vencimento, então um período futuro mostra as saídas programadas. Base \"a_receber\": o que falta receber das parcelas que vencem no período. Use para perguntas como \"quanto gastei com marketing este ano\", \"gastos por mês\" ou \"quem mais me pagou\". Sem datas: o mês atual.",
    scopes: ["owner"],
    mutates: false,
    input: object({
      agrupar_por: s.enum(FINANCE_REPORT_GROUPS),
      de: s.optional(s.date({ description: "Início do período" })),
      ate: s.optional(s.date({ description: "Fim do período" })),
      base: s.optional(s.enum(["realizado", "a_receber"] as const)),
      tipo: s.optional(s.enum(["entrada", "saida"] as const, { description: "Só na base realizado" })),
      escopo: scopeInput,
    }),
    async run(input) {
      const range = currentMonthRange();
      const from = input.de ?? range.from;
      const to = input.ate ?? range.to;
      if (from > to) return { erro: "O início do período vem depois do fim." };
      const basis = input.base ?? "realizado";
      await ensureFinanceMonths(to);
      const report = await getFinanceReport({ from, to, group: input.agrupar_por, basis, type: input.tipo === "entrada" ? FinancialEntryType.INCOME : input.tipo === "saida" ? FinancialEntryType.EXPENSE : undefined, scope: scopeOf(input.escopo) });
      const receivable = basis === "a_receber";
      return {
        periodo: { de: from, ate: to },
        base: basis,
        escopo: input.escopo ?? "empresa e pessoal",
        grupos: report.groups.map((row) => receivable
          ? { [input.agrupar_por]: row.key, a_receber: reais(row.income), lancamentos: row.count }
          : { [input.agrupar_por]: row.key, entradas: reais(row.income), saidas: reais(row.expense), saldo: reais(row.income - row.expense), lancamentos: row.count }),
        total: receivable ? { a_receber: reais(report.totals.income) } : { entradas: reais(report.totals.income), saidas: reais(report.totals.expense), saldo: reais(report.totals.income - report.totals.expense) },
        ...(report.truncated ? { aviso: "Há mais de 100 grupos; o total soma só os mostrados. Reduza o período ou filtre." } : {}),
      };
    },
  }),

  defineTool({
    name: "financeiro_parcelas_a_receber",
    title: "Parcelas a receber",
    description: "Parcelas a receber, uma por linha, das atrasadas para as mais distantes, com o que falta em cada uma e se é a próxima da venda (só a próxima pode ser baixada). Traz o total em aberto e o atrasado. Filtra por cliente ou texto; 50 por página.",
    scopes: ["owner"],
    mutates: false,
    input: object({ cliente_id: s.optional(s.id()), busca: s.optional(s.string({ max: 120 })), cursor: s.optional(s.string({ max: 120, description: "proxima_pagina da resposta anterior" })) }),
    async run(input) {
      const result = await listOpenInstallments({ clientId: input.cliente_id, query: input.busca, cursor: input.cursor });
      return {
        total_em_aberto: reais(result.totals.open),
        parcelas_em_aberto: result.totals.openCount,
        atrasado: reais(result.totals.overdue),
        parcelas_atrasadas: result.totals.overdueCount,
        parcelas: result.data.map((item) => ({ lancamento_id: item.entryId, descricao: item.description, cliente: item.counterparty, parcela: `${item.number}/${item.total}`, vencimento: day(item.dueDate), valor: reais(item.amountCents), falta: reais(item.remaining), atrasada: item.overdue, proxima_da_venda: item.isNext, cobranca_asaas: item.charge?.invoiceUrl ?? null })),
        proxima_pagina: result.nextCursor,
      };
    },
  }),

  defineTool({
    name: "financeiro_categorias_e_contas",
    title: "Categorias e contas",
    description: "Categorias cadastradas (por escopo e tipo, com id e quantos lançamentos usam cada uma) e contas bancárias (com id, se estão arquivadas e quanto são usadas). Use para achar o id antes de renomear, juntar, arquivar ou excluir, ou para filtrar lançamentos por conta.",
    scopes: ["owner"],
    mutates: false,
    input: object({}),
    async run() {
      const catalog = await getFinanceCatalogOverview();
      return {
        categorias: catalog.categories.map((item) => ({ id: item.id, nome: item.name, escopo: scopeName(item.scope), tipo: typeName(item.type), lancamentos: item.entries })),
        contas: catalog.accounts.map((item) => ({ id: item.id, nome: item.name, arquivada: item.archived, lancamentos: item.entries, custos_fixos: item.recurring })),
      };
    },
  }),

  defineTool({
    name: "financeiro_custos_fixos",
    title: "Custos fixos",
    description: "Recorrências mensais cadastradas (custos fixos e entradas mensais), ativas primeiro, com valor, dia do vencimento, início e fim, mais o total mensal das ativas.",
    scopes: ["owner"],
    mutates: false,
    input: object({}),
    async run() {
      await ensureFinanceMonths();
      const [items, summary] = await Promise.all([listRecurringEntries(), getRecurringSummary()]);
      return {
        total_mensal: { saidas: reais(summary.expense), custos_ativos: summary.expenseCount, entradas: reais(summary.income), entradas_ativas: summary.incomeCount },
        recorrencias: items.map((item) => ({ id: item.id, tipo: typeName(item.type), escopo: scopeName(item.scope), descricao: item.description, categoria: item.category, contraparte: item.counterparty, conta: item.account?.name ?? null, valor: reais(item.amountCents), dia: item.dayOfMonth, inicio: day(item.startsOn)?.slice(0, 7), ultimo_mes: item.endsOn ? day(item.endsOn)?.slice(0, 7) : null, ativa: !item.endsOn || (day(item.endsOn) ?? "") >= todayIso().slice(0, 7) })),
      };
    },
  }),

  defineTool({
    name: "financeiro_detalhe_custo_fixo",
    title: "Detalhe do custo fixo",
    description: "Um custo fixo (ou entrada mensal) com os dados e os meses gerados mais recentes (id de cada lançamento do mês).",
    scopes: ["owner"],
    mutates: false,
    input: object({ custo_fixo_id: s.id() }),
    async run(input) {
      await ensureFinanceMonths();
      const item = await getRecurringEntryDetail(input.custo_fixo_id);
      if (!item) return { erro: "Custo fixo não encontrado." };
      return {
        id: item.id, tipo: typeName(item.type), escopo: scopeName(item.scope), descricao: item.description, categoria: item.category, contraparte: item.counterparty,
        cliente: item.client ? { id: item.client.id, nome: item.client.name } : null, conta: item.account ? { id: item.account.id, nome: item.account.name } : null,
        valor: reais(item.amountCents), dia: item.dayOfMonth, inicio: day(item.startsOn)?.slice(0, 7), ultimo_mes: item.endsOn ? day(item.endsOn)?.slice(0, 7) : null, observacoes: item.notes,
        meses: item.entries.map((entry) => ({ lancamento_id: entry.id, vencimento: day(entry.dueDate), valor: reais(entry.amountCents), situacao: financeEntryStatusLabel(entry) })),
        link: recurringLink(item.id),
      };
    },
  }),

  defineTool({
    name: "financeiro_condicoes_especiais",
    title: "Vendas com condição especial",
    description: "Entradas com condição especial de pagamento (ex.: \"Mensal no Pix\"), pela próxima cobrança, com totais e atrasos. Situação: em_aberto (padrão), quitadas ou todas. Traz também as condições já usadas.",
    scopes: ["owner"],
    mutates: false,
    input: object({ condicao: s.optional(s.string({ max: 80 })), situacao: s.optional(s.enum(["em_aberto", "quitadas", "todas"] as const)), busca: s.optional(s.string({ max: 120 })), cursor: s.optional(s.id()) }),
    async run(input) {
      const filters = { condition: input.condicao, status: input.situacao === "quitadas" ? "quitadas" : input.situacao === "todas" ? "todas" : undefined, query: input.busca };
      const [list, summary, conditions] = await Promise.all([listConditionEntries({ ...filters, cursor: input.cursor }), getConditionSummary(filters), listPaymentConditions()]);
      return {
        condicoes_usadas: conditions.map((item) => ({ nome: item.name, vendas: item.count })),
        totais: { vendas: summary.count, esperado: reais(summary.expected), recebido: reais(summary.received), falta: reais(summary.remaining), com_atraso: summary.lateCount, atrasado: reais(summary.lateAmount) },
        vendas: list.data.map((entry) => ({ lancamento_id: entry.id, descricao: entry.description, cliente: entry.counterparty, condicao: entry.paymentCondition, valor: reais(entry.amountCents), recebido: reais(entry.paidCents), proximo_vencimento: day(entry.dueDate), parcelas: entry.installments.length || undefined, quitada: entry.status === "SETTLED" })),
        proxima_pagina: list.nextCursor,
      };
    },
  }),

  /* Lançamentos */

  defineTool({
    name: "financeiro_editar_lancamento",
    title: "Editar lançamento",
    description: "Edita um lançamento; só os campos enviados mudam. cliente_id vincula um cliente cadastrado (o nome dele vira a contraparte); contraparte grava só um nome, sem vínculo. conta é o nome da conta (cadastrada na hora se não existir). Para apagar observações, contraparte, conta ou condição de pagamento, liste o campo em \"limpar\". Lançamento com parcelas: valor e vencimento vêm das parcelas (use financeiro_editar_parcela ou financeiro_refazer_parcelas). Venda de proposta é sempre da empresa. Saída editada continua contando como paga no vencimento.",
    scopes: ["owner"],
    mutates: true,
    idempotent: true,
    summarize: (input) => `Editar o lançamento ${input.lancamento_id}: ${changes([input.descricao && `descrição "${input.descricao}"`, input.valor && `valor ${reais(input.valor)}`, input.vencimento && `vencimento ${input.vencimento}`, input.categoria && `categoria ${input.categoria}`, input.escopo && `escopo ${input.escopo}`, input.cliente_id && `cliente ${input.cliente_id}`, input.contraparte && `contraparte ${input.contraparte}`, input.conta && `conta ${input.conta}`, input.observacoes && "observações", input.condicao_pagamento && `condição ${input.condicao_pagamento}`, input.limpar?.length && `apagar ${input.limpar.map((field) => clearLabel[field]).join(", ")}`])}`,
    input: object({
      lancamento_id: s.id(),
      descricao: s.optional(s.string({ min: 2, max: 180 })),
      valor: s.optional(s.money({ description: "Valor esperado" })),
      vencimento: s.optional(s.date({ description: "Vencimento (ou data do gasto)" })),
      categoria: s.optional(s.string({ max: 80 })),
      escopo: scopeInput,
      cliente_id: s.optional(s.id({ description: "Cliente cadastrado (clientes_buscar)" })),
      contraparte: s.optional(s.string({ max: 160, description: "Nome sem cadastro (fornecedor, pessoa)" })),
      conta: s.optional(s.string({ max: 60, description: "Nome da conta bancária" })),
      observacoes: s.optional(s.string({ max: 500 })),
      condicao_pagamento: s.optional(s.string({ max: 80, description: "Só entradas: condição combinada (ex.: Mensal no Pix)" })),
      limpar: s.optional(s.enumList(editableFields, { description: "Campos a apagar" })),
    }),
    async run(input) {
      const clear = new Set(input.limpar ?? []);
      const result = await updateFinancialEntry(input.lancamento_id, {
        description: input.descricao,
        amountCents: input.valor,
        dueDate: input.vencimento,
        category: input.categoria,
        scope: scopeOf(input.escopo),
        ...(input.cliente_id ? { clientId: input.cliente_id, counterparty: null } : input.contraparte ? { clientId: null, counterparty: input.contraparte } : clear.has("contraparte") ? { clientId: null, counterparty: null } : {}),
        ...(input.conta ? { accountId: null, accountName: input.conta } : clear.has("conta") ? { accountId: null, accountName: null } : {}),
        ...(input.observacoes ? { notes: input.observacoes } : clear.has("observacoes") ? { notes: null } : {}),
        ...(input.condicao_pagamento ? { paymentCondition: input.condicao_pagamento } : clear.has("condicao_pagamento") ? { paymentCondition: null } : {}),
      });
      if (!result.ok) return { erro: result.error };
      if (input.valor !== undefined) await cancelStaleChargesSafely(input.lancamento_id);
      refreshFinance(input.lancamento_id);
      return { feito: true, link: entryLink(input.lancamento_id) };
    },
  }),

  defineTool({
    name: "financeiro_quitar_entrada",
    title: "Quitar entrada",
    description: "Registra de uma vez tudo o que falta receber numa entrada em aberto e a deixa recebida (sem enviar recibo por e-mail). Sem data: hoje. Para um valor parcial use financeiro_registrar_recebimento.",
    scopes: ["owner"],
    mutates: true,
    summarize: (input) => `Registrar tudo o que falta receber da entrada ${input.lancamento_id}, ${input.data ? `em ${input.data}` : "com a data de hoje"}`,
    input: object({ lancamento_id: s.id(), data: s.optional(s.date({ description: "Data do recebimento" })) }),
    async run(input) {
      const result = await settleFinancialEntry(input.lancamento_id, input.data);
      if (!result.ok) return { erro: result.error };
      await cancelStaleChargesSafely(input.lancamento_id);
      refreshFinance(input.lancamento_id);
      return { feito: true, valor_registrado: reais(result.amountCents) };
    },
  }),

  defineTool({
    name: "financeiro_cancelar_lancamento",
    title: "Cancelar lançamento",
    description: "Cancela uma entrada em aberto ou uma saída: sai das contas e dos totais. Recebimentos já registrados continuam no histórico. Cancelar uma venda também cancela a cobrança aberta no Asaas. Dá para desfazer com financeiro_reabrir_lancamento.",
    scopes: ["owner"],
    mutates: true,
    destructive: true,
    idempotent: true,
    openWorld: true,
    summarize: (input) => `Cancelar o lançamento ${input.lancamento_id} (sai das contas; dá para reabrir)`,
    input: object({ lancamento_id: s.id() }),
    async run(input) {
      const result = await cancelFinancialEntry(input.lancamento_id);
      if (!result.ok) return { erro: result.error };
      if (result.type === FinancialEntryType.INCOME) await cancelStaleChargesSafely(input.lancamento_id);
      refreshFinance(input.lancamento_id);
      return { feito: true };
    },
  }),

  defineTool({
    name: "financeiro_reabrir_lancamento",
    title: "Reabrir lançamento cancelado",
    description: "Desfaz o cancelamento de um lançamento: a situação volta a seguir o que foi recebido, e uma saída volta a contar como paga no vencimento.",
    scopes: ["owner"],
    mutates: true,
    idempotent: true,
    summarize: (input) => `Reabrir o lançamento cancelado ${input.lancamento_id}`,
    input: object({ lancamento_id: s.id() }),
    async run(input) {
      const result = await reopenFinancialEntry(input.lancamento_id);
      if (!result.ok) return { erro: result.error };
      refreshFinance(input.lancamento_id);
      return { feito: true };
    },
  }),

  /* Recebimentos e parcelas */

  defineTool({
    name: "financeiro_editar_recebimento",
    title: "Editar recebimento",
    description: "Corrige valor, data ou observação de um recebimento de uma entrada (o id vem de financeiro_detalhe_lancamento). Só os campos enviados mudam; a soma não pode passar do valor esperado.",
    scopes: ["owner"],
    mutates: true,
    idempotent: true,
    summarize: (input) => `Corrigir o recebimento ${input.recebimento_id}: ${changes([input.valor && `valor ${reais(input.valor)}`, input.data && `data ${input.data}`, input.observacoes && `observação "${input.observacoes}"`])}`,
    input: object({ recebimento_id: s.id(), valor: s.optional(s.money()), data: s.optional(s.date({ description: "Data do recebimento" })), observacoes: s.optional(s.string({ max: 300 })) }),
    async run(input) {
      const result = await updateFinancialPayment(input.recebimento_id, { amountCents: input.valor, paidAt: input.data, notes: input.observacoes });
      if (!result.ok) return { erro: result.error };
      await cancelStaleChargesSafely(result.entryId);
      refreshFinance(result.entryId);
      return { feito: true, lancamento_id: result.entryId };
    },
  }),

  defineTool({
    name: "financeiro_remover_recebimento",
    title: "Remover recebimento",
    description: "Remove um recebimento registrado por engano numa entrada; o valor volta a ficar em aberto. Saídas não têm recebimentos para remover: cancele o lançamento.",
    scopes: ["owner"],
    mutates: true,
    destructive: true,
    summarize: (input) => `Remover o recebimento ${input.recebimento_id} (o valor volta a ficar em aberto)`,
    input: object({ recebimento_id: s.id() }),
    async run(input) {
      const result = await deleteFinancialPayment(input.recebimento_id);
      if (!result.ok) return { erro: result.error };
      refreshFinance(result.entryId);
      return { feito: true, lancamento_id: result.entryId, valor_removido: reais(result.amountCents) };
    },
  }),

  defineTool({
    name: "financeiro_editar_parcela",
    title: "Editar parcela",
    description: "Muda a data ou o valor de uma parcela (o id vem de financeiro_detalhe_lancamento). O valor esperado da entrada passa a ser a soma das parcelas, que não pode ficar abaixo do já recebido.",
    scopes: ["owner"],
    mutates: true,
    idempotent: true,
    summarize: (input) => `Mudar a parcela ${input.parcela_id}: ${changes([input.vencimento && `vencimento ${input.vencimento}`, input.valor && `valor ${reais(input.valor)}`])}`,
    input: object({ parcela_id: s.id(), vencimento: s.optional(s.date()), valor: s.optional(s.money()) }),
    async run(input) {
      if (input.vencimento === undefined && input.valor === undefined) return { erro: "Informe o novo vencimento ou o novo valor." };
      const result = await updateFinancialInstallment(input.parcela_id, { dueDate: input.vencimento, amountCents: input.valor });
      if (!result.ok) return { erro: result.error };
      await cancelStaleChargesSafely(result.entryId);
      refreshFinance(result.entryId);
      return { feito: true, lancamento_id: result.entryId, novo_valor_esperado: reais(result.totalCents) };
    },
  }),

  defineTool({
    name: "financeiro_refazer_parcelas",
    title: "Refazer condição de pagamento",
    description: "Refaz o parcelamento de uma entrada: o que já foi pago vira parcelas pagas e o que falta é dividido em parcelas mensais. Informe parcelas (quantas faltam) ou valor_parcela (a quantidade sai do valor). Campos ausentes mantêm o plano atual: valor total, dia do vencimento e mês da primeira parcela em aberto.",
    scopes: ["owner"],
    mutates: true,
    openWorld: true,
    summarize: (input) => `Refazer as parcelas do lançamento ${input.lancamento_id}: ${changes([input.valor_total && `total ${reais(input.valor_total)}`, input.parcelas && `${input.parcelas} parcelas`, input.valor_parcela && `parcelas de ${reais(input.valor_parcela)}`, input.dia_vencimento && `todo dia ${input.dia_vencimento}`, input.primeiro_mes && `a partir de ${input.primeiro_mes}`, input.condicao_pagamento && `condição ${input.condicao_pagamento}`]) || "mantendo o plano atual"}`,
    input: object({
      lancamento_id: s.id(),
      valor_total: s.optional(s.money({ description: "Valor total da venda" })),
      parcelas: s.optional(s.integer({ min: 1, max: 60, description: "Parcelas do que falta" })),
      valor_parcela: s.optional(s.money({ description: "Valor de cada parcela (a última fica com o resto)" })),
      dia_vencimento: s.optional(s.integer({ min: 1, max: 31 })),
      primeiro_mes: s.optional(month({ description: "Mês da primeira parcela em aberto" })),
      condicao_pagamento: s.optional(s.string({ max: 80 })),
    }),
    async run(input) {
      const entry = await getFinancialEntryDetail(input.lancamento_id);
      if (!entry) return { erro: "Lançamento não encontrado." };
      const current = currentPlanParams(entry);
      const result = await saveFinancialPaymentPlan(entry.id, {
        totalCents: input.valor_total ?? entry.amountCents,
        count: input.parcelas ?? (input.valor_parcela ? null : current.count),
        monthlyCents: input.valor_parcela ?? null,
        dayOfMonth: input.dia_vencimento ?? current.dayOfMonth,
        firstMonth: input.primeiro_mes ?? current.firstMonth,
        ...(input.condicao_pagamento ? { paymentCondition: input.condicao_pagamento } : {}),
      });
      if (!result.ok) return { erro: result.error };
      await cancelStaleChargesSafely(entry.id);
      refreshFinance(entry.id);
      return { feito: true, parcelas_no_plano: result.installments, link: entryLink(entry.id) };
    },
  }),

  defineTool({
    name: "financeiro_importar_pagamentos_proposta",
    title: "Trazer pagamentos da proposta",
    description: "Traz para a entrada de uma venda os pagamentos registrados na proposta comercial de origem, sem duplicar os que já estão lá.",
    scopes: ["owner"],
    mutates: true,
    idempotent: true,
    summarize: (input) => `Trazer para o lançamento ${input.lancamento_id} os pagamentos registrados na proposta`,
    input: object({ lancamento_id: s.id() }),
    async run(input) {
      const result = await importQuotePayments(input.lancamento_id);
      if (!result.ok) return { erro: result.error };
      refreshFinance(input.lancamento_id);
      return { feito: true };
    },
  }),

  /* Custos fixos */

  defineTool({
    name: "financeiro_criar_custo_fixo",
    title: "Criar custo fixo",
    description: "Cadastra uma recorrência mensal: custo fixo (saída, padrão) ou entrada mensal. Gera um lançamento por mês a partir do mês de início (padrão: o atual), no dia escolhido (nos meses mais curtos, o último dia).",
    scopes: ["owner"],
    mutates: true,
    summarize: (input) => `${input.tipo === "entrada" ? "Entrada mensal" : "Custo fixo"}${input.escopo === "pessoal" ? " pessoal" : ""} "${input.descricao}" de ${reais(input.valor)}, todo dia ${input.dia}${input.inicio ? `, a partir de ${input.inicio}` : ""}${input.conta ? ` · ${input.conta}` : ""}`,
    input: object({
      descricao: s.string({ min: 2, max: 180 }),
      valor: s.money({ description: "Valor mensal" }),
      dia: s.integer({ min: 1, max: 31, description: "Dia do vencimento" }),
      tipo: s.optional(s.enum(["saida", "entrada"] as const)),
      inicio: s.optional(month({ description: "Primeiro mês" })),
      categoria: s.optional(s.string({ max: 80 })),
      contraparte: s.optional(s.string({ max: 160 })),
      cliente_id: s.optional(s.id()),
      conta: s.optional(s.string({ max: 60 })),
      escopo: scopeInput,
      observacoes: s.optional(s.string({ max: 500 })),
    }),
    async run(input) {
      const result = await createRecurringEntry({ type: input.tipo === "entrada" ? "INCOME" : "EXPENSE", scope: scopeOf(input.escopo) ?? "BUSINESS", description: input.descricao, amountCents: input.valor, dayOfMonth: input.dia, startsOn: input.inicio, category: input.categoria, counterparty: input.contraparte, clientId: input.cliente_id, accountName: input.conta, notes: input.observacoes });
      if (!result.ok) return { erro: result.error };
      refreshFinance();
      return { feito: true, id: result.id, link: recurringLink(result.id) };
    },
  }),

  defineTool({
    name: "financeiro_editar_custo_fixo",
    title: "Editar custo fixo",
    description: "Altera um custo fixo (ou entrada mensal) e leva a mudança para os meses a partir de a_partir_de (padrão: o mês atual); os meses anteriores ficam como estavam. Só os campos enviados mudam; o tipo não muda.",
    scopes: ["owner"],
    mutates: true,
    idempotent: true,
    summarize: (input) => `Alterar o custo fixo ${input.custo_fixo_id} ${input.a_partir_de ? `a partir de ${input.a_partir_de}` : "a partir deste mês"}: ${changes([input.descricao && `descrição "${input.descricao}"`, input.valor && `valor ${reais(input.valor)}`, input.dia && `dia ${input.dia}`, input.categoria && `categoria ${input.categoria}`, input.escopo && `escopo ${input.escopo}`, input.cliente_id && `cliente ${input.cliente_id}`, input.contraparte && `contraparte ${input.contraparte}`, input.conta && `conta ${input.conta}`, input.observacoes && "observações"])}`,
    input: object({
      custo_fixo_id: s.id(),
      a_partir_de: s.optional(month({ description: "Primeiro mês que recebe a mudança" })),
      descricao: s.optional(s.string({ min: 2, max: 180 })),
      valor: s.optional(s.money({ description: "Valor mensal" })),
      dia: s.optional(s.integer({ min: 1, max: 31 })),
      categoria: s.optional(s.string({ max: 80 })),
      contraparte: s.optional(s.string({ max: 160 })),
      cliente_id: s.optional(s.id()),
      conta: s.optional(s.string({ max: 60 })),
      escopo: scopeInput,
      observacoes: s.optional(s.string({ max: 500 })),
    }),
    async run(input) {
      const result = await updateRecurringEntry(input.custo_fixo_id, {
        description: input.descricao, amountCents: input.valor, dayOfMonth: input.dia, category: input.categoria, scope: scopeOf(input.escopo), notes: input.observacoes,
        ...(input.cliente_id ? { clientId: input.cliente_id, counterparty: null } : input.contraparte ? { clientId: null, counterparty: input.contraparte } : {}),
        ...(input.conta ? { accountId: null, accountName: input.conta } : {}),
      }, input.a_partir_de);
      if (!result.ok) return { erro: result.error };
      refreshFinance();
      return { feito: true, aplicado_a_partir_de: result.from, link: recurringLink(input.custo_fixo_id) };
    },
  }),

  defineTool({
    name: "financeiro_encerrar_custo_fixo",
    title: "Encerrar custo fixo",
    description: "Encerra um custo fixo no último mês informado (padrão: o atual): os lançamentos dos meses seguintes são apagados. Dá para reativar depois.",
    scopes: ["owner"],
    mutates: true,
    destructive: true,
    summarize: (input) => `Encerrar o custo fixo ${input.custo_fixo_id} em ${input.ultimo_mes ?? "este mês"} (os lançamentos dos meses seguintes são apagados)`,
    input: object({ custo_fixo_id: s.id(), ultimo_mes: s.optional(month({ description: "Último mês que continua valendo" })) }),
    async run(input) {
      const result = await endRecurringEntry(input.custo_fixo_id, input.ultimo_mes);
      if (!result.ok) return { erro: result.error };
      refreshFinance();
      return { feito: true, ultimo_mes: result.last };
    },
  }),

  defineTool({
    name: "financeiro_reativar_custo_fixo",
    title: "Reativar custo fixo",
    description: "Reativa um custo fixo encerrado: os meses depois do encerramento voltam a ser gerados.",
    scopes: ["owner"],
    mutates: true,
    idempotent: true,
    summarize: (input) => `Reativar o custo fixo ${input.custo_fixo_id}`,
    input: object({ custo_fixo_id: s.id() }),
    async run(input) {
      const result = await reactivateRecurringEntry(input.custo_fixo_id);
      if (!result.ok) return { erro: result.error };
      refreshFinance();
      return { feito: true };
    },
  }),

  /* Categorias e contas */

  defineTool({
    name: "financeiro_criar_categoria",
    title: "Criar categoria",
    description: "Cadastra uma categoria na lista de um escopo (empresa ou pessoal) e tipo (entrada ou saída).",
    scopes: ["owner"],
    mutates: true,
    summarize: (input) => `Criar a categoria "${input.nome}" (${input.tipo === "saida" ? "saída" : "entrada"}, ${input.escopo})`,
    input: object({ nome: s.string({ min: 1, max: 80 }), tipo: s.enum(["entrada", "saida"] as const), escopo: s.enum(["empresa", "pessoal"] as const) }),
    async run(input) {
      const result = await createFinanceCategory({ name: input.nome, type: input.tipo === "saida" ? "EXPENSE" : "INCOME", scope: input.escopo === "pessoal" ? "PERSONAL" : "BUSINESS" });
      if (!result.ok) return { erro: result.error };
      refreshFinance();
      return { feito: true, id: result.id, nome: result.name };
    },
  }),

  defineTool({
    name: "financeiro_renomear_categoria",
    title: "Renomear ou juntar categoria",
    description: "Renomeia uma categoria e todos os lançamentos e custos fixos que usam o nome antigo. Se o novo nome já existir na mesma lista (escopo e tipo), as duas viram uma só.",
    scopes: ["owner"],
    mutates: true,
    idempotent: true,
    summarize: (input) => `Renomear a categoria ${input.categoria_id} para "${input.novo_nome}" (junta com a existente, se houver), inclusive nos lançamentos`,
    input: object({ categoria_id: s.id(), novo_nome: s.string({ min: 1, max: 80 }) }),
    async run(input) {
      const result = await renameFinanceCategory(input.categoria_id, input.novo_nome);
      if (!result.ok) return { erro: result.error };
      refreshFinance();
      return { feito: true, nome: result.name, juntou_com_existente: result.merged, lancamentos_alterados: result.changed };
    },
  }),

  defineTool({
    name: "financeiro_excluir_categoria",
    title: "Excluir categoria",
    description: "Tira uma categoria da lista de sugestões. Lançamentos que já usam o nome continuam com ele; para mudá-los, renomeie ou junte com outra categoria.",
    scopes: ["owner"],
    mutates: true,
    destructive: true,
    summarize: (input) => `Tirar a categoria ${input.categoria_id} da lista (os lançamentos mantêm o nome)`,
    input: object({ categoria_id: s.id() }),
    async run(input) {
      const result = await deleteFinanceCategory(input.categoria_id);
      if (!result.ok) return { erro: result.error };
      refreshFinance();
      return { feito: true, categoria: result.name };
    },
  }),

  defineTool({
    name: "financeiro_criar_conta",
    title: "Criar conta",
    description: "Cadastra uma conta bancária ou carteira (ex.: Nubank PJ). Se existir arquivada com o mesmo nome, ela volta a valer.",
    scopes: ["owner"],
    mutates: true,
    summarize: (input) => `Cadastrar a conta "${input.nome}"`,
    input: object({ nome: s.string({ min: 1, max: 60 }) }),
    async run(input) {
      const result = await createFinanceAccount(input.nome);
      if (!result.ok) return { erro: result.error };
      refreshFinance();
      return { feito: true, id: result.id, nome: result.name, reativada: result.restored };
    },
  }),

  defineTool({
    name: "financeiro_renomear_conta",
    title: "Renomear conta",
    description: "Muda o nome de uma conta; os lançamentos continuam ligados a ela.",
    scopes: ["owner"],
    mutates: true,
    idempotent: true,
    summarize: (input) => `Renomear a conta ${input.conta_id} para "${input.novo_nome}"`,
    input: object({ conta_id: s.id(), novo_nome: s.string({ min: 1, max: 60 }) }),
    async run(input) {
      const result = await renameFinanceAccount(input.conta_id, input.novo_nome);
      if (!result.ok) return { erro: result.error };
      refreshFinance();
      return { feito: true, nome: result.name };
    },
  }),

  defineTool({
    name: "financeiro_arquivar_conta",
    title: "Arquivar ou restaurar conta",
    description: "Arquiva uma conta (sai do formulário e continua nos lançamentos que já a usam) ou, com arquivar false, a restaura.",
    scopes: ["owner"],
    mutates: true,
    idempotent: true,
    summarize: (input) => `${input.arquivar ? "Arquivar" : "Restaurar"} a conta ${input.conta_id}`,
    input: object({ conta_id: s.id(), arquivar: s.boolean() }),
    async run(input) {
      const result = await setFinanceAccountArchived(input.conta_id, input.arquivar);
      if (!result.ok) return { erro: result.error };
      refreshFinance();
      return { feito: true, arquivada: input.arquivar };
    },
  }),

  defineTool({
    name: "financeiro_excluir_conta",
    title: "Excluir conta",
    description: "Exclui uma conta sem nenhum lançamento nem custo fixo. Contas já usadas não podem ser excluídas: arquive.",
    scopes: ["owner"],
    mutates: true,
    destructive: true,
    summarize: (input) => `Excluir a conta ${input.conta_id}`,
    input: object({ conta_id: s.id() }),
    async run(input) {
      const result = await deleteFinanceAccount(input.conta_id);
      if (!result.ok) return { erro: result.error };
      refreshFinance();
      return { feito: true };
    },
  }),
];
