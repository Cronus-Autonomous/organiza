
import type { Context } from "aws-lambda";
import {
  SecretsManagerClient,
  GetSecretValueCommand,
} from "@aws-sdk/client-secrets-manager";
import { createClient, SupabaseClient } from "@supabase/supabase-js";
import { sendWhatsAppText, WhatsAppSenderError } from "../services/whatsapp-sender";

interface AppSecrets {
  SUPABASE_URL: string;
  SUPABASE_SERVICE_ROLE_KEY: string;
  WHATSAPP_ACCESS_TOKEN: string;
  WHATSAPP_PHONE_NUMBER_ID: string;
}

interface ReminderEvent {
  reminderId: string;
}

interface Reminder {
  id: string;
  user_id: string;
  conversation_id: string | null;
  title: string;
  description: string | null;
  remind_at: string;
}

interface ClaimedDelivery {
  reminder_id: string;
  attempt_count: number;
}

const secretsManager = new SecretsManagerClient({});
let secretsPromise: Promise<AppSecrets> | undefined;
let supabaseClient: SupabaseClient | undefined;

async function getSecrets(): Promise<AppSecrets> {
  if (!secretsPromise) {
    secretsPromise = (async () => {
      const secretArn = process.env.SECRET_ARN;

      if (!secretArn) {
        throw new Error("Missing SECRET_ARN environment variable");
      }

      const result = await secretsManager.send(
        new GetSecretValueCommand({ SecretId: secretArn })
      );

      if (!result.SecretString) {
        throw new Error("SecretString is empty");
      }

      const parsed = JSON.parse(result.SecretString) as AppSecrets;

      const requiredKeys: (keyof AppSecrets)[] = [
        "SUPABASE_URL",
        "SUPABASE_SERVICE_ROLE_KEY",
        "WHATSAPP_ACCESS_TOKEN",
        "WHATSAPP_PHONE_NUMBER_ID",
      ];

      for (const key of requiredKeys) {
        if (!parsed[key]) {
          throw new Error(`Missing secret field: ${key}`);
        }
      }

      return parsed;
    })().catch((error) => {
      secretsPromise = undefined;
      throw error;
    });
  }

  return secretsPromise;
}

async function getSupabase(): Promise<SupabaseClient> {
  if (!supabaseClient) {
    const secrets = await getSecrets();

    supabaseClient = createClient(
      secrets.SUPABASE_URL,
      secrets.SUPABASE_SERVICE_ROLE_KEY,
      {
        auth: {
          persistSession: false,
          autoRefreshToken: false,
        },
      }
    );
  }

  return supabaseClient;
}

function validateEvent(event: ReminderEvent): void {
  if (
    !event ||
    typeof event.reminderId !== "string" ||
    !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(
      event.reminderId
    )
  ) {
    throw new Error("Invalid reminder dispatcher event");
  }
}

async function claimDelivery(
  db: SupabaseClient,
  reminderId: string
): Promise<ClaimedDelivery | null> {
  const { data, error } = await db.rpc(
    "claim_reminder_delivery",
    { p_reminder_id: reminderId }
  );

  if (error) {
    throw new Error(`Could not claim reminder delivery: ${error.message}`);
  }

  const claimed = Array.isArray(data) ? data[0] : null;
  return (claimed as ClaimedDelivery | undefined) ?? null;
}

async function loadReminder(
  db: SupabaseClient,
  reminderId: string
): Promise<Reminder> {
  const { data, error } = await db
    .from("reminders")
    .select("id, user_id, conversation_id, title, description, remind_at")
    .eq("id", reminderId)
    .single();

  if (error || !data) {
    throw new Error(
      `Could not load reminder: ${error?.message ?? "not found"}`
    );
  }

  return data as Reminder;
}

interface UserReminderSettings {
  whatsapp_id: string;
  timezone: string;
}

async function loadRecipient(
  db: SupabaseClient,
  userId: string
): Promise<UserReminderSettings> {
  const { data, error } = await db
    .from("users")
    .select("whatsapp_id, timezone")
    .eq("id", userId)
    .single();

  if (error || !data?.whatsapp_id || !data?.timezone) {
    throw new Error(
      `Could not load WhatsApp recipient or timezone: ${
        error?.message ?? "missing user settings"
      }`
    );
  }

  return data as UserReminderSettings;
}

