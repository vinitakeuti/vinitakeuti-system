"use client";

import { useActionState } from "react";
import { rotateClaudeTokenAction, rotateExternalTokenAction, type TokenState } from "@/features/ai/services/ai-actions";
import { CopyField } from "@/features/ai/components/copy-field";

const COPY = {
  external: {
    title: "Token de acesso externo.",
    detail: <>Usado pela entrada de mensagens do WhatsApp e por agentes MCP que não sejam o Claude, no cabeçalho <code>Authorization: Bearer …</code>. Gerar um novo invalida o anterior.</>,
    action: rotateExternalTokenAction,
  },
  claude: {
    title: "Token do Claude.",
    detail: <>Só abre o servidor MCP. É a chave de API do conector; gerar um novo invalida o anterior, e o conector precisa ser atualizado no Claude.</>,
    action: rotateClaudeTokenAction,
  },
} as const;

const usedFormat = new Intl.DateTimeFormat("pt-BR", { day: "2-digit", month: "2-digit", year: "numeric", hour: "2-digit", minute: "2-digit", timeZone: "America/Maceio" });

/** Gera um token de acesso e o mostra uma única vez, para copiar. */
export function AiTokenPanel({ kind, hint, usedAt }: { kind: keyof typeof COPY; hint: string | null; usedAt?: Date | null }) {
  const copy = COPY[kind];
  const [state, action, pending] = useActionState<TokenState, FormData>(copy.action, { token: null, error: null });
  return <form action={action} className="ai-token">
    <div>
      <b>{copy.title}</b>
      <p>{copy.detail}</p>
      {state.token ? <div className="settings-result is-ok"><span>Copie agora: este token não aparece de novo.</span><CopyField value={state.token} label="Token gerado" /></div> : hint ? <p>Token atual termina em <code>…{hint}</code>{kind === "claude" ? usedAt ? `. Último uso em ${usedFormat.format(usedAt)}.` : ". Ainda não foi usado." : "."}</p> : <p>Nenhum token gerado.</p>}
    </div>
    <button className="secondary-action" type="submit" disabled={pending}>{pending ? "Gerando…" : hint || state.token ? "Gerar novo token" : "Gerar token"}</button>
  </form>;
}
