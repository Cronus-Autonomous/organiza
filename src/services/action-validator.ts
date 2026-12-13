
import type { IntentResult } from "./intent-orchestrator";
import {
  resolveReminderDateTime,
  type DateResolutionError,
} from "./date-resolver";

export type ReminderValidationStatus =
  | "not_applicable"
  | "needs_clarification"
  | "confirmation_required"
  | "ready";

export interface ReminderValidationResult {
  status: ReminderValidationStatus;
  message: string;
  data?: {
    title: string;
    description: string;
    remindAt: string;
    timezone: string;
  };
}

interface ValidationOptions {
  timezone: string;
  now?: Date;
}

const MIN_EXECUTION_CONFIDENCE = 0.85;
const MIN_CLARIFICATION_CONFIDENCE = 0.65;

function clarification(message: string): ReminderValidationResult {
  return {
    status: "needs_clarification",
    message,
  };
}

function formatReminderDate(
  remindAt: string,
  timezone: string
): string {
  return new Intl.DateTimeFormat("pt-BR", {
    timeZone: timezone,
    dateStyle: "short",
    timeStyle: "short",
  }).format(new Date(remindAt));
}

function getDateErrorMessage(
  error: DateResolutionError
): string {
  switch (error) {
    case "missing_date":
      return "Para quando você quer esse lembrete?";

    case "missing_time":
      return "A que horas devo te lembrar?";

    case "invalid_date":
      return "Não consegui identificar essa data. Pode informar novamente?";

    case "invalid_time":
      return "Não consegui identificar esse horário. Pode informar, por exemplo, 09:30?";

    case "invalid_timezone":
      return "Não consegui validar seu fuso horário. Precisamos corrigir essa configuração antes de criar o lembrete.";

    case "past_datetime":
      return "Esse horário já passou. Para quando devo reagendar o lembrete?";

    default:
      return "Não consegui validar a data e o horário. Pode informar novamente?";
  }
}

/**
 * Valida se uma intenção create_reminder pode ser executada.
 *
 * Não grava dados no banco e não envia mensagens.
 * Sua responsabilidade é exclusivamente validar e preparar a ação.
 */
export function validateReminderAction(
  intentResult: IntentResult,
  options: ValidationOptions
): ReminderValidationResult {
  const { timezone, now = new Date() } = options;

  if (intentResult.intent !== "create_reminder") {
    return {
      status: "not_applicable",
      message: "Esta validação é exclusiva para criação de lembretes.",
    };
  }

  if (
    !Number.isFinite(intentResult.confidence) ||
    intentResult.confidence < 0 ||
    intentResult.confidence > 1
  ) {
    return clarification(
      "Não consegui entender com segurança o que você deseja. Pode explicar novamente?"
    );
  }

  if (intentResult.confidence < MIN_CLARIFICATION_CONFIDENCE) {
    return clarification(
      "Não entendi bem o que você deseja fazer. Pode explicar novamente?"
    );
  }

  if (intentResult.confidence < MIN_EXECUTION_CONFIDENCE) {
    return clarification(
      "Entendi parcialmente seu pedido, mas quero confirmar o que você deseja antes de continuar. Pode reformular?"
    );
  }

  const description = intentResult.entities?.description?.trim();
  const rawDate = intentResult.entities?.date?.trim();
  const date = rawDate && rawDate.toLowerCase() !== "null" ? rawDate : null;
  const time = intentResult.entities?.time?.trim();

  if (!description) {
    return clarification(
      "O que exatamente você gostaria que eu lembrasse?"
    );
  }

  if (!date) {
    return clarification(
      "Para qual dia você quer esse lembrete?"
    );
  }

  if (!time) {
    return clarification(
      "A que horas devo te lembrar?"
    );
  }

  const resolution = resolveReminderDateTime(
    date,
    time,
    timezone,
    now
  );

  if (!resolution.success) {
    return clarification(
      getDateErrorMessage(resolution.error)
    );
  }

  const data = {
    title: description,
    description,
    remindAt: resolution.remindAt,
    timezone: resolution.timezone,
  };

  // A confirmação solicitada pelo classificador é respeitada,
  // mas não substitui as validações independentes deste módulo.
  if (intentResult.requires_confirmation) {
    const formattedDate = formatReminderDate(
      data.remindAt,
      data.timezone
    );

    return {
      status: "confirmation_required",
      message: `Posso criar o lembrete "${data.title}" para ${formattedDate}?`,
      data,
    };
  }

  return {
    status: "ready",
    message: "Lembrete validado e pronto para execução.",
    data,
  };
}


