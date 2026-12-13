import type { ActionRouterInput } from "./action-router";

const brl = new Intl.NumberFormat("pt-BR", { style: "currency", currency: "BRL" });

export async function runExpenseChange(
  { db, userId, conversationId, sourceMessageId }: ActionRouterInput
): Promise<{ reply: string; actionStatus: "clarification" | "executed" }> {
  const clarify = (reply: string) => ({ reply, actionStatus: "clarification" as const });
  const { data: source, error } = await db.from("messages").select("content")
    .eq("id", sourceMessageId).eq("conversation_id", conversationId)
    .eq("direction", "inbound").single();
  if (error || typeof source?.content !== "string") throw new Error("Could not verify expense command");

  const command = source.content.trim().normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase();
  const confirmation = command.match(/^confirmar gasto\s+([a-f0-9]{8})$/);
  if (confirmation) {
    const { data, error: confirmError } = await db.rpc("confirm_last_expense_change", {
      p_user_id: userId, p_conversation_id: conversationId, p_code: confirmation[1],
    });
    if (confirmError) throw new Error(`Could not confirm expense change (${confirmError.code})`);
    if (!data) return clarify("Essa confirmação expirou, já foi usada ou a compra mudou. Faça um novo pedido se precisar.");
    return {
      actionStatus: "executed",
      reply: data.kind === "void"
        ? `Gasto desfeito: ${data.description}. Ele saiu dos seus totais.`
        : `Gasto corrigido: ${data.description} · ${brl.format(data.amount_cents / 100)}.`,
    };
  }

  const correct = command.match(/^corrig(?:e|ir|a) (?:o )?ultimo gasto para (?:r\$\s*)?(\d{1,8})(?:[,.](\d{2}))?[.!]?$/);
  const isVoid = /^(?:desfaz|desfazer|desfaca) (?:o )?ultimo gasto[.!]?$/.test(command);
  if (!correct && !isVoid) {
    return clarify("Envie “Corrige o último gasto para R$ 12,50” ou “Desfaz o último gasto”.");
  }

  const amount = correct ? Number(correct[1]) * 100 + Number(correct[2] ?? 0) : null;
  if (amount !== null && (amount < 1 || amount > 2147483647)) return clarify("Informe um valor válido em reais.");
  const { data, error: prepareError } = await db.rpc("prepare_last_expense_change", {
    p_user_id: userId, p_conversation_id: conversationId, p_request_message_id: sourceMessageId,
    p_kind: isVoid ? "void" : "edit", p_amount_cents: amount,
  });
  if (prepareError) throw new Error(`Could not prepare expense change (${prepareError.code})`);
  if (!data) return clarify("Não encontrei um gasto ativo para alterar.");

  const details = data.kind === "void"
    ? `Desfazer ${data.description} de ${brl.format(data.old_amount / 100)}`
    : `Corrigir ${data.description} de ${brl.format(data.old_amount / 100)} para ${brl.format(data.new_amount / 100)}`;
  return clarify(`${details}? Para confirmar em até 10 minutos, envie: CONFIRMAR GASTO ${data.code.toUpperCase()}`);
}
