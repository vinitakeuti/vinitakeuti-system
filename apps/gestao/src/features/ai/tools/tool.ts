import type { AiChannel } from "@prisma/client";
import type { ObjectSchema } from "@/features/ai/tools/schema";

/**
 * Escopo de quem conversa com a IA:
 * - owner: você (gestão, WhatsApp do dono, MCP). Lê e altera o sistema.
 * - client: um cliente no portal. Só lê os dados do próprio cadastro.
 * - public: visitante do site. Só serviços e contato.
 */
export type AiScope = "owner" | "client" | "public";

export function scopeForChannel(channel: AiChannel): AiScope {
  if (channel === "PORTAL") return "client";
  if (channel === "SITE") return "public";
  return "owner";
}

/**
 * Escopo de uma conversa. No WhatsApp depende de quem escreve: os números do dono têm acesso de gestão; os demais
 * (clientes e interessados) são atendidos como no site. A regra é aplicada a cada resposta, então tirar um número
 * da lista do dono já rebaixa a conversa dele.
 */
export function scopeForConversation(conversation: { channel: AiChannel; externalKey: string | null }, ownerPhones: string[]): AiScope {
  if (conversation.channel === "WHATSAPP") return conversation.externalKey && ownerPhones.includes(conversation.externalKey) ? "owner" : "public";
  return scopeForChannel(conversation.channel);
}

export type ToolContext = {
  scope: AiScope;
  channel: AiChannel;
  conversationId: string;
  /** Cliente do portal. Ferramentas do escopo "client" só leem dados dele. */
  clientId: string | null;
  /** Quem pediu (e-mail, número de WhatsApp ou "visitante"), para a auditoria. */
  actor: string;
  runId: string | null;
};

export type AiTool<I = unknown> = {
  /** snake_case, único. É o nome que o modelo vê. */
  name: string;
  /** O que faz e quando usar: é o que o modelo lê para escolher a ferramenta. */
  description: string;
  scopes: AiScope[];
  /** Altera dados (fica na auditoria como alteração). */
  mutates: boolean;
  /** Pede um "sim" da pessoa antes de executar (quando a confirmação está ligada). Padrão: igual a `mutates`. */
  confirm?: boolean;
  input: ObjectSchema<I>;
  /** Nome legível, mostrado pelos clientes MCP (Claude) na lista de ferramentas e nos pedidos de aprovação. */
  title?: string;
  /** Só no servidor MCP (conector do Claude): fica fora da Eliza e do WhatsApp, para não pesar em cada mensagem delas. */
  mcpOnly?: boolean;
  /** Apaga ou desfaz algo (cancelar, remover, excluir, encerrar): o cliente MCP pode pedir atenção redobrada. */
  destructive?: boolean;
  /** Chamar de novo com a mesma entrada não muda mais nada. */
  idempotent?: boolean;
  /** Fala com o mundo de fora (e-mail ao cliente, cobrança no Asaas). */
  openWorld?: boolean;
  /** Resumo em uma linha do que será feito, mostrado ao pedir confirmação. */
  summarize?: (input: I) => string;
  run(input: I, context: ToolContext): Promise<unknown>;
};

export function defineTool<I>(tool: AiTool<I>): AiTool<I> {
  return tool;
}

export const money = new Intl.NumberFormat("pt-BR", { style: "currency", currency: "BRL" });
export const reais = (cents: number) => money.format(cents / 100);
const isoDay = new Intl.DateTimeFormat("en-CA", { year: "numeric", month: "2-digit", day: "2-digit", timeZone: "America/Maceio" });
/** Data no fuso de Brasília, AAAA-MM-DD. */
export const day = (date: Date | null | undefined) => date ? isoDay.format(date) : null;
export const todayIso = () => isoDay.format(new Date());
