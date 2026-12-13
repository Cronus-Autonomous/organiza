import type { ActionRouterInput } from "./action-router";

const categories = {
  alimentacao: "Alimentação", mercado: "Mercado", transporte: "Transporte",
  moradia: "Moradia", saude: "Saúde", lazer: "Lazer", outros: "Sem categoria",
};
const paymentMethods = {
  pix: "Pix", credito: "Crédito", debito: "Débito", dinheiro: "Dinheiro",
  boleto: "Boleto", transferencia: "Transferência",
};

function knownKey<T extends object>(values: T, key: string | null | undefined): key is keyof T & string {
  return typeof key === "string" && Object.hasOwn(values, key);
}

function formatBRL(cents: string | number): string {
  const value = BigInt(cents);
  return `R$ ${(value / 100n).toLocaleString("pt-BR")},${String(value % 100n).padStart(2, "0")}`;
}

export async function runFinanceAction(
  { db, intentResult, userId, conversationId, sourceMessageId }: ActionRouterInput,
  timezone: string
): Promise<{ reply: string; actionStatus: "executed" | "clarification" | "already_executed" }> {
  const clarify = (reply: string) => ({ reply, actionStatus: "clarification" as const });
  const { entities, intent, confidence, requires_confirmation } = intentResult;
  const description = entities.description?.trim();
  const amount = entities.amount_cents;
  const isPurchase = intent === "record_purchase";

  if (isPurchase && amount != null) {
    const { data: source, error } = await db.from("messages").select("content")
      .eq("id", sourceMessageId).eq("conversation_id", conversationId)
      .eq("direction", "inbound").single();
    if (error || !source) throw new Error("Could not verify purchase source");

    const match = source.content?.trim().match(/^(?:foi\s+|deu\s+)?(?:r\$\s*)?(\d{1,8})(?:[,.](\d{2}))?(?:\s+reais)?[.!]?$/i);
    if (match) {
      const cents = Number(match[1]) * 100 + Number(match[2] ?? 0);
      if (cents !== amount || cents < 1 || cents > 2147483647) {
        return clarify("Qual foi o valor da compra em reais? Exemplo: R$ 12,50.");
      }
      const { data, error: completionError } = await db.rpc("complete_finance_purchase_draft", {
        p_user_id: userId, p_conversation_id: conversationId,
        p_reply_message_id: sourceMessageId, p_amount_cents: cents,
      });
      if (completionError) throw new Error("Could not complete purchase draft");
      if (!data) return clarify("Não encontrei uma compra esperando valor. Envie o nome da compra e o valor juntos.");
      if (data.duplicate) return { reply: "Essa compra já foi registrada.", actionStatus: "already_executed" };
      return {
        reply: "Compra registrada: " + data.description + " · " + formatBRL(cents),
        actionStatus: "executed",
      };
    }
  }

  if (isPurchase && !description) return clarify("O que você comprou?");
  if (!Number.isFinite(confidence) || confidence < 0.85 || confidence > 1 || requires_confirmation) {
    return clarify("Pode reformular o pedido financeiro com mais detalhes?");
  }

  const today = new Intl.DateTimeFormat("sv-SE", { timeZone: timezone }).format(new Date());
  const category = knownKey(categories, entities.finance_category) ? entities.finance_category : null;

  if (!isPurchase) {
    if (!["current_month", "previous_month"].includes(entities.finance_period ?? "")) {
      return clarify("Você quer consultar os gastos deste mês ou do mês passado?");
    }
    if (entities.finance_category && !category) {
      return clarify("Qual categoria você deseja consultar? Por exemplo, Mercado ou Transporte.");
    }

    const [year, month] = today.split("-").map(Number);
    const monthOffset = entities.finance_period === "previous_month" ? -1 : 0;
    const from = new Date(Date.UTC(year, month - 1 + monthOffset, 1)).toISOString().slice(0, 10);
    const until = new Date(Date.UTC(year, month + monthOffset, 1)).toISOString().slice(0, 10);
    const { data, error } = await db.rpc("finance_expense_total", {
      p_user_id: userId, p_from: from, p_until: until, p_category: category,
    });
    if (error || typeof data !== "string" || !/^\d+$/.test(data)) {
      throw new Error("Could not load expense total");
    }

    const period = monthOffset === -1 ? "no mês passado" : "neste mês";
    return {
      reply: `Você registrou ${formatBRL(data)} em gastos ${period}${category ? ` na categoria ${categories[category]}` : ""}.`,
      actionStatus: "executed",
    };
  }

  if (!description || description.length > 200) return clarify("Envie uma descrição mais curta para a compra.");

  const yesterday = new Date(`${today}T00:00:00Z`);
  yesterday.setUTCDate(yesterday.getUTCDate() - 1);
  const requestedDate = entities.date?.trim().toLowerCase();
  const date = !requestedDate || requestedDate === "hoje" ? today
    : requestedDate === "ontem" ? yesterday.toISOString().slice(0, 10) : requestedDate;
  const parsedDate = new Date(`${date}T00:00:00Z`);
  if (!/^[1-9]\d{3}-\d{2}-\d{2}$/.test(date) || !Number.isFinite(parsedDate.getTime()) ||
      parsedDate.toISOString().slice(0, 10) !== date || date > today) {
    return clarify("Informe a data da compra como hoje, ontem ou uma data completa que já passou.");
  }

  const { data: source, error: sourceError } = await db.from("messages").select("id")
    .eq("id", sourceMessageId).eq("conversation_id", conversationId)
    .eq("direction", "inbound").single();
  if (sourceError || !source) throw new Error("Could not verify purchase source");

  const categoryId = category ?? "outros";
  const payment = knownKey(paymentMethods, entities.payment_method) ? entities.payment_method : null;
  if (amount == null) {
    const { error } = await db.from("finance_purchase_drafts").upsert({
      user_id: userId, conversation_id: conversationId, source_message_id: sourceMessageId,
      description, category_id: categoryId, occurred_on: date, payment_method: payment,
      expires_at: new Date(Date.now() + 15 * 60 * 1000).toISOString(),
    }, { onConflict: "user_id,conversation_id" });
    if (error) throw new Error("Could not save purchase draft");
    return clarify(`Qual foi o valor de “${description}”? Responda só com o valor, por exemplo R$ 12,50.`);
  }

  if (!Number.isInteger(amount) || amount < 1 || amount > 2147483647) {
    return clarify("Qual foi o valor da compra em reais?");
  }

  const { data, error } = await db.from("finance_transactions").upsert({
    user_id: userId, source_message_id: sourceMessageId,
    amount_cents: amount, description, category_id: categoryId, occurred_on: date, payment_method: payment,
  }, { onConflict: "source_message_id", ignoreDuplicates: true }).select("id").maybeSingle();
  if (error) throw new Error("Could not record purchase");
  if (!data) return { reply: "Essa compra já foi registrada.", actionStatus: "already_executed" };

  return {
    reply: [
      `Compra registrada: ${description} · ${formatBRL(amount)}`,
      `${date.split("-").reverse().join("/")} · ${categories[categoryId]}${payment ? ` · ${paymentMethods[payment]}` : ""}`,
    ].join("\n"),
    actionStatus: "executed",
  };
}
