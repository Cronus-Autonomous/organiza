import type { ActionRouterInput, ActionRouterResult } from "./action-router";
import { resolveReminderDateTime } from "./date-resolver";
import { createGoogleCalendarEvent } from "./google-calendar-oauth";
import { executeReminder } from "./reminder-executor";

const minute = 60_000;
const defaultDurationMinutes = 30;
const maxCalendarReminderMinutes = 40_320;

function positiveMinutes(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

export async function runCalendarEventAction(
  input: ActionRouterInput,
  timezone: string
): Promise<Pick<ActionRouterResult, "reply" | "actionStatus">> {
  const clarify = (reply: string) => ({ reply, actionStatus: "clarification" as const });
  const { intentResult, db, userId, sourceMessageId, conversationId } = input;
  const { entities, confidence } = intentResult;
  const title = entities.description?.trim();
  const duration = entities.event_duration_minutes ?? defaultDurationMinutes;
  const advance = entities.event_reminder_minutes_before;
  const wantsReminder = entities.event_reminder_requested === true || advance != null;

  if (!title) return clarify("Qual é o nome do compromisso?");
  if (!entities.date?.trim()) return clarify("Para qual dia você quer agendar o compromisso?");
  if (!entities.time?.trim()) return clarify("A que horas começa o compromisso?");
  if (!positiveMinutes(duration)) return clarify("Quanto tempo vai durar o compromisso?");
  if (wantsReminder && !positiveMinutes(advance)) {
    return clarify("Com quanto tempo de antecedência devo te lembrar?");
  }
  if (advance != null && advance > maxCalendarReminderMinutes) {
    return clarify("O Google Agenda aceita avisos com até 4 semanas de antecedência. Qual antecedência você prefere?");
  }
  if (!Number.isFinite(confidence) || confidence < 0.85 || confidence > 1 ||
      intentResult.requires_confirmation) {
    return clarify("Pode reformular o pedido com o nome, a data e o horário do compromisso?");
  }

  const now = new Date();
  const start = resolveReminderDateTime(entities.date, entities.time, timezone, now);
  if (!start.success) {
    return clarify(start.error === "past_datetime"
      ? "Esse horário já passou. Qual é a nova data e hora do compromisso?"
      : "Qual é a data e a hora de início do compromisso? Exemplo: amanhã às 14h.");
  }

  const startsAt = Date.parse(start.remindAt);
  const end = new Date(startsAt + duration * minute);
  if (!Number.isFinite(end.getTime()) || end.getUTCFullYear() > 9999) {
    return clarify("Qual é a duração do compromisso em minutos ou horas?");
  }

  const reminderAt = advance == null ? null : new Date(startsAt - advance * minute);
  if (reminderAt && !(reminderAt.getTime() > now.getTime())) {
    return clarify("Com essa antecedência, o horário do aviso já passou. Com quanto tempo de antecedência devo te lembrar?");
  }

  const event = await createGoogleCalendarEvent(db, input.calendarSecrets ?? {}, userId, sourceMessageId, {
    title,
    startAt: start.remindAt,
    endAt: end.toISOString(),
    reminderMinutesBefore: advance ?? undefined,
  });
  if (!event.ok) return { reply: event.reply, actionStatus: "replied" };

  const formatter = new Intl.DateTimeFormat("pt-BR", {
    timeZone: timezone,
    dateStyle: "short",
    timeStyle: "short",
  });
  const lines = [
    `📅 ${title} agendado no Google Agenda.`,
    formatter.formatRange(new Date(startsAt), end),
  ];
  if (reminderAt) {
    try {
      const execution = await executeReminder({
        db,
        userId,
        conversationId,
        sourceMessageId,
        validation: {
          status: "ready",
          message: "",
          data: {
            title,
            description: `Início do compromisso: ${formatter.format(new Date(startsAt))}.`,
            remindAt: reminderAt.toISOString(),
            timezone,
          },
        },
      });
      lines.push(`🔔 Aviso pelo WhatsApp em ${formatter.format(new Date(execution.reminder.remind_at))}.`);
    } catch {
      console.error("Could not confirm the WhatsApp reminder for a calendar event", { sourceMessageId });
      lines.push("Não consegui confirmar o aviso pelo WhatsApp. Consulte seus lembretes antes de criar outro.");
    }
  }
  if (event.htmlLink) lines.push(event.htmlLink);
  return { reply: lines.join("\n"), actionStatus: "executed" };
}
