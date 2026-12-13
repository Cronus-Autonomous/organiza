
import type { SupabaseClient } from "@supabase/supabase-js";
import type { ReminderValidationResult } from "./action-validator";
import { resolveReminderDateTime } from "./date-resolver";
import { createReminderSchedule } from "../services/reminder-scheduler";

export interface ReminderExecutorInput {
  db: SupabaseClient;
  validation: ReminderValidationResult;
  userId: string;
  conversationId: string;
  sourceMessageId: string;
}

export interface ReminderRecord {
  id: string;
  user_id: string;
  conversation_id: string | null;
  source_message_id: string | null;
  title: string;
  description: string | null;
  remind_at: string;
  status: string;
  delivered_at: string | null;
  created_at: string;
}

export interface ReminderExecutionResult {
  success: true;
  status: "created" | "already_exists";
  reminder: ReminderRecord;
}

function validateIdentifiers(input: ReminderExecutorInput): void {
  const identifiers = {
    userId: input.userId,
    conversationId: input.conversationId,
    sourceMessageId: input.sourceMessageId,
  };

  for (const [name, value] of Object.entries(identifiers)) {
    if (typeof value !== "string" || !value.trim()) {
      throw new Error(`Invalid reminder identifier: ${name}`);
    }
  }
}

async function findExistingReminder(
  db: SupabaseClient,
  sourceMessageId: string
): Promise<ReminderRecord | null> {
  const { data, error } = await db
    .from("reminders")
    .select("*")
    .eq("source_message_id", sourceMessageId)
    .maybeSingle();

  if (error) throw error;

  return data as ReminderRecord | null;
}

async function validateOwnership(
  db: SupabaseClient,
  userId: string,
  conversationId: string,
  sourceMessageId: string
): Promise<void> {
  // Confirma que a conversa pertence ao usuário informado.
  const { data: conversation, error: conversationError } = await db
    .from("conversations")
    .select("id, user_id")
    .eq("id", conversationId)
    .maybeSingle();

  if (conversationError) throw conversationError;

  if (!conversation || conversation.user_id !== userId) {
    throw new Error(
      "Conversation does not belong to the specified user"
    );
  }

  // Confirma que a mensagem original pertence à conversa.
  const { data: message, error: messageError } = await db
    .from("messages")
    .select("id, conversation_id")
    .eq("id", sourceMessageId)
    .maybeSingle();

  if (messageError) throw messageError;

  if (!message || message.conversation_id !== conversationId) {
    throw new Error(
      "Source message does not belong to the specified conversation"
    );
  }
}

function validateReminderData(
  validation: ReminderValidationResult
): asserts validation is ReminderValidationResult & {
  data: NonNullable<ReminderValidationResult["data"]>;
} {
  if (validation.status !== "ready") {
    throw new Error(
      `Reminder cannot be executed with validation status: ${validation.status}`
    );
  }

  if (!validation.data) {
    throw new Error("Missing validated reminder data");
  }

  if (!validation.data.title.trim()) {
    throw new Error("Reminder title cannot be empty");
  }

  if (!validation.data.remindAt) {
    throw new Error("Reminder date is required");
  }

  const remindAt = new Date(validation.data.remindAt);

  if (Number.isNaN(remindAt.getTime())) {
    throw new Error("Invalid reminder date");
  }

  if (remindAt.getTime() <= Date.now()) {
    throw new Error("Reminder date must be in the future");
  }
}

function ensureOwnership(
  reminder: ReminderRecord,
  userId: string,
  conversationId: string
): void {
  if (
    reminder.user_id !== userId ||
    reminder.conversation_id !== conversationId
  ) {
    throw new Error(
      "Existing reminder does not match the requested ownership"
    );
  }
}

/**
 * Persiste um lembrete previamente validado.
 *
 * Regras:
 * - Só executa validações com status "ready".
 * - Verifica o vínculo entre usuário, conversa e mensagem.
 * - Usa source_message_id como chave de idempotência.
 * - Não envia mensagens ao WhatsApp.
 */
