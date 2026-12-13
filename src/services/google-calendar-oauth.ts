import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";
import type { APIGatewayProxyResultV2 } from "aws-lambda";
import type { SupabaseClient } from "@supabase/supabase-js";

const table = "google_calendar_connections";
const scope = "https://www.googleapis.com/auth/calendar.events.owned";
export const googleCalendarCallbackPath = "/oauth/google/calendar/callback";

export interface GoogleCalendarSecrets {
  GOOGLE_CALENDAR_CLIENT_ID?: string;
  GOOGLE_CALENDAR_CLIENT_SECRET?: string;
  GOOGLE_CALENDAR_REDIRECT_URI?: string;
  GOOGLE_CALENDAR_TOKEN_KEY?: string;
}

function config(secrets: GoogleCalendarSecrets) {
  const clientId = secrets.GOOGLE_CALENDAR_CLIENT_ID;
  const clientSecret = secrets.GOOGLE_CALENDAR_CLIENT_SECRET;
  const redirectUri = secrets.GOOGLE_CALENDAR_REDIRECT_URI;
  const keyHex = secrets.GOOGLE_CALENDAR_TOKEN_KEY ?? "";

  if (!clientId || !clientSecret || !redirectUri || !/^[0-9a-f]{64}$/i.test(keyHex)) {
    return null;
  }

  const callback = new URL(redirectUri);
  if (callback.protocol !== "https:" || callback.search || callback.hash ||
      callback.username || callback.password ||
      !callback.pathname.endsWith(googleCalendarCallbackPath)) {
    return null;
  }

  return { clientId, clientSecret, redirectUri, key: Buffer.from(keyHex, "hex") };
}

function stateHash(state: string): string {
  return createHash("sha256").update(state).digest("hex");
}

export async function getGoogleCalendarConnectReply(
  db: SupabaseClient,
  secrets: GoogleCalendarSecrets,
  userId: string
): Promise<string> {
  const options = config(secrets);
  if (!options) return "A conexão com o Google Agenda ainda não está disponível.";

  const state = randomBytes(32).toString("base64url");
  const verifier = randomBytes(32).toString("base64url");
  const { error } = await db.from(table).upsert({
    user_id: userId,
    state_hash: stateHash(state),
    code_verifier: verifier,
    expires_at: new Date(Date.now() + 10 * 60_000).toISOString(),
  }, { onConflict: "user_id", defaultToNull: false });

  if (error) throw new Error("Could not save Google Calendar authorization request");

  const url = new URL("https://accounts.google.com/o/oauth2/v2/auth");
  url.search = new URLSearchParams({
    client_id: options.clientId,
    redirect_uri: options.redirectUri,
    response_type: "code",
    scope,
    access_type: "offline",
    prompt: "consent select_account",
    state,
    code_challenge: createHash("sha256").update(verifier).digest("base64url"),
    code_challenge_method: "S256",
  }).toString();

  return `Abra este link pessoal em até 10 minutos para conectar seu Google Agenda.\n${url}`;
}

function reply(statusCode: number, body: string): APIGatewayProxyResultV2 {
  return {
    statusCode,
    headers: {
      "content-type": "text/plain; charset=utf-8",
      "cache-control": "no-store",
      "referrer-policy": "no-referrer",
    },
    body,
  };
}

function encryptToken(token: string, key: Buffer, userId: string): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  cipher.setAAD(Buffer.from(userId, "utf8"));
  const ciphertext = Buffer.concat([cipher.update(token, "utf8"), cipher.final()]);
  return ["v1", iv, cipher.getAuthTag(), ciphertext]
    .map(part => typeof part === "string" ? part : part.toString("base64url"))
    .join(".");
}

