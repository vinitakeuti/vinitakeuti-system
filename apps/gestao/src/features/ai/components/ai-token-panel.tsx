"use client";

import { useActionState } from "react";
import { rotateExternalTokenAction, type TokenState } from "@/features/ai/services/ai-actions";
import { CopyField } from "@/features/ai/components/copy-field";

/** Gera o token de acesso externo e o mostra uma única vez, para copiar. */
export function AiTokenPanel({ hint }: { hint: string | null }) {
  const [state, action, pending] = useActionState<TokenState, FormData>(rotateExternalTokenAction, { token: null, error: null });
  return <form action={action} className="ai-token">
    <div>
      <b>Token de acesso externo.</b>
      <p>Usado pela entrada de mensagens do WhatsApp e por agentes MCP que enviam o cabeçalho <code>Authorization: Bearer …</code> em vez de OAuth (n8n, Claude Code). Gerar um novo invalida o anterior.</p>
      {state.token ? <div className="settings-result is-ok"><span>Copie agora: este token não aparece de novo.</span><CopyField value={state.token} label="Token gerado" /></div> : hint ? <p>Token atual termina em <code>…{hint}</code>.</p> : <p>Nenhum token gerado.</p>}
    </div>
    <button className="secondary-action" type="submit" disabled={pending}>{pending ? "Gerando…" : hint || state.token ? "Gerar novo token" : "Gerar token"}</button>
  </form>;
}
