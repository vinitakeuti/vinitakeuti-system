import { prisma } from "@/lib/prisma";
import { ToolInputError } from "@/features/ai/tools/schema";
import { toolsForScope } from "@/features/ai/tools/registry";
import type { AiTool, ToolContext } from "@/features/ai/tools/tool";
import { runToolNow } from "@/features/ai/services/tool-executor";
import { openConversation } from "@/features/ai/services/conversations";

/**
 * Servidor MCP (Model Context Protocol) das ferramentas da gestão, por HTTP (JSON-RPC, sem sessão). O conector do Claude
 * (OAuth) e outros agentes (OAuth ou token de acesso externo) usam as ferramentas do escopo "owner", as mesmas da Eliza.
 * A confirmação fica com o cliente MCP; toda chamada entra na auditoria da IA.
 */

/** Quem está chamando: o conector do Claude (aplicativo OAuth com "Claude" no nome) ou outro agente. */
export type McpCaller = "claude" | "external";

type JsonRpcRequest = { jsonrpc?: string; id?: string | number | null; method?: string; params?: Record<string, unknown> };
type JsonRpcResponse = { jsonrpc: "2.0"; id: string | number | null; result?: unknown; error?: { code: number; message: string } };

const SUPPORTED_VERSIONS = ["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"];
const SERVER_INFO = { name: "vr-gestao", title: "VR Gestão", version: "1.2.0" };

const INSTRUCTIONS = [
  "Ferramentas da VR Gestão, o sistema de gestão de Vinicius Riudi: Financeiro (o principal), vendas, propostas, documentos, clientes, agenda, projetos e sistemas monitorados.",
  "Convenções: valores em reais (número, ex.: 1250.5); datas AAAA-MM-DD no fuso de Brasília; meses AAAA-MM. Escopo: empresa ou pessoal.",
  "Financeiro: cada lançamento é uma entrada ou uma saída. Saídas contam como pagas na data do vencimento (uma saída futura é programada). Entradas ficam a receber até registrar recebimentos; podem ter parcelas, quitadas em ordem. Custos fixos são recorrências mensais que geram um lançamento por mês.",
  "Para agir sobre um lançamento, ache o id antes (financeiro_listar_lancamentos ou financeiro_detalhe_lancamento). Para números e comparações use financeiro_resumo e financeiro_relatorio, que somam no banco, em vez de somar listas.",
  "Agenda: remarque ou edite com agenda_editar (mantém o histórico de remarcação; não cancele e crie de novo) e conclua com agenda_concluir, que aceita vários eventos de uma vez.",
  "Ferramentas que alteram dados executam na hora: diga o que vai fazer e confirme com a pessoa antes de cancelar, excluir, encerrar ou mexer em valores. Recebimentos registrados enviam recibo por e-mail ao cliente.",
].join("\n");
/** Confirmar e cancelar só fazem sentido nas conversas da própria IA. */
const HIDDEN = new Set(["confirmar_acao", "cancelar_acao"]);

function mcpTools() {
  return (toolsForScope("owner") as AiTool<never>[]).filter((tool) => !HIDDEN.has(tool.name));
}

/** "financeiro_listar_lancamentos" vira "Financeiro listar lancamentos" quando a ferramenta não tem título próprio. */
function fallbackTitle(name: string) {
  const text = name.replace(/_/g, " ");
  return text.charAt(0).toUpperCase() + text.slice(1);
}

function toolListing(tool: AiTool<never>) {
  const title = tool.title ?? fallbackTitle(tool.name);
  return {
    name: tool.name,
    title,
    description: tool.description,
    inputSchema: tool.input.json,
    annotations: { title, readOnlyHint: !tool.mutates, destructiveHint: Boolean(tool.mutates && tool.destructive), idempotentHint: !tool.mutates || Boolean(tool.idempotent), openWorldHint: Boolean(tool.openWorld) },
  };
}

async function callTool(name: string, args: unknown, caller: McpCaller) {
  const tool = mcpTools().find((item) => item.name === name);
  if (!tool) return { content: [{ type: "text", text: `Ferramenta desconhecida: ${name}` }], isError: true };
  let input: never;
  try { input = tool.input.parse(args) as never; }
  catch (error) {
    if (error instanceof ToolInputError) return { content: [{ type: "text", text: `Entrada inválida. ${error.message}` }], isError: true };
    throw error;
  }
  // Uma conversa do sistema por dia (e por cliente MCP) agrupa as chamadas na auditoria.
  const today = new Intl.DateTimeFormat("en-CA", { timeZone: "America/Maceio" }).format(new Date());
  const prefix = caller === "claude" ? "claude" : "mcp";
  const conversation = await openConversation({ channel: "SISTEMA", externalKey: `${prefix}:${today}` });
  if (!conversation) throw new Error("Conversa de auditoria indisponível.");
  await prisma.aiConversation.update({ where: { id: conversation.id }, data: { lastMessageAt: new Date(), title: `${caller === "claude" ? "Claude" : "MCP"} · ${today}` } });
  const context: ToolContext = { scope: "owner", channel: "SISTEMA", conversationId: conversation.id, clientId: null, actor: prefix, runId: null };
  const result = await runToolNow(tool, input, context, args);
  const failed = Boolean(result) && typeof result === "object" && "erro" in (result as object);
  return { content: [{ type: "text", text: JSON.stringify(result) }], isError: failed };
}

async function handle(message: JsonRpcRequest, caller: McpCaller): Promise<JsonRpcResponse | null> {
  const id = message.id ?? null;
  // Notificações (sem id) não têm resposta.
  if (message.id === undefined) return null;
  const reply = (result: unknown): JsonRpcResponse => ({ jsonrpc: "2.0", id, result });
  const fail = (code: number, text: string): JsonRpcResponse => ({ jsonrpc: "2.0", id, error: { code, message: text } });
  switch (message.method) {
    case "initialize": {
      const requested = typeof message.params?.protocolVersion === "string" ? message.params.protocolVersion : "";
      return reply({ protocolVersion: SUPPORTED_VERSIONS.includes(requested) ? requested : SUPPORTED_VERSIONS[0], capabilities: { tools: { listChanged: false } }, serverInfo: SERVER_INFO, instructions: INSTRUCTIONS });
    }
    case "ping":
      return reply({});
    case "tools/list":
      return reply({ tools: mcpTools().map(toolListing) });
    case "tools/call": {
      const name = typeof message.params?.name === "string" ? message.params.name : "";
      return reply(await callTool(name, message.params?.arguments ?? {}, caller));
    }
    default:
      return fail(-32601, `Método não suportado: ${message.method ?? "(vazio)"}`);
  }
}

/** Atende uma mensagem ou um lote JSON-RPC. Devolve null quando só havia notificações. */
export async function handleMcp(body: unknown, caller: McpCaller) {
  if (Array.isArray(body)) {
    const responses = (await Promise.all(body.slice(0, 20).map((item) => handle(item as JsonRpcRequest, caller)))).filter(Boolean);
    return responses.length ? responses : null;
  }
  if (!body || typeof body !== "object") return { jsonrpc: "2.0", id: null, error: { code: -32700, message: "JSON inválido." } };
  return handle(body as JsonRpcRequest, caller);
}
