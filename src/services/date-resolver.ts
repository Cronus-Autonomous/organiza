
export type DateResolutionError =
  | "missing_date"
  | "missing_time"
  | "invalid_date"
  | "invalid_time"
  | "invalid_timezone"
  | "past_datetime";

export type DateResolution =
  | {
      success: true;
      remindAt: string;
      timezone: string;
    }
  | {
      success: false;
      error: DateResolutionError;
    };

interface DateParts {
  year: number;
  month: number;
  day: number;
}

interface TimeParts {
  hour: number;
  minute: number;
}

const WEEKDAYS: Record<string, number> = {
  domingo: 0,
  segunda: 1,
  "segunda-feira": 1,
  terca: 2,
  "terca-feira": 2,
  quarta: 3,
  "quarta-feira": 3,
  quinta: 4,
  "quinta-feira": 4,
  sexta: 5,
  "sexta-feira": 5,
  sabado: 6,
};

function normalize(value: string): string {
  return value
    .trim()
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "");
}

function getLocalDate(date: Date, timezone: string): DateParts {
  const formatter = new Intl.DateTimeFormat("en-CA", {
    timeZone: timezone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  });

  const parts = formatter.formatToParts(date);
  const get = (type: string) =>
    Number(parts.find((part) => part.type === type)?.value);

  return {
    year: get("year"),
    month: get("month"),
    day: get("day"),
  };
}

function addDays(date: DateParts, amount: number): DateParts {
  const result = new Date(
    Date.UTC(date.year, date.month - 1, date.day + amount)
  );

  return {
    year: result.getUTCFullYear(),
    month: result.getUTCMonth() + 1,
    day: result.getUTCDate(),
  };
}

function isValidDate(parts: DateParts): boolean {
  const date = new Date(
    Date.UTC(parts.year, parts.month - 1, parts.day)
  );

  return (
    date.getUTCFullYear() === parts.year &&
    date.getUTCMonth() + 1 === parts.month &&
    date.getUTCDate() === parts.day
  );
}

function parseDate(
  value: string,
  timezone: string,
  now: Date
): DateParts | null {
  const normalized = normalize(value);
  const today = getLocalDate(now, timezone);

  if (normalized === "hoje") return today;
  if (normalized === "amanha") return addDays(today, 1);
  if (normalized === "depois de amanha") return addDays(today, 2);

  // YYYY-MM-DD
  const isoMatch = normalized.match(/^(\d{4})-(\d{2})-(\d{2})$/);

  if (isoMatch) {
    const result = {
      year: Number(isoMatch[1]),
      month: Number(isoMatch[2]),
      day: Number(isoMatch[3]),
    };

    return isValidDate(result) ? result : null;
  }

  // DD/MM/YYYY ou DD/MM
  const numericMatch = normalized.match(
    /^(\d{1,2})\/(\d{1,2})(?:\/(\d{4}))?$/
  );

  if (numericMatch) {
    const day = Number(numericMatch[1]);
    const month = Number(numericMatch[2]);
    let year = numericMatch[3]
      ? Number(numericMatch[3])
      : today.year;

    let result = { year, month, day };

    if (!isValidDate(result)) return null;

    // Sem ano: se a data já passou, considera o próximo ano.
    if (!numericMatch[3]) {
      const todayValue = Date.UTC(today.year, today.month - 1, today.day);
      const resultValue = Date.UTC(year, month - 1, day);

      if (resultValue < todayValue) {
        year += 1;
        result = { year, month, day };
      }
    }

    return result;
  }

  // Próxima ocorrência do dia da semana mencionado.
  const weekday = WEEKDAYS[normalized];

  if (weekday !== undefined) {
    const todayWeekday = new Date(
      Date.UTC(today.year, today.month - 1, today.day)
    ).getUTCDay();

    const daysAhead = (weekday - todayWeekday + 7) % 7 || 7;

    return addDays(today, daysAhead);
  }

  return null;
}

function parseTime(value: string): TimeParts | null {
  const normalized = normalize(value)
    .replace(/\s+/g, "")
    .replace("horas", "h")
    .replace("hora", "h");

  const match = normalized.match(
    /^(\d{1,2})(?::(\d{2})h?|h(?:(\d{2}))?|)$/
  );

  if (!match) return null;

  const hour = Number(match[1]);
  const minute = Number(match[2] ?? match[3] ?? 0);

  if (hour < 0 || hour > 23 || minute < 0 || minute > 59) {
    return null;
  }

  return { hour, minute };
}

function getZonedParts(
  date: Date,
  timezone: string
): DateParts & TimeParts {
  const formatter = new Intl.DateTimeFormat("en-GB", {
    timeZone: timezone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hourCycle: "h23",
  });

  const parts = formatter.formatToParts(date);
  const get = (type: string) =>
    Number(parts.find((part) => part.type === type)?.value);

  return {
    year: get("year"),
    month: get("month"),
    day: get("day"),
    hour: get("hour"),
    minute: get("minute"),
  };
}

/**
 * Converte uma data/hora local do usuário em um instante UTC.
 * A conversão considera o fuso e as mudanças de horário.
 */
function localDateTimeToUtc(
  date: DateParts,
  time: TimeParts,
  timezone: string
): Date | null {
  const targetUtc = Date.UTC(
    date.year,
    date.month - 1,
    date.day,
    time.hour,
    time.minute
  );

  let candidate = targetUtc;

  // Ajusta a diferença entre o horário local desejado e o horário UTC.
  for (let i = 0; i < 4; i++) {
    const actual = getZonedParts(new Date(candidate), timezone);

    const actualAsUtc = Date.UTC(
      actual.year,
      actual.month - 1,
      actual.day,
      actual.hour,
      actual.minute
    );

    const difference = targetUtc - actualAsUtc;

    if (difference === 0) break;

    candidate += difference;
  }

  const result = new Date(candidate);
  const verified = getZonedParts(result, timezone);

  // Rejeita horários locais inexistentes, por exemplo durante
  // a transição de horário de verão em determinados fusos.
  if (
    verified.year !== date.year ||
    verified.month !== date.month ||
    verified.day !== date.day ||
    verified.hour !== time.hour ||
    verified.minute !== time.minute
  ) {
    return null;
  }

  return result;
}

export function resolveReminderDateTime(
  dateValue: string | null,
  timeValue: string | null,
  timezone: string,
  now: Date = new Date()
): DateResolution {
  if (!dateValue?.trim()) {
    return { success: false, error: "missing_date" };
  }

  if (!timeValue?.trim()) {
    return { success: false, error: "missing_time" };
  }

  try {
    // Valida se o fuso é reconhecido pelo runtime.
    new Intl.DateTimeFormat("en-US", { timeZone: timezone });
  } catch {
    return { success: false, error: "invalid_timezone" };
  }

  const date = parseDate(dateValue, timezone, now);

  if (!date) {
    return { success: false, error: "invalid_date" };
  }

  const time = parseTime(timeValue);

  if (!time) {
    return { success: false, error: "invalid_time" };
  }

  const resolved = localDateTimeToUtc(date, time, timezone);

  if (!resolved) {
    return { success: false, error: "invalid_date" };
  }

  if (resolved.getTime() <= now.getTime()) {
    return { success: false, error: "past_datetime" };
  }

  return {
    success: true,
    remindAt: resolved.toISOString(),
    timezone,
  };
}
