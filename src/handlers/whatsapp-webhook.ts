
import type { APIGatewayProxyEventV2, APIGatewayProxyResultV2, SQSEvent } from "aws-lambda";
import {
  SecretsManagerClient,
  GetSecretValueCommand,
} from "@aws-sdk/client-secrets-manager";
import { createClient, SupabaseClient } from "@supabase/supabase-js";
import {
  createHmac,
  timingSafeEqual,
} from "node:crypto";
import { classifyIntent, IntentResult } from "../services/intent-orchestrator";
import {
  routeInboundAction,
} from "../services/action-router";
import { transcribeWhatsAppAudio } from "../services/whatsapp-audio";
import { sendWhatsAppText } from "../services/whatsapp-sender";
import type { IntentHistoryMessage } from "../services/intent-orchestrator";
import {
  enqueueInboundTurn,
  processInboundTurnEvents,
} from "../services/inbound-turn-buffer";

import {
  completeGoogleCalendarAuthorization,
  getGoogleCalendarConnectReply,
  getGoogleCalendarTestReply,
  googleCalendarCallbackPath,
  type GoogleCalendarSecrets,
} from "../services/google-calendar-oauth";

interface AppSecrets extends GoogleCalendarSecrets {
  SUPABASE_URL: string;
  SUPABASE_SERVICE_ROLE_KEY: string;
  WHATSAPP_ACCESS_TOKEN: string;
  WHATSAPP_APP_SECRET: string;
  WHATSAPP_VERIFY_TOKEN: string;
  OPENAI_API_KEY: string;
}

interface WhatsAppMessage {
  id: string;
  from: string;
  timestamp?: string;
  type?: string;
  text?: { body?: string };
  audio?: { id?: string; mime_type?: string };
  button?: { text?: string };
  interactive?: {
    button_reply?: { title?: string };
    list_reply?: { title?: string };
  };
  image?: { caption?: string };
  document?: { caption?: string; filename?: string };
  video?: { caption?: string };
  [key: string]: unknown;
}

interface WhatsAppStatus {
  id: string;
  status: string;
  timestamp?: string;
  recipient_id?: string;
}