export async function completeGoogleCalendarAuthorization(
  db: SupabaseClient,
  secrets: GoogleCalendarSecrets,
  query: { state?: string; code?: string; error?: string }
): Promise<APIGatewayProxyResultV2> {
  const options = config(secrets);
  if (!options) return reply(503, "A conexão com o Google Agenda ainda não está disponível.");
  if (!query.state || !/^[A-Za-z0-9_-]{43}$/.test(query.state)) {
    return reply(400, "Link inválido. Peça um novo link no WhatsApp.");
  }

  const hash = stateHash(query.state);
  const now = new Date().toISOString();
  const { data: pending, error: lookupError } = await db.from(table)
    .select("user_id,code_verifier").eq("state_hash", hash).gt("expires_at", now).maybeSingle();
  if (lookupError) throw new Error("Could not read Google Calendar authorization request");
  if (!pending?.code_verifier) {
    return reply(400, "Link expirado ou já usado. Peça um novo link no WhatsApp.");
  }

  const { data: claimed, error: claimError } = await db.from(table)
    .update({ code_verifier: null })
    .eq("state_hash", hash).eq("code_verifier", pending.code_verifier)
    .gt("expires_at", new Date().toISOString()).select("user_id").maybeSingle();
  if (claimError) throw new Error("Could not consume Google Calendar authorization request");
  if (!claimed) return reply(400, "Link expirado ou já usado. Peça um novo link no WhatsApp.");

  if (query.error || !query.code) {
    return reply(400, "Autorização não concluída. Para tentar novamente, peça um novo link no WhatsApp.");
  }

  try {
    const response = await fetch("https://oauth2.googleapis.com/token", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        code: query.code,
        client_id: options.clientId,
        client_secret: options.clientSecret,
        redirect_uri: options.redirectUri,
        code_verifier: pending.code_verifier,
      }),
      signal: AbortSignal.timeout(8000),
    });
    if (!response.ok) return reply(502, "O Google não concluiu a conexão. Peça um novo link no WhatsApp.");

    const token = await response.json() as { refresh_token?: string; scope?: string };
    if (typeof token.refresh_token !== "string" || !token.refresh_token ||
        !token.scope?.split(/\s+/).includes(scope)) {
      return reply(400, "O Google não concedeu o acesso necessário. Peça um novo link e autorize o acesso à agenda.");
    }

    const { data: saved, error } = await db.from(table).update({
      encrypted_refresh_token: encryptToken(token.refresh_token, options.key, claimed.user_id),
      connected_at: new Date().toISOString(),
      state_hash: null,
      expires_at: null,
    }).eq("user_id", claimed.user_id).eq("state_hash", hash).select("user_id").maybeSingle();

    if (error) throw new Error("Could not save Google Calendar connection");
    if (!saved) return reply(409, "Use o link mais recente enviado pelo WhatsApp.");
    return reply(200, "Google Agenda conectado ao OrganizaApp. Você pode voltar ao WhatsApp.");
  } catch {
    console.error("Google Calendar authorization could not be completed");
    return reply(502, "Não foi possível concluir a conexão. Peça um novo link no WhatsApp.");
  }
}

interface CalendarEventInput {
  title: string;
  startAt: string;
  endAt: string;
  reminderMinutesBefore?: number;
}

type CalendarEventResult =
  | { ok: true; htmlLink?: string }
  | { ok: false; reply: string };