export interface UpdateReminderValidationResult {
  status: "needs_clarification" | "ready";
  message: string;
  data?: {
    reminderReference: string | null;
    date: string | null;
    time: string;
  };
}

/**
 * Valida os dados necessários para alterar um lembrete existente.
 * Não consulta nem modifica o banco de dados.
 */
export function validateUpdateReminderAction(
  intentResult: IntentResult
): UpdateReminderValidationResult {
  if (intentResult.intent !== "update_reminder") {
    return {
      status: "needs_clarification",
      message: "Não identifiquei uma solicitação de alteração de lembrete.",
    };
  }

  if (
    !Number.isFinite(intentResult.confidence) ||
    intentResult.confidence < 0 ||
    intentResult.confidence > 1 ||
    intentResult.confidence < 0.85
  ) {
    return {
      status: "needs_clarification",
      message: "Não consegui identificar com segurança qual alteração você deseja fazer. Pode explicar novamente?",
    };
  }

  const reminderReference =
    intentResult.entities?.reminder_reference?.trim() || null;

  const date = intentResult.entities?.date?.trim() || null;
  const rawTime = intentResult.entities?.time?.trim();

  if (!rawTime) {
    return {
      status: "needs_clarification",
      message: "Qual é o novo horário do lembrete?",
    };
  }

  // Aceita formatos como 10h, 10:00, 10h30 e 10 horas.
  
  const normalizedTime = rawTime
    .toLowerCase()
    .replace(/\s*horas?\s*/g, "")
    .trim();

  const timeMatch = normalizedTime.match(
    /^(\d{1,2})(?:\s*(?:h|:)\s*(\d{1,2})?)?$/
  );

  if (!timeMatch) {
    return {
      status: "needs_clarification",
      message: "Não consegui identificar o novo horário. Informe, por exemplo, 10h ou 10:30.",
    };
  }

  const hours = Number(timeMatch[1]);
  const minutes = Number(timeMatch[2] ?? "0");

  if (
    !Number.isInteger(hours) ||
    !Number.isInteger(minutes) ||
    hours < 0 ||
    hours > 23 ||
    minutes < 0 ||
    minutes > 59
  ) {
    return {
      status: "needs_clarification",
      message: "Esse horário não é válido. Informe um horário entre 00:00 e 23:59.",
    };
  }

  const time = `${String(hours).padStart(2, "0")}:${String(minutes).padStart(2, "0")}`;

  return {
    status: "ready",
    message: "Alteração validada e pronta para execução.",
    data: {
      reminderReference,
      date,
      time,
    },
  };
}

export interface CancelReminderValidationResult {
  status: "needs_clarification" | "ready";
  message: string;
  data?: {
    reminderReference: string;
  };
}

/**
 * Valida os dados necessários para cancelar um lembrete existente.
 * Não consulta nem modifica o banco de dados.
 */
export function validateCancelReminderAction(
  intentResult: IntentResult
): CancelReminderValidationResult {
  if (intentResult.intent !== "cancel_reminder") {
    return {
      status: "needs_clarification",
      message: "Não identifiquei uma solicitação de cancelamento de lembrete.",
    };
  }

  if (
    !Number.isFinite(intentResult.confidence) ||
    intentResult.confidence < 0 ||
    intentResult.confidence > 1 ||
    intentResult.confidence < MIN_EXECUTION_CONFIDENCE
  ) {
    return {
      status: "needs_clarification",
      message: "Não consegui identificar com segurança qual lembrete você deseja cancelar. Pode explicar novamente?",
    };
  }

  const reminderReference =
    intentResult.entities?.reminder_reference?.trim() || null;

  if (!reminderReference) {
    return {
      status: "needs_clarification",
      message: "Qual lembrete você deseja cancelar? Informe o título ou o assunto do lembrete.",
    };
  }

  const genericReferences = [
    "lembrete",
    "este lembrete",
    "esse lembrete",
    "o lembrete",
    "aquele lembrete",
    "o lembrete anterior",
  ];
  const normalizedReference = reminderReference
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[.!?,]/g, "")
    .trim();

  if (genericReferences.includes(normalizedReference)) {
    return {
      status: "needs_clarification",
      message: "Qual é o assunto do lembrete que você deseja cancelar?",
    };
  }

  return {
    status: "ready",
    message: "Cancelamento validado e pronto para execução.",
    data: { reminderReference },
  };
}

