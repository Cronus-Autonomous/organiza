
const GRAPH_API_VERSION = "v25.0";
const GRAPH_API_BASE_URL = "https://graph.facebook.com";

export interface WhatsAppSenderInput {
  accessToken: string;
  phoneNumberId: string;
  recipient: string;
  message: string;
}

export interface WhatsAppSenderResult {
  success: true;
  messageId: string;
  recipient: string;
}

interface MetaSendResponse {
  messaging_product: string;
  contacts?: Array<{
    input: string;
    wa_id: string;
  }>;
  messages?: Array<{
    id: string;
    message_status?: string;
  }>;
}

interface MetaErrorResponse {
  error?: {
    message?: string;
    type?: string;
    code?: number;
    error_subcode?: number;
    fbtrace_id?: string;
  };
}

export class WhatsAppSenderError extends Error {
  public readonly httpStatus?: number;
  public readonly errorCode?: number;
  public readonly errorSubcode?: number;
  public readonly errorType?: string;
  public readonly fbtraceId?: string;

  constructor(
    message: string,
    details: {
      httpStatus?: number;
      errorCode?: number;
      errorSubcode?: number;
      errorType?: string;
      fbtraceId?: string;
    } = {}
  ) {
    super(message);
    this.name = "WhatsAppSenderError";

    this.httpStatus = details.httpStatus;
    this.errorCode = details.errorCode;
    this.errorSubcode = details.errorSubcode;
    this.errorType = details.errorType;
    this.fbtraceId = details.fbtraceId;
  }
}

function validateInput(input: WhatsAppSenderInput): void {
  if (!input.accessToken?.trim()) {
    throw new Error("Missing WhatsApp access token");
  }

  if (!input.phoneNumberId?.trim()) {
    throw new Error("Missing WhatsApp phone number ID");
  }

  if (!/^\d+$/.test(input.phoneNumberId)) {
    throw new Error("Invalid WhatsApp phone number ID");
  }

  if (!input.recipient?.trim()) {
    throw new Error("Missing WhatsApp recipient");
  }

  if (!/^\d+$/.test(input.recipient)) {
    throw new Error(
      "Invalid WhatsApp recipient: expected digits with country code"
    );
  }

  if (!input.message?.trim()) {
    throw new Error("WhatsApp message cannot be empty");
  }

  if (input.message.length > 4096) {
    throw new Error("WhatsApp text message exceeds 4096 characters");
  }
}


/**
 * Converte o identificador WhatsApp brasileiro (wa_id)
 * para o formato de telefone completo utilizado no envio.
 *
 * Exemplo:
 * 554396084644 -> 5543996084644
 *
 * Outros países e números já completos permanecem inalterados.
 */
function normalizeOutboundRecipient(recipient: string): string {
  const digits = recipient.replace(/\D/g, "");

  // Brasil: 55 + DDD (2 dígitos) + celular (8 dígitos)
  // Acrescenta o nono dígito após o DDD.
  if (/^55\d{2}\d{8}$/.test(digits)) {
    return digits.replace(/^(55\d{2})(\d{8})$/, "$19$2");
  }

  return digits;
}


/**
 * Envia uma mensagem de texto pela WhatsApp Cloud API.
 *
 * Não persiste a mensagem no Supabase.
 * Não realiza retry automático.
 */
export async function sendWhatsAppText(
  input: WhatsAppSenderInput
): Promise<WhatsAppSenderResult> {
  validateInput(input);

  const endpoint =
    `${GRAPH_API_BASE_URL}/${GRAPH_API_VERSION}/` +
    `${input.phoneNumberId}/messages`;

  let response: Response;

  try {
    response = await fetch(endpoint, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${input.accessToken}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        messaging_product: "whatsapp",
        recipient_type: "individual",
        to: normalizeOutboundRecipient(input.recipient), 
        type: "text",
        text: {
          preview_url: false,
          body: input.message.trim(),
        },
      }),
      signal: AbortSignal.timeout(15000),
    });
  } catch (error) {
    if (error instanceof Error && error.name === "TimeoutError") {
      throw new WhatsAppSenderError(
        "WhatsApp API request timed out"
      );
    }

    throw new WhatsAppSenderError(
      "Failed to connect to WhatsApp API"
    );
  }

  let responseBody: MetaSendResponse | MetaErrorResponse;

  try {
    responseBody = await response.json() as
      | MetaSendResponse
      | MetaErrorResponse;
  } catch {
    throw new WhatsAppSenderError(
      "WhatsApp API returned an invalid response",
      { httpStatus: response.status }
    );
  }

  if (!response.ok) {
    const metaError = (responseBody as MetaErrorResponse).error;

    throw new WhatsAppSenderError(
      metaError?.message ?? "WhatsApp API rejected the message",
      {
        httpStatus: response.status,
        errorCode: metaError?.code,
        errorSubcode: metaError?.error_subcode,
        errorType: metaError?.type,
        fbtraceId: metaError?.fbtrace_id,
      }
    );
  }

  const successBody = responseBody as MetaSendResponse;
  const messageId = successBody.messages?.[0]?.id;

  if (!messageId) {
    throw new WhatsAppSenderError(
      "WhatsApp API response did not contain a message ID",
      { httpStatus: response.status }
    );
  }

  return {
    success: true,
    messageId,
    recipient: input.recipient,
  };
}