export async function executeReminder(
  input: ReminderExecutorInput
): Promise<ReminderExecutionResult> {
  const {
    db,
    validation,
    userId,
    conversationId,
    sourceMessageId,
  } = input;

  validateIdentifiers(input);
  validateReminderData(validation);

  // Verifica a integridade dos relacionamentos antes da gravação.
  await validateOwnership(
    db,
    userId,
    conversationId,
    sourceMessageId
  );

  // Primeira proteção: consulta se a mensagem já criou um lembrete.
  const existing = await findExistingReminder(
    db,
    sourceMessageId
  );

  if (existing) {
    ensureOwnership(existing, userId, conversationId);

    await ensureReminderSchedule(db, existing);

    return {
      success: true,
      status: "already_exists",
      reminder: existing,
    };
  }

  const { data, error } = await db
    .from("reminders")
    .insert({
      user_id: userId,
      conversation_id: conversationId,
      source_message_id: sourceMessageId,
      title: validation.data.title.trim(),
      description: validation.data.description?.trim() || null,
      remind_at: validation.data.remindAt,
      status: "pending",
    })
    .select("*")
    .single();

  if (error) {
    // Segunda proteção: outra Lambda pode ter inserido o registro
    // simultaneamente após nossa consulta inicial.
    if (error.code === "23505") {
      const concurrentReminder = await findExistingReminder(
        db,
        sourceMessageId
      );

      if (concurrentReminder) {
        ensureOwnership(
          concurrentReminder,
          userId,
          conversationId
        );

        await ensureReminderSchedule(db, concurrentReminder);

        return {
          success: true,
          status: "already_exists",
          reminder: concurrentReminder,
        };
      }
    }

    throw error;
  }

  if (!data) {
    throw new Error("Supabase did not return the created reminder");
  }

  const createdReminder = data as ReminderRecord;

  await ensureReminderSchedule(db, createdReminder);

  return {
    success: true,
    status: "created",
    reminder: createdReminder,
  };

}

export interface UpdateReminderExecutorInput {
  db: SupabaseClient;
  userId: string;
  conversationId: string;
  sourceMessageId: string;
  timezone: string;
  validation: {
    status: "needs_clarification" | "ready";
    message: string;
    data?: {
      reminderReference: string | null;
      date: string | null;
      time: string;
    };
  };
}

export interface UpdateReminderExecutionResult {
  status: "updated" | "already_updated" | "clarification";
  message: string;
  reminder?: ReminderRecord;
}

function normalizeReminderReference(value: string): string {
  return value
    .trim()
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "");
}

function isGenericReminderReference(value: string): boolean {
  const normalized = normalizeReminderReference(value);

  return [
    "este lembrete",
    "esse lembrete",
    "o lembrete anterior",
    "deste lembrete",
    "desse lembrete",
    "lembrete anterior",
  ].includes(normalized);
}

function getReminderLocalDate(
  remindAt: string,
  timezone: string
): string {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: timezone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(new Date(remindAt));

  const get = (type: string) =>
    parts.find((part) => part.type === type)?.value;

  const year = get("year");
  const month = get("month");
  const day = get("day");

  if (!year || !month || !day) {
    throw new Error("Could not determine reminder local date");
  }

  return `${year}-${month}-${day}`;
}

