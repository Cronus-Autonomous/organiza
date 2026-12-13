
import type { SupabaseClient } from "@supabase/supabase-js";
import type { IntentResult } from "./intent-orchestrator";
import { runCalendarEventAction } from "./calendar-event-action";
import { runExpenseChange } from "./expense-change";
import { runFinanceAction } from "./finance-actions";
import { sendWhatsAppText } from "./whatsapp-sender";
import {
  validateReminderAction,
  validateUpdateReminderAction,
  validateCancelReminderAction,
  type ReminderValidationResult,
} from "./action-validator";

import {
  executeReminder,
  executeUpdateReminder,
  executeCancelReminder
} from "./reminder-executor";
import { GoogleCalendarSecrets } from "./google-calendar-oauth";

export interface ActionRouterInput {
  db: SupabaseClient;
  intentResult: IntentResult;
  userId: string;
  conversationId: string;
  sourceMessageId: string;
  recipient: string;
  phoneNumberId: string;
  accessToken: string;
  calendarSecrets: GoogleCalendarSecrets;
}

export interface ActionRouterResult {
  intent: IntentResult["intent"];
  actionStatus:
    | "executed"
    | "already_executed"
    | "clarification"
    | "confirmation_blocked"
    | "not_implemented"
    | "replied";
  reply: string;
}

async function getUserTimezone(
  db: SupabaseClient,
  userId: string
): Promise<string> {
  const { data, error } = await db
    .from("users")
    .select("timezone")
    .eq("id", userId)
    .single();

  if (error) {
    throw new Error(`Could not load user timezone: ${error.message}`);
  }

  const timezone = data?.timezone;

  if (typeof timezone !== "string" || !timezone.trim()) {
    throw new Error("User timezone is missing");
  }

  // Confirma que o fuso é reconhecido pelo runtime.
  try {
    new Intl.DateTimeFormat("pt-BR", {
      timeZone: timezone,
    });
  } catch {
    throw new Error(`Invalid user timezone: ${timezone}`);
  }

  return timezone;
}


interface PendingReminder {
  title: string;
  description: string | null;
  remind_at: string;
}

async function getPendingReminders(
  db: SupabaseClient,
  userId: string,
  timezone: string
): Promise<string> {
  const now = new Date().toISOString();

  const { data, error } = await db
    .from("reminders")
    .select("title, description, remind_at")
    .eq("user_id", userId)
    .eq("status", "pending")
    .gt("remind_at", now)
    .order("remind_at", { ascending: true })
    .limit(10);

  if (error) {
    throw new Error(
      `Could not load pending reminders: ${error.message}`
    );
  }

  if (!data || data.length === 0) {
    return "Você não tem lembretes pendentes no momento. 😊";
  }

  const formatter = new Intl.DateTimeFormat("pt-BR", {
    timeZone: timezone,
    dateStyle: "short",
    timeStyle: "short",
  });

  const items = (data as PendingReminder[]).map(
    (reminder, index) => {
      const formattedDate = formatter.format(
        new Date(reminder.remind_at)
      );

      return [
        `${index + 1}. 📌 ${reminder.title}`,
        `   🗓️ ${formattedDate}`,
      ].join("\n");
    }
  );

  return [
    "Aqui estão seus próximos lembretes: 😊",
    "",
    ...items,
    "",
    "Se precisar, posso ajudar a criar novos lembretes!",
  ].join("\n");
}

async function sendAndPersistReply(
  input: ActionRouterInput,
  message: string
): Promise<void> {
  const sent = await sendWhatsAppText({
    accessToken: input.accessToken,
    phoneNumberId: input.phoneNumberId,
    recipient: input.recipient,
    message,
  });

  // A mensagem já foi enviada pela Meta. Se a persistência falhar,
  // registramos o erro sem provocar retry cego do envio.
  const { error: insertError } = await input.db
    .from("messages")
    .insert({
      conversation_id: input.conversationId,
      external_message_id: sent.messageId,
      direction: "outbound",
      message_type: "text",
      content: message,
      status: "sent",
      raw_payload: {
        provider: "whatsapp_cloud_api",
        recipient: sent.recipient,
      },
    });

  if (insertError && insertError.code !== "23505") {
    console.error("Outbound message persistence failed:", {
      messageId: sent.messageId,
      error: insertError.message,
    });
  }

  const { error: conversationError } = await input.db
    .from("conversations")
    .update({
      last_message_at: new Date().toISOString(),
    })
    .eq("id", input.conversationId);

  if (conversationError) {
    console.error("Conversation timestamp update failed:", {
      conversationId: input.conversationId,
      error: conversationError.message,
    });
  }
}

function getSafeFallbackReply(): string {
  return "Não consegui entender completamente. Pode me explicar de outra forma?";
}

function getNotImplementedReply(
  intent: IntentResult["intent"]
): string {
  switch (intent) {
    case "list_events":
      return "A consulta de eventos da agenda ainda está em desenvolvimento. Essa função será disponibilizada em breve.";

    case "list_tasks":
      return "A consulta de tarefas ainda está em desenvolvimento. Por enquanto, posso ajudar com lembretes.";

    default:
      return getSafeFallbackReply();
  }
}

function getConfirmationBlockedReply(
  validation: ReminderValidationResult
): string {
  const requestedMessage = validation.message.trim();

  return [
    requestedMessage,
    "",
    "Por segurança, ainda não vou executar esse pedido. A confirmação vinculada à solicitação original está sendo implementada. Quando estiver disponível, poderei concluir a ação após sua confirmação.",
  ].join("\n");
}