interface WhatsAppWebhookPayload {
  entry?: Array<{
    changes?: Array<{
      value?: {
        metadata?: {
          phone_number_id?: string;
        };
        contacts?: Array<{
          wa_id?: string;
          profile?: { name?: string };
        }>;
        messages?: WhatsAppMessage[];
        statuses?: WhatsAppStatus[];
      };
    }>;
  }>;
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
        "WHATSAPP_APP_SECRET",
        "WHATSAPP_VERIFY_TOKEN",
        "OPENAI_API_KEY"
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

function response(
  statusCode: number,
  body: string,
  contentType = "application/json"
): APIGatewayProxyResultV2 {
  return {
    statusCode,
    headers: {
      "content-type": contentType,
    },
    body,
  };
}

function getQueryParameter(
  event: APIGatewayProxyEventV2,
  name: string
): string | undefined {
  const raw = new URLSearchParams(event.rawQueryString ?? "");
  return raw.get(name) ?? event.queryStringParameters?.[name];
}

function safeCompare(a: string, b: string): boolean {
  const aBuffer = Buffer.from(a);
  const bBuffer = Buffer.from(b);

  return (
    aBuffer.length === bBuffer.length &&
    timingSafeEqual(aBuffer, bBuffer)
  );
}

function getRawBody(event: APIGatewayProxyEventV2): Buffer {
  if (!event.body) return Buffer.from("");

  return event.isBase64Encoded
    ? Buffer.from(event.body, "base64")
    : Buffer.from(event.body, "utf8");
}

async function verifyMetaWebhook(
  event: APIGatewayProxyEventV2
): Promise<APIGatewayProxyResultV2> {
  const secrets = await getSecrets();

  const mode = getQueryParameter(event, "hub.mode");
  const token = getQueryParameter(event, "hub.verify_token");
  const challenge = getQueryParameter(event, "hub.challenge");

  if (
    mode === "subscribe" &&
    token &&
    challenge &&
    safeCompare(token, secrets.WHATSAPP_VERIFY_TOKEN)
  ) {
    return response(200, challenge, "text/plain");
  }

  return response(403, "Webhook verification failed", "text/plain");
}

function isValidMetaSignature(
  rawBody: Buffer,
  signature: string | undefined,
  appSecret: string
): boolean {
  if (!signature || !signature.startsWith("sha256=")) {
    return false;
  }

  const receivedHash = signature.slice("sha256=".length);
  const expectedHash = createHmac("sha256", appSecret)
    .update(rawBody)
    .digest("hex");

  return safeCompare(receivedHash, expectedHash);
}

function extractMessageContent(message: WhatsAppMessage): string {
  if (message.text?.body) return message.text.body;
  if (message.button?.text) return message.button.text;

  if (message.interactive?.button_reply?.title) {
    return message.interactive.button_reply.title;
  }

  if (message.interactive?.list_reply?.title) {
    return message.interactive.list_reply.title;
  }

  if (message.image?.caption) return message.image.caption;
  if (message.document?.caption) return message.document.caption;
  if (message.document?.filename) return message.document.filename;
  if (message.video?.caption) return message.video.caption;

  return message.type ? `[${message.type}]` : "[unsupported message]";
}

async function getOrCreateUser(
  db: SupabaseClient,
  whatsappId: string,
  displayName?: string
): Promise<string> {
  const phoneE164 = whatsappId.startsWith("+")
    ? whatsappId
    : `+${whatsappId}`;

  const { data, error } = await db
    .from("users")
    .upsert(
      {
        whatsapp_id: whatsappId,
        phone_e164: phoneE164,
        ...(displayName ? { display_name: displayName } : {}),
      },
      { onConflict: "whatsapp_id" }
    )
    .select("id")
    .single();

  if (error) throw error;
  return data.id as string;
}

async function getOrCreateConversation(
  db: SupabaseClient,
  userId: string
): Promise<string> {
  const findActiveConversation = async (): Promise<string | null> => {
    const { data, error } = await db
      .from("conversations")
      .select("id")
      .eq("user_id", userId)
      .eq("channel", "whatsapp")
      .eq("status", "active")
      .order("created_at", { ascending: false })
      .limit(1)
      .maybeSingle();

    if (error) throw error;

    return data?.id as string | null;
  };

  const existingId = await findActiveConversation();

  if (existingId) return existingId;

  const { data: created, error: insertError } = await db
    .from("conversations")
    .insert({
      user_id: userId,
      channel: "whatsapp",
      status: "active",
      last_message_at: new Date().toISOString(),
    })
    .select("id")
    .single();

  if (!insertError) {
    return created.id as string;
  }

  // Outra execução pode ter criado a conversa simultaneamente.
  if (insertError.code === "23505") {
    const concurrentId = await findActiveConversation();

    if (concurrentId) return concurrentId;
  }

  throw insertError;
}

async function saveInboundMessage(
  db: SupabaseClient,
  message: WhatsAppMessage,
  displayName: string | undefined,
  rawPayload: WhatsAppWebhookPayload
): Promise<{
  status: "saved" | "duplicate";
  messageId: string;
  content: string;
  userId: string;
  conversationId: string;
}> {
  const userId = await getOrCreateUser(
    db,
    message.from,
    displayName
  );

  const conversationId = await getOrCreateConversation(
    db,
    userId
  );

  const content = extractMessageContent(message);

  const { data: inserted, error: messageError } = await db
    .from("messages")
    .insert({
      conversation_id: conversationId,
      external_message_id: message.id,
      direction: "inbound",
      message_type: message.type ?? "unknown",
      content,
      status: "received",
      raw_payload: JSON.parse(JSON.stringify(rawPayload)),
    })
    .select("id")
    .single();

  const isDuplicate = messageError?.code === "23505";

  if (messageError && !isDuplicate) {
    throw messageError;
  }

  let messageId: string;

  if (isDuplicate) {
    const { data: existing, error } = await db
      .from("messages")
      .select("id")
      .eq("external_message_id", message.id)
      .single();

    if (error) throw error;

    messageId = existing.id;
  } else {
    if (!inserted) {
      throw new Error("Failed to insert message");
    }

    messageId = inserted.id;

    const { error } = await db
      .from("conversations")
      .update({
        last_message_at: new Date().toISOString(),
      })
      .eq("id", conversationId);

    if (error) throw error;
  }

  const { error: eventError } = await db
    .from("webhook_events")
    .insert({
      event_id: `message:${message.id}`,
      event_type: "whatsapp_message",
      processing_status: "processed",
      processed_at: new Date().toISOString(),
    });

  if (eventError && eventError.code !== "23505") {
    throw eventError;
  }

  return {
    status: isDuplicate ? "duplicate" : "saved",
    messageId,
    content,
    userId,
    conversationId,
  };
}

async function loadIntentHistory(
  db: SupabaseClient,
  conversationId: string,
  excludedMessageIds: string[]
): Promise<IntentHistoryMessage[]> {
  const since = new Date(Date.now() - 15 * 60 * 1000).toISOString();

  const { data, error } = await db
    .from("messages")
    .select("direction, content")
    .eq("conversation_id", conversationId)
    .not("id", "in", `(${excludedMessageIds.join(",")})`)
    .in("direction", ["inbound", "outbound"])
    .in("message_type", ["text", "audio"])
    .not("content", "is", null)
    .gte("created_at", since)
    .order("created_at", { ascending: false })
    .order("id", { ascending: false })
    .limit(20);

  if (error) {
    throw new Error(`Could not load conversation history: ${error.message}`);
  }

  const history: IntentHistoryMessage[] = [];

  for (const row of (data ?? []).reverse()) {
    if (typeof row.content !== "string" || !row.content.trim() ||
        (row.direction === "inbound" && row.content === "[audio]")) {
      continue;
    }

    if (row.direction === "inbound" || row.direction === "outbound") {
      history.push({
        direction: row.direction,
        content: row.content.trim(),
      });
    }
  }

  return history;
}

async function saveIntentClassification(
  db: SupabaseClient,
  messageId: string,
  content: string,
  conversationId: string,
  excludedMessageIds: string[] = [messageId]
): Promise<IntentResult> {
  const { data: existing, error: lookupError } = await db
    .from("message_intents")
    .select("intent, confidence, response, entities, requires_confirmation")
    .eq("message_id", messageId)
    .maybeSingle();

  if (lookupError) throw lookupError;

  if (existing) {
    return {
      intent: existing.intent,
      confidence: Number(existing.confidence),
      response: existing.response ?? "",
      entities: existing.entities ?? {
        description: null,
        date: null,
        time: null,
        reminder_reference: null,
      },
      requires_confirmation: Boolean(existing.requires_confirmation),
    } as IntentResult;
  }

  const secrets = await getSecrets();
  const history = await loadIntentHistory(
    db,
    conversationId,
    excludedMessageIds
  );

  const result = await classifyIntent(
    content,
    secrets.OPENAI_API_KEY,
    history
  );

  // A partir daqui, mantenha o insert e o restante da função atual.

  const { error: insertError } = await db
    .from("message_intents")
    .insert({
      message_id: messageId,
      intent: result.intent,
      confidence: result.confidence,
      response: result.response,
      entities: result.entities ?? {},
      requires_confirmation: result.requires_confirmation,
      model: "gpt-4o-mini",
    });

  if (insertError) {
    if (insertError.code !== "23505") {
    console.error("Could not save message intent", {
      messageId,
      intent: result.intent,
      code: insertError.code,
      message: insertError.message,
    });

  throw new Error(`Could not save message intent (${insertError.code})`);
}

    // Outra execução pode ter persistido a classificação simultaneamente.
    const { data: concurrent, error: concurrentError } = await db
      .from("message_intents")
      .select(
        "intent, confidence, response, entities, requires_confirmation"
      )
      .eq("message_id", messageId)
      .single();

    if (concurrentError) throw concurrentError;

    return {
      intent: concurrent.intent,
      confidence: Number(concurrent.confidence),
      response: concurrent.response ?? "",
      entities: concurrent.entities ?? {
        description: null,
        date: null,
        time: null,
      },
      requires_confirmation: Boolean(
        concurrent.requires_confirmation
      ),
    } as IntentResult;
  }

  return result;
}

async function saveStatusEvent(
  db: SupabaseClient,
  status: WhatsAppStatus
): Promise<void> {
  const eventId = `status:${status.id}:${status.status}:${status.timestamp ?? ""}`;

  const { error } = await db.from("webhook_events").insert({
    event_id: eventId,
    event_type: `whatsapp_status_${status.status}`,
    processing_status: "processed",
    processed_at: new Date().toISOString(),
  });

  if (error && error.code !== "23505") throw error;
}

async function processWebhookPayload(
  payload: WhatsAppWebhookPayload
): Promise<void> {
  const db = await getSupabase();

  for (const entry of payload.entry ?? []) {
    for (const change of entry.changes ?? []) {
      const value = change.value;
      if (!value) continue;

      for (const message of value.messages ?? []) {
        const contact = value.contacts?.find(
          (item) => item.wa_id === message.from
        );

        const savedMessage = await saveInboundMessage(
          db,
          message,
          contact?.profile?.name,
          payload
        );

        const isText = message.type === "text" && Boolean(message.text?.body?.trim());
        const isAudio = message.type === "audio" && Boolean(message.audio?.id);
        if (!isText && !isAudio) continue;

        const phoneNumberId = value.metadata?.phone_number_id;
        if (!phoneNumberId) {
          throw new Error("WhatsApp phone_number_id missing from webhook metadata");
        }

        await enqueueInboundTurn(db, {
          conversationId: savedMessage.conversationId,
          messageId: savedMessage.messageId,
          recipient: message.from,
          phoneNumberId,
        });
      }

      for (const status of value.statuses ?? []) {
        await saveStatusEvent(db, status);
      }
    }
  }
}

async function handlePost(
  event: APIGatewayProxyEventV2
): Promise<APIGatewayProxyResultV2> {
  const secrets = await getSecrets();
  const rawBody = getRawBody(event);

  const signature =
    event.headers["x-hub-signature-256"] ??
    event.headers["X-Hub-Signature-256"];

  if (!isValidMetaSignature(rawBody, signature, secrets.WHATSAPP_APP_SECRET)) {
    return response(401, JSON.stringify({ error: "Invalid signature" }));
  }

  let payload: WhatsAppWebhookPayload;

  try {
    payload = JSON.parse(rawBody.toString("utf8")) as WhatsAppWebhookPayload;
  } catch {
    return response(400, JSON.stringify({ error: "Invalid JSON payload" }));
  }

  try {
    await processWebhookPayload(payload);

    return response(200, JSON.stringify({ success: true }));
  } catch (error) {
    console.error("Webhook processing failed:", error);

    return response(500, JSON.stringify({ error: "Processing failed" }));
  }
}

export const handler = async (
  event: APIGatewayProxyEventV2 | SQSEvent
): Promise<APIGatewayProxyResultV2 | void> => {
  if ("Records" in event) {
    const db = await getSupabase();
    const secrets = await getSecrets();

    await processInboundTurnEvents(db, event, async (turn) => {
      const sourceMessageId = turn.messages[0]?.id;
      if (!sourceMessageId) return;

      const messageIds = turn.messages.map(({ id }) => id);
      const { data: rows, error: lookupError } = await db
        .from("messages")
        .select("id, message_type, external_message_id, raw_payload")
        .eq("conversation_id", turn.conversationId)
        .in("id", messageIds);

      if (lookupError || rows?.length !== messageIds.length) {
        throw new Error("Could not load messages for inbound turn");
      }

      const metadata = new Map(rows.map((row) => [row.id, row] as const));
      const parts: string[] = [];

      for (const item of turn.messages) {
        const row = metadata.get(item.id);
        if (!row) throw new Error("Missing inbound turn message");

        if (row.message_type !== "audio") {
          parts.push(item.content.trim());
          continue;
        }

        let transcript: string;
        try {
          const payload = row.raw_payload as WhatsAppWebhookPayload | null;
          const audioMessage = (payload?.entry ?? [])
            .flatMap((entry) => entry.changes ?? [])
            .flatMap((change) => change.value?.messages ?? [])
            .find((message) => message.id === row.external_message_id);

          const mediaId = audioMessage?.audio?.id;
          if (!mediaId) throw new Error("Missing WhatsApp audio media ID");

          transcript = await transcribeWhatsAppAudio({
            mediaId,
            phoneNumberId: turn.phoneNumberId,
            whatsappAccessToken: secrets.WHATSAPP_ACCESS_TOKEN,
            openaiApiKey: secrets.OPENAI_API_KEY,
          });
        } catch (error) {
          console.warn("WhatsApp audio transcription failed", {
            messageId: item.id,
            reason: error instanceof Error ? error.message : "Unknown error",
          });
          await sendWhatsAppText({
            accessToken: secrets.WHATSAPP_ACCESS_TOKEN,
            phoneNumberId: turn.phoneNumberId,
            recipient: turn.recipient,
            message: "Não consegui transcrever um dos áudios. Pode reenviar o pedido completo?",
          });
          return;
        }

        const { error: transcriptError } = await db
          .from("messages")
          .update({ content: transcript })
          .eq("id", item.id);

        if (transcriptError) throw transcriptError;
        parts.push(transcript);
      }

      const contentForIntent = parts.filter(Boolean).join("\n");
      if (!contentForIntent) return;

      const { data: conversation, error } = await db
        .from("conversations")
        .select("user_id")
        .eq("id", turn.conversationId)
        .single();

      if (error || !conversation?.user_id) {
        throw new Error("Could not load inbound turn conversation");
      }

      const command = contentForIntent.trim();
      const connectCalendar = /^conectar google agenda[.!]?$/i.test(command);
      const testCalendar = /^criar evento teste google agenda[.!]?$/i.test(command);
      if (connectCalendar || testCalendar) {
        const message = connectCalendar
          ? await getGoogleCalendarConnectReply(db, secrets, conversation.user_id)
          : await getGoogleCalendarTestReply(db, secrets, conversation.user_id, sourceMessageId);
        await sendWhatsAppText({
          accessToken: secrets.WHATSAPP_ACCESS_TOKEN,
          phoneNumberId: turn.phoneNumberId,
          recipient: turn.recipient,
          message,
        });
        return;
      }

      const intentResult = await saveIntentClassification(
        db,
        sourceMessageId,
        contentForIntent,
        turn.conversationId,
        messageIds
      );

      const result = await routeInboundAction({
        db,
        intentResult,
        calendarSecrets: secrets,
        userId: conversation.user_id,
        conversationId: turn.conversationId,
        sourceMessageId,
        recipient: turn.recipient,
        phoneNumberId: turn.phoneNumberId,
        accessToken: secrets.WHATSAPP_ACCESS_TOKEN,
      });

      console.log("Inbound turn processed", {
        sourceMessageId,
        messageCount: turn.messages.length,
        intent: result.intent,
        actionStatus: result.actionStatus,
      });
    });

    return;
  }
  try {
    const method = event.requestContext.http.method;
    const path = event.rawPath;

    if (path === googleCalendarCallbackPath && method === "GET") {
      return await completeGoogleCalendarAuthorization(await getSupabase(), await getSecrets(), {
        state: getQueryParameter(event, "state"),
        code: getQueryParameter(event, "code"),
        error: getQueryParameter(event, "error"),
      });
    }

    if (path !== "/webhook/whatsapp") {
      return response(404, JSON.stringify({ error: "Not found" }));
    }

    if (method === "GET") {
      return await verifyMetaWebhook(event);
    }

    if (method === "POST") {
      return await handlePost(event);
    }

    return response(405, JSON.stringify({ error: "Method not allowed" }));
  } catch (error) {
    console.error("Webhook handler error:", error);
    return response(500, JSON.stringify({ error: "Internal server error" }));
  }
};