export async function executeUpdateReminder(
  input: UpdateReminderExecutorInput
): Promise<UpdateReminderExecutionResult> {
  const {
    db,
    userId,
    conversationId,
    sourceMessageId,
    timezone,
    validation,
  } = input;

  if (validation.status !== "ready" || !validation.data) {
    return {
      status: "clarification",
      message: validation.message,
    };
  }

  for (const [name, value] of Object.entries({
    userId,
    conversationId,
    sourceMessageId,
    timezone,
  })) {
    if (typeof value !== "string" || !value.trim()) {
      throw new Error(`Invalid update reminder input: ${name}`);
    }
  }

  // Confirma que a conversa e a mensagem atual pertencem ao usuário.
  await validateOwnership(
    db,
    userId,
    conversationId,
    sourceMessageId
  );

  const { data: reminders, error: queryError } = await db
    .from("reminders")
    .select("*")
    .eq("user_id", userId)
    .eq("status", "pending")
    .gt("remind_at", new Date().toISOString())
    .order("remind_at", { ascending: true })
    .limit(100);

  if (queryError) {
    throw new Error(
      `Could not find reminders to update: ${queryError.message}`
    );
  }

  const pending = (reminders ?? []) as ReminderRecord[];

  if (pending.length === 0) {
    return {
      status: "clarification",
      message: "Não encontrei lembretes pendentes para alterar.",
    };
  }

  const reference = validation.data.reminderReference;
  let candidates = pending;

  if (reference && !isGenericReminderReference(reference)) {
    const normalizedReference = normalizeReminderReference(reference);

    candidates = pending.filter((reminder) => {
      const title = normalizeReminderReference(reminder.title);
      const description = normalizeReminderReference(
        reminder.description ?? ""
      );

      return (
        title === normalizedReference ||
        title.includes(normalizedReference) ||
        description.includes(normalizedReference)
      );
    });

    if (candidates.length === 0) {
      return {
        status: "clarification",
        message: `Não encontrei um lembrete pendente chamado "${reference}". Qual lembrete você deseja alterar?`,
      };
    }
  }

  if (candidates.length > 1) {
    const options = candidates
      .slice(0, 5)
      .map((reminder) => `• ${reminder.title}`)
      .join("\n");

    return {
      status: "clarification",
      message: [
        "Encontrei mais de um lembrete que pode ser esse. Qual deles você deseja alterar?",
        options,
      ].join("\n"),
    };
  }

  const reminder = candidates[0];

  // Se o usuário informou somente um horário, preserva a data local original.
  const date =
    validation.data.date ||
    getReminderLocalDate(reminder.remind_at, timezone);

  const resolution = resolveReminderDateTime(
    date,
    validation.data.time,
    timezone
  );

  if (!resolution.success) {
    const messages: Record<string, string> = {
      missing_date: "Para qual dia você quer reagendar o lembrete?",
      missing_time: "Qual é o novo horário do lembrete?",
      invalid_date: "Não consegui validar a data do lembrete. Pode informar novamente?",
      invalid_time: "Não consegui validar esse horário. Informe, por exemplo, 10h ou 10:30.",
      invalid_timezone: "Não consegui validar seu fuso horário.",
      past_datetime: "Esse novo horário já passou. Para quando deseja reagendar?",
    };

    return {
      status: "clarification",
      message: messages[resolution.error],
    };
  }

  if (new Date(reminder.remind_at).getTime() ===
      new Date(resolution.remindAt).getTime()) {
    return {
      status: "already_updated",
      message: "Esse lembrete já está configurado para esse horário.",
      reminder,
    };
  }

  // Atualização condicional: evita sobrescrever uma alteração concorrente.
  const { data: updated, error: updateError } = await db
    .from("reminders")
    .update({
      remind_at: resolution.remindAt,
    })
    .eq("id", reminder.id)
    .eq("user_id", userId)
    .eq("status", "pending")
    .eq("remind_at", reminder.remind_at)
    .select("*")
    .maybeSingle();

  if (updateError) {
    throw new Error(
      `Could not update reminder: ${updateError.message}`
    );
  }

  if (!updated) {
    return {
      status: "clarification",
      message: "Esse lembrete foi alterado ou deixou de estar pendente. Consulte seus lembretes e tente novamente.",
    };
  }

  const updatedReminder = updated as ReminderRecord;

  await ensureReminderSchedule(db, updatedReminder);

  return {
    status: "updated",
    message: "Lembrete atualizado com sucesso.",
    reminder: updatedReminder,
  };
}

export interface CancelReminderExecutorInput {
  db: SupabaseClient;
  userId: string;
  conversationId: string;
  sourceMessageId: string;
  validation: {
    status: "needs_clarification" | "ready";
    message: string;
    data?: { reminderReference: string };
  };
}

export interface CancelReminderExecutionResult {
  status: "cancelled" | "clarification";
  message: string;
  reminder?: ReminderRecord;
}

