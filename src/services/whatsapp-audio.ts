interface TranscribeWhatsAppAudioInput {
  mediaId: string;
  phoneNumberId: string;
  whatsappAccessToken: string;
  openaiApiKey: string;
}

const MAX_AUDIO_BYTES = 8 * 1024 * 1024;

export async function transcribeWhatsAppAudio(
  input: TranscribeWhatsAppAudioInput
): Promise<string> {
  if (!/^\d+$/.test(input.mediaId)) {
    throw new Error("Invalid WhatsApp audio media ID");
  }

  const graphUrl = new URL(
    `https://graph.facebook.com/v25.0/${input.mediaId}`
  );
  graphUrl.searchParams.set("phone_number_id", input.phoneNumberId);

  const metaHeaders = {
    Authorization: `Bearer ${input.whatsappAccessToken}`,
  };

  const metadataResponse = await fetch(graphUrl, {
    headers: metaHeaders,
    signal: AbortSignal.timeout(5_000),
  });

  if (!metadataResponse.ok) {
    throw new Error(`WhatsApp media lookup failed (${metadataResponse.status})`);
  }

  const metadata = (await metadataResponse.json()) as {
    url?: string;
    mime_type?: string;
    file_size?: number;
  };

  const mimeType = metadata.mime_type?.split(";")[0]?.trim().toLowerCase();
  if (!metadata.url || mimeType !== "audio/ogg") {
    throw new Error("Unsupported WhatsApp audio format");
  }

  const fileSize = Number(metadata.file_size);
  if (!Number.isSafeInteger(fileSize) || fileSize < 1 || fileSize > MAX_AUDIO_BYTES) {
    throw new Error("Invalid or unsupported WhatsApp audio size");
  }

  const mediaUrl = new URL(metadata.url);
  if (
    mediaUrl.protocol !== "https:" ||
    mediaUrl.hostname !== "lookaside.fbsbx.com" ||
    mediaUrl.username ||
    mediaUrl.password ||
    mediaUrl.port
  ) {
    throw new Error("Unexpected WhatsApp media URL");
  }

  const audioResponse = await fetch(mediaUrl, {
    headers: metaHeaders,
    redirect: "error",
    signal: AbortSignal.timeout(8_000),
  });

  if (!audioResponse.ok) {
    throw new Error(`WhatsApp audio download failed (${audioResponse.status})`);
  }

  const bytes = await audioResponse.arrayBuffer();
  if (bytes.byteLength === 0 || bytes.byteLength > MAX_AUDIO_BYTES) {
    throw new Error("Invalid WhatsApp audio size");
  }

  const form = new FormData();
  form.append("file", new Blob([bytes], { type: "audio/ogg" }), "voice.ogg");
  form.append("model", "gpt-transcribe");
  form.append("language", "pt");

  const response = await fetch("https://api.openai.com/v1/audio/transcriptions", {
    method: "POST",
    headers: { Authorization: `Bearer ${input.openaiApiKey}` },
    body: form,
    signal: AbortSignal.timeout(15_000),
  });

  if (!response.ok) {
    throw new Error(`Audio transcription failed (${response.status})`);
  }

  const result = (await response.json()) as { text?: string };
  const transcript = result.text?.trim();

  if (!transcript) {
    throw new Error("Empty audio transcription");
  }

  return transcript;
}