/**
 * Centraliza o roteamento das intenções recebidas pelo WhatsApp.
 *
 * Regra de segurança:
 * - Só executa lembretes com validação "ready".
 * - Nunca executa uma ação com status "confirmation_required".
 * - Não interpreta uma resposta isolada como "sim" como autorização.
 */
export async function routeInboundAction(
  input: ActionRouterInput
): Promise<ActionRouterResult> {
  const { intentResult } = input;

  let reply: string;
  let actionStatus: ActionRouterResult["actionStatus"];

  switch (intentResult.intent) {
    case "change_last_expense": {
      const result = await runExpenseChange(input);
      reply = result.reply;
      actionStatus = result.actionStatus;
      break;
    }

    case "record_purchase":
    case "query_expenses": {
      const timezone = await getUserTimezone(input.db, input.userId);
      const result = await runFinanceAction(input, timezone);
      reply = result.reply;
      actionStatus = result.actionStatus;
      break;
    }

    case "greeting": {
      reply = intentResult.response?.trim() || "Olá! 😊 Como posso ajudar você hoje?";
      actionStatus = "replied";
      break;
    }

    case "create_reminder": {
      const timezone = await getUserTimezone(
        input.db,
        input.userId
      );

      const validation = validateReminderAction(
        intentResult,
        { timezone }
      );

      if (validation.status === "needs_clarification") {
        reply = validation.message;
        actionStatus = "clarification";
        break;
      }

      if (validation.status === "confirmation_required") {
        reply = getConfirmationBlockedReply(validation);
        actionStatus = "confirmation_blocked";
        break;
      }

      if (validation.status !== "ready") {
        reply = getSafeFallbackReply();
        actionStatus = "clarification";
        break;
      }

      const execution = await executeReminder({
        db: input.db,
        validation,
        userId: input.userId,
        conversationId: input.conversationId,
        sourceMessageId: input.sourceMessageId,
      });

      if (execution.status === "already_exists") {
        reply = "Esse lembrete já estava registrado. Não criei outro para evitar duplicidade.";
        actionStatus = "already_executed";
        break;
      }

      const formattedDate = new Intl.DateTimeFormat("pt-BR", {
        timeZone: timezone,
        dateStyle: "full",
        timeStyle: "short",
      }).format(new Date(execution.reminder.remind_at));

      reply = [
        "Pronto! Seu lembrete foi criado. 😊",
        "",
        `📌 ${execution.reminder.title}`,
        `🗓️ ${formattedDate}`,
      ].join("\n");

      actionStatus = "executed";
      break;
    }

    case "update_reminder": {
      const timezone = await getUserTimezone(
        input.db,
        input.userId
      );

      const validation = validateUpdateReminderAction(
        intentResult
      );

      if (validation.status !== "ready") {
        reply = validation.message;
        actionStatus = "clarification";
        break;
      }

      const execution = await executeUpdateReminder({
        db: input.db,
        userId: input.userId,
        conversationId: input.conversationId,
        sourceMessageId: input.sourceMessageId,
        timezone,
        validation,
      });

      if (execution.status === "clarification") {
        reply = execution.message;
        actionStatus = "clarification";
        break;
      }

      if (execution.status === "already_updated") {
        reply = execution.message;
        actionStatus = "already_executed";
        break;
      }

      if (!execution.reminder) {
        throw new Error(
          "Updated reminder was not returned by the database"
        );
      }

      const formattedDate = new Intl.DateTimeFormat("pt-BR", {
        timeZone: timezone,
        dateStyle: "full",
        timeStyle: "short",
      }).format(new Date(execution.reminder.remind_at));

      reply = [
        "Pronto! Atualizei o horário do seu lembrete. 😊",
        "",
        `📌 ${execution.reminder.title}`,
        `🗓️ ${formattedDate}`,
      ].join("\n");

      actionStatus = "executed";
      break;
    }

    case "cancel_reminder": {
      const validation = validateCancelReminderAction(intentResult);

      if (validation.status !== "ready") {
        reply = validation.message;
        actionStatus = "clarification";
        break;
      }

      const execution = await executeCancelReminder({
        db: input.db,
        userId: input.userId,
        conversationId: input.conversationId,
        sourceMessageId: input.sourceMessageId,
        validation,
      });

      if (execution.status === "clarification") {
        reply = execution.message;
        actionStatus = "clarification";
        break;
      }

      reply = [
        "Pronto! Cancelei seu lembrete. 😊",
        "",
        `📌 ${execution.reminder?.title ?? validation.data?.reminderReference ?? "lembrete selecionado"}`,
      ].join("\n");
      actionStatus = "executed";
      break;
    }
    
    case "list_tasks": {
      const timezone = await getUserTimezone(
        input.db,
        input.userId
      );

      reply = await getPendingReminders(
        input.db,
        input.userId,
        timezone
      );

      actionStatus = "executed";
      break;
    }

    case "create_event": {
      const timezone = await getUserTimezone(input.db, input.userId);
      const result = await runCalendarEventAction(input, timezone);
      reply = result.reply;
      actionStatus = result.actionStatus;
      break;
    }

    case "list_events": {
      reply = getNotImplementedReply(intentResult.intent);
      actionStatus = "not_implemented";
      break;
    }

    case "general_question":
    case "unknown":
    default: {
      reply = intentResult.response?.trim() || getSafeFallbackReply();
      actionStatus = "replied";
      break;
    }
  }

  await sendAndPersistReply(input, reply);

  return {
    intent: intentResult.intent,
    actionStatus,
    reply,
  };
}