function normalizeCancelReference(value: string): string {
  return value
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[^a-z0-9\s]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function reminderMatchesReference(
  reminder: ReminderRecord,
  reference: string
): boolean {
  const normalizedReference = normalizeCancelReference(reference);
  const normalizedTitle = normalizeCancelReference(reminder.title);
  const normalizedDescription = normalizeCancelReference(
    reminder.description ?? ""
  );
  const searchableText = `${normalizedTitle} ${normalizedDescription}`.trim();

  if (
    normalizedTitle === normalizedReference ||
    normalizedTitle.includes(normalizedReference) ||
    normalizedDescription.includes(normalizedReference)
  ) {
    return true;
  }

  // Tolera pequenas diferenças de formulação, sem aceitar uma única
  // palavra genérica como correspondência suficiente.
  const ignoredWords = new Set([
    "a", "as", "o", "os", "de", "da", "do", "das", "dos",
    "um", "uma", "para", "por", "meu", "minha", "lembrete",
    "sobre", "referente",
  ]);
  const referenceWords = normalizedReference
    .split(" ")
    .filter((word) => word.length > 2 && !ignoredWords.has(word));

  if (referenceWords.length < 2) return false;

  const matchedWords = referenceWords.filter((word) =>
    searchableText.includes(word)
  );

  return (
    matchedWords.length >= 2 &&
    matchedWords.length / referenceWords.length >= 0.6
  );
}

export async function executeCancelReminder(
  input: CancelReminderExecutorInput
): Promise<CancelReminderExecutionResult> {
  const { db, userId, conversationId, sourceMessageId, validation } = input;

  if (validation.status !== "ready" || !validation.data) {
    return { status: "clarification", message: validation.message };
  }

  for (const [name, value] of Object.entries({
    userId,
    conversationId,
    sourceMessageId,
    reminderReference: validation.data.reminderReference,
  })) {
    if (typeof value !== "string" || !value.trim()) {
      throw new Error(`Invalid cancel reminder input: ${name}`);
    }
  }

  // Confirma que a mensagem que originou a ação pertence à conversa
  // e que a conversa pertence ao usuário autenticado.
  await validateOwnership(db, userId, conversationId, sourceMessageId);

  const { data, error } = await db
    .from("reminders")
    .select("*")
    .eq("user_id", userId)
    .eq("status", "pending")
    .order("remind_at", { ascending: true })
    .limit(100);

  if (error) {
    throw new Error(`Could not find reminders to cancel: ${error.message}`);
  }

  const pending = (data ?? []) as ReminderRecord[];
  if (pending.length === 0) {
    return {
      status: "clarification",
      message: "Você não tem lembretes pendentes para cancelar.",
    };
  }

  const candidates = pending.filter((reminder) =>
    reminderMatchesReference(reminder, validation.data!.reminderReference)
  );

  if (candidates.length === 0) {
    return {
      status: "clarification",
      message: `Não encontrei um lembrete pendente relacionado a "${validation.data.reminderReference}". Confira o assunto ou consulte seus lembretes.`,
    };
  }

  if (candidates.length > 1) {
    const options = candidates
      .slice(0, 5)
      .map((reminder) => `• ${reminder.title}`)
      .join("\n");

    return {
      status: "clarification",
      message: [
        "Encontrei mais de um lembrete parecido. Qual deles você deseja cancelar?",
        options,
      ].join("\n"),
    };
  }

  const reminder = candidates[0];
  const { data: cancelled, error: updateError } = await db
    .from("reminders")
    .update({ status: "cancelled" })
    .eq("id", reminder.id)
    .eq("user_id", userId)
    .eq("status", "pending")
    .select("*")
    .maybeSingle();

  if (updateError) {
    throw new Error(`Could not cancel reminder: ${updateError.message}`);
  }

  if (!cancelled) {
    return {
      status: "clarification",
      message: "Esse lembrete foi alterado por outra operação e não está mais pendente. Consulte seus lembretes e tente novamente.",
    };
  }

  return {
    status: "cancelled",
    message: "Lembrete cancelado com sucesso.",
    reminder: cancelled as ReminderRecord,
  };
}

async function ensureReminderSchedule(
  db: SupabaseClient,
  reminder: ReminderRecord
): Promise<void> {
  const { error: deliveryError } = await db
    .from("reminder_deliveries")
    .upsert(
      {
        reminder_id: reminder.id,
        scheduled_for: reminder.remind_at,
        schedule_status: "pending",
        delivery_status: "pending",
      },
      { onConflict: "reminder_id", ignoreDuplicates: true }
    );

  if (deliveryError) {
    throw new Error(
      `Could not prepare reminder delivery: ${deliveryError.message}`
    );
  }

  const { error: scheduleError } = await (async () => {
    try {
      const scheduleName = await createReminderSchedule({
        reminderId: reminder.id,
        remindAt: reminder.remind_at,
      });

      const { error } = await db
        .from("reminder_deliveries")
        .update({
          schedule_name: scheduleName,
          scheduled_for: reminder.remind_at,
          schedule_status: "active",
          last_error: null,
        })
        .eq("reminder_id", reminder.id);

      return { error };
    } catch (error) {
      const message =
        error instanceof Error ? error.message : String(error);

      const { error: updateError } = await db
        .from("reminder_deliveries")
        .update({
          schedule_status: "error",
          last_error: message.slice(0, 1000),
        })
        .eq("reminder_id", reminder.id);

      if (updateError) {
        console.error("Could not persist scheduler error:", updateError);
      }

      throw error;
    }
  })();

  if (scheduleError) {
    throw new Error(
      `Could not activate reminder schedule: ${scheduleError.message}`
    );
  }
}