function buildReminderMessage(
  reminder: Reminder,
  timezone: string
): string {
  const date = new Intl.DateTimeFormat("pt-BR", {
    dateStyle: "short",
    timeStyle: "short",
    timeZone: timezone,
  }).format(new Date(reminder.remind_at));

  return [
    `⏰ Lembrete: ${reminder.title}`,
    reminder.description ? `\n${reminder.description}` : "",
    `\n📅 ${date}`,
  ].join("");
}

async function markDeliveryFailure(
  db: SupabaseClient,
  reminderId: string,
  error: unknown
): Promise<void> {
  const message =
    error instanceof Error ? error.message : String(error);

  // Sem resposta HTTP, ou com erro 429/5xx, não sabemos com
  // segurança se a Meta aceitou a mensagem. Não reenviar cegamente.
  const ambiguous =
    !(error instanceof WhatsAppSenderError) ||
    !error.httpStatus ||
    error.httpStatus === 429 ||
    error.httpStatus >= 500;

  const status = ambiguous ? "unknown" : "failed";

  const { error: updateError } = await db
    .from("reminder_deliveries")
    .update({
      delivery_status: status,
      last_error: message.slice(0, 1000),
    })
    .eq("reminder_id", reminderId)
    .eq("delivery_status", "processing");

  if (updateError) {
    console.error("Could not persist delivery failure:", updateError);
  }

  if (!ambiguous) {
    const { error: reminderError } = await db
      .from("reminders")
      .update({ status: "failed" })
      .eq("id", reminderId)
      .eq("status", "pending");

    if (reminderError) {
      console.error("Could not mark reminder as failed:", reminderError);
    }
  }
}

export async function handler(
  event: ReminderEvent,
  _context: Context
): Promise<{ status: string; reminderId?: string }> {
  validateEvent(event);

  const db = await getSupabase();
  const secrets = await getSecrets();

  const claimed = await claimDelivery(db, event.reminderId);

  if (!claimed) {
    console.info("Reminder delivery was not claimed; skipping.", {
      reminderId: event.reminderId,
    });

    return {
      status: "skipped",
      reminderId: event.reminderId,
    };
  }

  try {
    const reminder = await loadReminder(db, event.reminderId);
    const userSettings = await loadRecipient(db, reminder.user_id);
    const message = buildReminderMessage(
    reminder,
    userSettings.timezone
    );

    const sent = await sendWhatsAppText({
      accessToken: secrets.WHATSAPP_ACCESS_TOKEN,
      phoneNumberId: secrets.WHATSAPP_PHONE_NUMBER_ID,
      recipient: userSettings.whatsapp_id,
      message,
    });

    // O envio já foi aceito pela Meta. A persistência da mensagem
    // é feita sem provocar um segundo envio em caso de falha.
    const { data: outbound, error: messageError } = await db
      .from("messages")
      .insert({
        conversation_id: reminder.conversation_id,
        external_message_id: sent.messageId,
        direction: "outbound",
        message_type: "text",
        content: message,
        status: "sent",
        raw_payload: {
          provider: "whatsapp_cloud_api",
          recipient: sent.recipient,
          reminder_id: reminder.id,
        },
      })
      .select("id")
      .maybeSingle();

    if (messageError) {
      console.error("Could not persist outbound reminder message:", {
        reminderId: reminder.id,
        messageId: sent.messageId,
        error: messageError.message,
      });
    }

    const { error: deliveryError } = await db
      .from("reminder_deliveries")
      .update({
        delivery_status: "sent",
        meta_message_id: sent.messageId,
        outbound_message_id: outbound?.id ?? null,
        sent_at: new Date().toISOString(),
        last_error: null,
      })
      .eq("reminder_id", reminder.id)
      .eq("delivery_status", "processing");

    if (deliveryError) {
      // Não reenviamos: a Meta já aceitou a mensagem.
      console.error("Could not persist successful delivery:", {
        reminderId: reminder.id,
        messageId: sent.messageId,
        error: deliveryError.message,
      });

      throw new Error(
        "Message sent, but delivery state could not be persisted"
      );
    }

    return {
      status: "sent",
      reminderId: reminder.id,
    };
  } catch (error) {
    await markDeliveryFailure(db, event.reminderId, error);
    throw error;
  }
}
