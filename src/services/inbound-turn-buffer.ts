import type { SQSEvent } from "aws-lambda";
import type { SupabaseClient } from "@supabase/supabase-js";
import { SendMessageCommand, SQSClient } from "@aws-sdk/client-sqs";

interface TurnNotice {
  turnId: string;
  version: number;
}

export interface ClaimedInboundTurn {
  status: "claimed";
  conversationId: string;
  recipient: string;
  phoneNumberId: string;
  messages: Array<{ id: string; content: string }>;
}

const sqs = new SQSClient({});

async function sendNotice(notice: TurnNotice): Promise<void> {
  const queueUrl = process.env.INBOUND_TURN_QUEUE_URL;
  if (!queueUrl) throw new Error("Missing INBOUND_TURN_QUEUE_URL");

  await sqs.send(new SendMessageCommand({
    QueueUrl: queueUrl,
    DelaySeconds: 5,
    MessageBody: JSON.stringify(notice),
  }));
}

export async function enqueueInboundTurn(
  db: SupabaseClient,
  input: {
    conversationId: string;
    messageId: string;
    recipient: string;
    phoneNumberId: string;
  }
): Promise<void> {
  const { data, error } = await db.rpc("enqueue_inbound_turn", {
    p_conversation_id: input.conversationId,
    p_message_id: input.messageId,
    p_recipient: input.recipient,
    p_phone_number_id: input.phoneNumberId,
  });
  if (error) throw new Error(`Could not enqueue inbound turn: ${error.message}`);
  if (data) await sendNotice(data as TurnNotice);
}

export async function processInboundTurnEvents(
  db: SupabaseClient,
  event: SQSEvent,
  runTurn: (turn: ClaimedInboundTurn) => Promise<void>
): Promise<void> {
  for (const record of event.Records) {
    const notice = JSON.parse(record.body) as TurnNotice;
    if (
      !notice || !/^[0-9a-f-]{36}$/i.test(notice.turnId) ||
      !Number.isInteger(notice.version) || notice.version < 1
    ) {
      throw new Error("Invalid inbound turn notice");
    }

    const { data, error } = await db.rpc("claim_inbound_turn", {
      p_turn_id: notice.turnId,
      p_version: notice.version,
    });
    if (error) throw new Error(`Could not claim inbound turn: ${error.message}`);

    const claim = data as ClaimedInboundTurn | { status: "skip" | "retry" };
    if (claim.status === "skip") continue;
    if (claim.status === "retry") {
      await sendNotice(notice);
      continue;
    }
    if (claim.status !== "claimed") throw new Error("Invalid inbound turn claim");

    let succeeded = false;
    try {
      await runTurn(claim);
      succeeded = true;
    } finally {
      const { error: finishError } = await db.rpc("finish_inbound_turn", {
        p_turn_id: notice.turnId,
        p_succeeded: succeeded,
      });
      if (finishError) {
        throw new Error(`Could not finish inbound turn: ${finishError.message}`);
      }
    }
  }
}
