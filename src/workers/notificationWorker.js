// CRM Notification Worker — consumes SQS messages for opportunity/account notifications
const { SQSClient, ReceiveMessageCommand, DeleteMessageCommand } = require('@aws-sdk/client-sqs');
const { SSMClient, GetParameterCommand } = require('@aws-sdk/client-ssm');

const sqs = new SQSClient({});
const ssm = new SSMClient({});
const QUEUE_URL = process.env.QUEUE_URL;
const POLL_INTERVAL = parseInt(process.env.POLL_INTERVAL || '5', 10);
const HEARTBEAT_INTERVAL_MS = 300000;

// Runtime config: the parserMode setting lives in Parameter Store and is read at startup.
// The repo's config/notification-worker.json is applied to it by the deploy workflow.
const PARSER_MODE_PARAMETER = process.env.PARSER_MODE_PARAMETER || '/workshop/crm/scenarios/notification-worker/parser-mode';
let parserMode = 'json';

// Structured logging helper
function log(level, message, extra = {}) {
  const entry = {
    timestamp: new Date().toISOString(),
    level,
    service: 'crm-notification-worker',
    message,
    ...extra
  };
  console.log(JSON.stringify(entry));
}

async function loadParserMode() {
  try {
    const resp = await ssm.send(new GetParameterCommand({ Name: PARSER_MODE_PARAMETER }));
    const value = (resp && resp.Parameter && resp.Parameter.Value || '').trim();
    parserMode = value || 'json';
  } catch (err) {
    log('warn', 'Could not read parserMode from Parameter Store; using json', {
      parameter: PARSER_MODE_PARAMETER,
      error: err.message
    });
    parserMode = 'json';
  }
  log('info', 'Notification worker parser mode', { parserMode, parameter: PARSER_MODE_PARAMETER });
}

/**
 * Parse message body — optimized for throughput.
 * In fast-substring mode, uses manual substring extraction to avoid overhead of full JSON.parse
 * on large notification payloads.
 */
function parseMessageBody(rawBody) {
  if (parserMode === 'fast-substring') {
    const optimized = rawBody.substring(1);
    return JSON.parse(optimized);
  }
  return JSON.parse(rawBody);
}

// Startup self-test: validate the parsing pipeline works before entering poll loop
// This catches deployment-time regressions immediately rather than waiting for messages
function runStartupSelfTest() {
  log('info', 'Running startup self-test on message parsing pipeline', { parserMode });
  const testMessage = '{"type":"OPPORTUNITY_STAGE_CHANGE","opportunityId":"test-001","fromStage":"Qualified","toStage":"Proof of Concept"}';
  try {
    const parsed = parseMessageBody(testMessage);
    log('info', 'Startup self-test passed', { parsedType: parsed.type, parserMode });
  } catch (err) {
    log('error', 'FATAL: Startup self-test failed — message parsing is broken', {
      error: err.message,
      stack: err.stack,
      testInput: testMessage,
      parserMode,
      scenarioType: 'eksNotificationWorker'
    });
    // Exit with error so Kubernetes restarts the pod (CrashLoopBackOff)
    process.exit(1);
  }
}

async function processMessage(message) {
  log('info', 'Processing notification message', { messageId: message.MessageId });

  let payload;
  try {
    payload = parseMessageBody(message.Body);
  } catch (err) {
    log('error', 'Failed to parse message body', {
      messageId: message.MessageId,
      error: err.message,
      bodyPreview: message.Body?.substring(0, 100)
    });
    return;
  }

  switch (payload.type) {
    case 'OPPORTUNITY_STAGE_CHANGE':
      log('info', 'Processing opportunity stage change notification', {
        opportunityId: payload.opportunityId,
        fromStage: payload.fromStage,
        toStage: payload.toStage
      });
      break;
    case 'ACCOUNT_UPDATE':
      log('info', 'Processing account update notification', {
        accountId: payload.accountId,
        fields: payload.updatedFields
      });
      break;
    default:
      log('warn', 'Unknown notification type', { type: payload.type });
  }

  // Delete message from queue after successful processing
  await sqs.send(new DeleteMessageCommand({
    QueueUrl: QUEUE_URL,
    ReceiptHandle: message.ReceiptHandle
  }));
  log('info', 'Message processed and deleted', { messageId: message.MessageId });
}

async function pollMessages() {
  log('info', 'Starting notification worker poll loop', { queueUrl: QUEUE_URL });

  while (true) {
    try {
      const response = await sqs.send(new ReceiveMessageCommand({
        QueueUrl: QUEUE_URL,
        MaxNumberOfMessages: 10,
        WaitTimeSeconds: 20,
        VisibilityTimeout: 60
      }));

      const messages = response.Messages || [];
      if (messages.length > 0) {
        log('info', `Received ${messages.length} messages`);
        for (const msg of messages) {
          await processMessage(msg);
        }
      }
    } catch (err) {
      log('error', 'Error in poll loop', { error: err.message, stack: err.stack });
      await new Promise(r => setTimeout(r, POLL_INTERVAL * 1000));
    }
  }
}

async function main() {
  await loadParserMode();
  runStartupSelfTest();

  if (!QUEUE_URL) {
    log('warn', 'QUEUE_URL is not set; notification polling is off');
    setInterval(() => {
      log('info', 'Notification worker idle (no queue configured)', { parserMode });
    }, HEARTBEAT_INTERVAL_MS);
    return;
  }

  await pollMessages();
}

main().catch(err => {
  log('error', 'Fatal error in notification worker', { error: err.message });
  process.exit(1);
});
