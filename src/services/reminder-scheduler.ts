
import {
  SchedulerClient,
  CreateScheduleCommand,
  UpdateScheduleCommand,
  DeleteScheduleCommand,
  ConflictException,
} from "@aws-sdk/client-scheduler";

const scheduler = new SchedulerClient({
  region: process.env.AWS_REGION ?? "us-east-1",
});

interface ReminderScheduleInput {
  reminderId: string;
  remindAt: string;
}

function getScheduleConfig() {
  const groupName = process.env.REMINDER_SCHEDULE_GROUP;
  const targetArn = process.env.REMINDER_DISPATCHER_ARN;
  const roleArn = process.env.SCHEDULER_EXECUTION_ROLE_ARN;

  if (!groupName || !targetArn || !roleArn) {
    throw new Error(
      "Missing Scheduler configuration: REMINDER_SCHEDULE_GROUP, REMINDER_DISPATCHER_ARN or SCHEDULER_EXECUTION_ROLE_ARN"
    );
  }

  return { groupName, targetArn, roleArn };
}

function getScheduleExpression(remindAt: string): string {
  const date = new Date(remindAt);

  if (Number.isNaN(date.getTime())) {
    throw new Error("Invalid reminder schedule date");
  }

  if (date.getTime() <= Date.now()) {
    throw new Error("Reminder schedule must be in the future");
  }

  // EventBridge Scheduler interpreta a expressão at() em UTC.
  return `at(${date.toISOString().replace(/\.\d{3}Z$/, "")})`;
}

function getScheduleName(reminderId: string): string {
  return `reminder-${reminderId}`;
}


export async function createReminderSchedule(
  input: ReminderScheduleInput
): Promise<string> {
  const { groupName, targetArn, roleArn } = getScheduleConfig();
  const scheduleName = getScheduleName(input.reminderId);

  const config = {
    Name: scheduleName,
    GroupName: groupName,
    ScheduleExpression: getScheduleExpression(input.remindAt),
    ScheduleExpressionTimezone: "UTC",
    FlexibleTimeWindow: { Mode: "OFF" as const },
    ActionAfterCompletion: "DELETE" as const,
    Target: {
      Arn: targetArn,
      RoleArn: roleArn,
      Input: JSON.stringify({
        reminderId: input.reminderId,
      }),
      RetryPolicy: {
        MaximumEventAgeInSeconds: 3600,
        MaximumRetryAttempts: 2,
      },
    },
  };

  try {
    await scheduler.send(new CreateScheduleCommand(config));
  } catch (error) {
    if (!(error instanceof ConflictException)) {
      throw error;
    }

    await scheduler.send(new UpdateScheduleCommand(config));
  }

  return scheduleName;
}


export async function updateReminderSchedule(
  input: ReminderScheduleInput
): Promise<void> {
  const { groupName, targetArn, roleArn } = getScheduleConfig();

  await scheduler.send(
    new UpdateScheduleCommand({
      Name: getScheduleName(input.reminderId),
      GroupName: groupName,
      ScheduleExpression: getScheduleExpression(input.remindAt),
      ScheduleExpressionTimezone: "UTC",
      FlexibleTimeWindow: { Mode: "OFF" },
      ActionAfterCompletion: "DELETE",
      Target: {
        Arn: targetArn,
        RoleArn: roleArn,
        Input: JSON.stringify({
          reminderId: input.reminderId,
        }),
        RetryPolicy: {
          MaximumEventAgeInSeconds: 3600,
          MaximumRetryAttempts: 2,
        },
      },
    })
  );
}

export async function deleteReminderSchedule(
  reminderId: string
): Promise<void> {
  const { groupName } = getScheduleConfig();

  await scheduler.send(
    new DeleteScheduleCommand({
      Name: getScheduleName(reminderId),
      GroupName: groupName,
    })
  );
}