export async function createGoogleCalendarEvent(
  db: SupabaseClient,
  secrets: GoogleCalendarSecrets,
  userId: string,
  sourceMessageId: string,
  input: CalendarEventInput,
  purpose: "event" | "test" = "event"
): Promise<CalendarEventResult> {
  const failure = (reply: string): CalendarEventResult => ({ ok: false, reply });
  const reconnect = "Envie conectar google agenda para autorizar a conexão e repita o pedido.";
  try {
    const options = config(secrets);
    if (!options) return failure("A conexão com o Google Agenda ainda não está disponível.");

    const { data, error } = await db.from(table)
      .select("encrypted_refresh_token,connected_at")
      .eq("user_id", userId).maybeSingle();
    if (error) throw new Error("connection_read");
    if (!data?.connected_at || !data.encrypted_refresh_token) return failure(reconnect);

    const [version, iv, tag, ciphertext] = data.encrypted_refresh_token.split(".");
    if (version !== "v1" || !iv || !tag || !ciphertext) throw new Error("token_format");
    const decipher = createDecipheriv("aes-256-gcm", options.key, Buffer.from(iv, "base64url"));
    decipher.setAAD(Buffer.from(userId, "utf8"));
    decipher.setAuthTag(Buffer.from(tag, "base64url"));
    const refreshToken = Buffer.concat([
      decipher.update(Buffer.from(ciphertext, "base64url")),
      decipher.final(),
    ]).toString("utf8");

    const renewal = await fetch("https://oauth2.googleapis.com/token", {
      method: "POST",
      body: new URLSearchParams({
        grant_type: "refresh_token",
        refresh_token: refreshToken,
        client_id: options.clientId,
        client_secret: options.clientSecret,
      }),
      signal: AbortSignal.timeout(5000),
    });
    const token = await renewal.json() as { access_token?: string; error?: string };
    if (renewal.status === 400 && token.error === "invalid_grant") return failure(reconnect);
    if (!renewal.ok || typeof token.access_token !== "string" || !token.access_token) {
      console.warn("Google Calendar token refresh failed", { status: renewal.status });
      return failure("Não consegui renovar o acesso ao Google Agenda. Tente novamente em alguns instantes.");
    }

    const endpoint = "https://www.googleapis.com/calendar/v3/calendars/primary/events";
    const id = createHash("sha256")
      .update(`organiza-${purpose}:${userId}:${sourceMessageId}`)
      .digest("hex");
    const auth = { authorization: `Bearer ${token.access_token}` };
    let event = await fetch(endpoint, {
      method: "POST",
      headers: { ...auth, "content-type": "application/json" },
      body: JSON.stringify({
        id,
        summary: input.title,
        start: { dateTime: input.startAt },
        end: { dateTime: input.endAt },
        reminders: {
          useDefault: false,
          ...(input.reminderMinutesBefore == null ? {} : {
            overrides: [{ method: "popup", minutes: input.reminderMinutesBefore }],
          }),
        },
      }),
      signal: AbortSignal.timeout(5000),
    });

    if (event.status === 409) {
      event = await fetch(`${endpoint}/${id}`, { headers: auth, signal: AbortSignal.timeout(5000) });
    }

    if (!event.ok) {
      console.warn("Google Calendar event request failed", { status: event.status });
      return failure(`O Google Agenda não confirmou o evento (HTTP ${event.status}).`);
    }

    const saved = await event.json() as {
      id?: string;
      status?: string;
      htmlLink?: string;
      summary?: string;
      start?: { dateTime?: string };
      end?: { dateTime?: string };
    };
    if (saved.id !== id || saved.status === "cancelled") {
      return failure("O Google Agenda não confirmou o evento. Confira sua agenda antes de repetir o pedido.");
    }

    if (purpose === "event" && (
      saved.summary !== input.title ||
      Date.parse(saved.start?.dateTime ?? "") !== Date.parse(input.startAt) ||
      Date.parse(saved.end?.dateTime ?? "") !== Date.parse(input.endAt)
    )) {
      return failure("Já existe um evento vinculado a esta mensagem com dados diferentes. Confira sua agenda.");
    }

    return { ok: true, htmlLink: saved.htmlLink };
  } catch {
    console.warn("Google Calendar event could not be confirmed");
    return failure("Não consegui confirmar o evento. Confira sua agenda antes de repetir o pedido.");
  }
}

export async function getGoogleCalendarTestReply(
  db: SupabaseClient,
  secrets: GoogleCalendarSecrets,
  userId: string,
  sourceMessageId: string
): Promise<string> {
  const start = Date.now() + 60 * 60_000;
  const result = await createGoogleCalendarEvent(db, secrets, userId, sourceMessageId, {
    title: "[Teste] OrganizaApp",
    startAt: new Date(start).toISOString(),
    endAt: new Date(start + 15 * 60_000).toISOString(),
  }, "test");
  if (!result.ok) return result.reply;

  const message = "Evento [Teste] OrganizaApp confirmado na sua agenda principal.";
  return result.htmlLink ? `${message}\n${result.htmlLink}` : message;
}
