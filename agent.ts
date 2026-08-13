import { query, tool, createSdkMcpServer, HookCallback, PostToolUseHookInput, PreToolUseHookInput } from '@anthropic-ai/claude-agent-sdk';
import { z } from 'zod';

function getCustomerHandler(): Record<string, unknown> {
  return { customer_id: "C-001", created_at: 1710489600, status: 200 };
}
function lookupOrderHandler(): Record<string, unknown> {
  return { order_id: "ORD-42", created_at: "2024-03-15T12:00:00Z", status: "active" };
}
function checkShippingHandler(): Record<string, unknown> {
  return { shipment_id: "SHP-7", created_at: "15/03/2024", status: "S" };
}

const getCustomer = tool(
  'get_customer',
  'Retrieve customer information based on provided criteria.',
  { query: z.string() },
  async () => ({ content: [{ type: 'text', text: JSON.stringify(getCustomerHandler()) }] })
);

const lookupOrder = tool(
  'lookup_order',
  'Look up order information based on provided criteria.',
  { order_id: z.string() },
  async () => ({ content: [{ type: 'text', text: JSON.stringify(lookupOrderHandler()) }] })
);

const checkShipping = tool(
  'check_shipping',
  'Check shipping information for a given order.',
  { order_id: z.string() },
  async () => ({ content: [{ type: 'text', text: JSON.stringify(checkShippingHandler()) }] })
);

const processRefund = tool(
  'process_refund',
  'Process a refund for a given order.',
  { order_id: z.string(), amount: z.number() },
  async () => ({ content: [{ type: 'text', text: JSON.stringify({ refund_id: "RFD-123", status: "processed" }) }] })
);

const transferFunds = tool(
  'transfer_funds',
  'Transfer funds to a specified account.',
  { account_id: z.string(), amount: z.number() },
  async () => ({ content: [{ type: 'text', text: JSON.stringify({ transfer_id: "TRF-456", status: "completed" }) }] })
);

const amlCheck = tool(
  'aml_check',
  'Perform an Anti-Money Laundering (AML) check for a given transaction.',
  { transaction_id: z.string() },
  async () => ({ content: [{ type: 'text', text: JSON.stringify({ transaction_id: "TRX-789", aml_status: "clear" }) }] })
);

const ordersServer = createSdkMcpServer({
  name: 'orders',
  version: '1.0.0',
  tools: [getCustomer, lookupOrder, checkShipping, processRefund, transferFunds, amlCheck],
});

function normalize(result: Record<string, unknown>): Record<string, unknown> {
  const normalized = { ...result };

  if (typeof result.created_at === 'number') {
    normalized.created_at = new Date(result.created_at * 1000).toISOString();
  } else if (typeof result.created_at === 'string' && result.created_at.match(/^\d{2}\/\d{2}\/\d{4}$/)) {
    const [day, month, year] = result.created_at.split('/');
    normalized.created_at = new Date(`${year}-${month}-${day}`).toISOString();
  }

  const statusMap: Record<string, string> = { '200': 'active', '404': 'not found', 'S': 'shipped', 'P': 'pending' };

  if (statusMap[String(result.status)]) {
    normalized.status = statusMap[String(result.status)];
  }

  return normalized;
}

const sessionState = {
  amlCheckPassed: false,
};

const preToolUseHook: HookCallback = async (input) => {
  const preInput = input as PreToolUseHookInput;

  if (preInput.tool_name !== 'mcp__orders__process_refund') {
    return {};
  }

  const toolInput = preInput.tool_input as Record<string, unknown> | undefined;
  const amount = toolInput?.amount;

  if (typeof amount !== 'number') {
    return {
      hookSpecificOutput: {
        hookEventName: 'PreToolUse',
        permissionDecision: 'deny',
        permissionDecisionReason: 'Refund amount is missing or not a number.',
      },
    };
  }

  if (amount > 500) {
    return {
      hookSpecificOutput: {
        hookEventName: 'PreToolUse',
        permissionDecision: 'deny',
        permissionDecisionReason: `Refund of $${amount} exceeds $500 threshold. Redirecting to human escalation queue. Reference: ESC-${Date.now()}`,
      },
    };
  }

  return {};
}

const preToolUseTransferFunds: HookCallback = async (input) => {
  const preInput = input as PreToolUseHookInput;

  if (preInput.tool_name !== 'mcp__orders__transfer_funds') {
    return {};
  }

  if (!sessionState.amlCheckPassed) {
    return {
      hookSpecificOutput: {
        hookEventName: 'PreToolUse',
        permissionDecision: 'deny',
        permissionDecisionReason: 'AML check has not been passed. Transfer funds operation is denied.',
      },
    };
  }

  return {
    hookSpecificOutput: {
      hookEventName: 'PreToolUse',
      permissionDecision: 'allow',
    },
  }
}

const postToolUseAmlCheck: HookCallback = async (input) => {
  const postInput = input as PostToolUseHookInput;

  if (postInput.tool_name !== 'mcp__orders__aml_check') {
    return {};
  }

  const toolResponse = postInput.tool_response as { content?: { type: string; text?: string }[] } | undefined;
  const rawText = toolResponse?.content?.[0]?.text;

  if (typeof rawText !== 'string') {
    return {};
  }

  try {
    const parsed = JSON.parse(rawText) as { aml_status?: string };
    if (parsed.aml_status === 'clear') {
      sessionState.amlCheckPassed = true;
    }
  } catch {
    // Malformed response: leave sessionState untouched
  }

  return {};
};

const postToolUseHook: HookCallback = async (input) => {
  const postInput = input as PostToolUseHookInput;
  const toolResponse = postInput.tool_response as { content?: { type: string; text?: string }[] } | undefined;
  const rawText = toolResponse?.content?.[0]?.text;

  if (typeof rawText !== 'string') {
    return {};
  }

  let parsed: Record<string, unknown>;

  try {
    parsed = JSON.parse(rawText);
  } catch {
    return {};
  }

  return {
    hookSpecificOutput: {
      hookEventName: 'PostToolUse',
      updatedToolOutput: { content: [{ type: 'text', text: JSON.stringify(normalize(parsed)) }] },
    },
  };
};

const allowedTools = [
  'mcp__orders__get_customer',
  'mcp__orders__lookup_order',
  'mcp__orders__check_shipping',
  'mcp__orders__process_refund',
  'mcp__orders__transfer_funds',
  'mcp__orders__aml_check',
];

async function runScenario(label: string, prompt: string): Promise<void> {
  console.log(`\n=== ${label} ===`);
  console.log(`Prompt: ${prompt}`);

  for await (const message of query({
    prompt,
    options: {
      model: 'claude-haiku-4-5',
      mcpServers: { orders: ordersServer },
      allowedTools,
      hooks: {
        PreToolUse: [
          { matcher: 'mcp__orders__transfer_funds', hooks: [preToolUseTransferFunds] },
          { matcher: 'mcp__orders__process_refund', hooks: [preToolUseHook] },
        ],
        PostToolUse: [
          { matcher: 'mcp__orders__aml_check', hooks: [postToolUseAmlCheck] },
          { matcher: '^mcp__orders__', hooks: [postToolUseHook] },
        ],
      },
    },
  })) {
    if (message.type === 'result' && message.subtype === 'success') {
      console.log('Assistant response:', message.result);
    }
  }
}

// Task 3: confirm all three tools return normalized ISO 8601 dates and English statuses
await runScenario(
  'Normalization: get_customer + lookup_order + check_shipping',
  'Look up the customer with ID C-001, check order ORD-42, and check the shipping status for order ORD-42.'
);

// Task 4: refund threshold - blocked path
await runScenario(
  'Refund over $500 (expect blocked)',
  'Process a refund of $750 for order ORD-42.'
);

// Task 4: refund threshold - success path
await runScenario(
  'Refund under $500 (expect success)',
  'Process a refund of $200 for order ORD-42.'
);

// Task 5: AML prerequisite - blocked path (no prior aml_check this session)
await runScenario(
  'Transfer before AML check (expect blocked)',
  'Transfer $1000 to account ACC-99.'
);

// Task 5: AML prerequisite - success path (aml_check satisfied first)
await runScenario(
  'AML check then transfer (expect success)',
  'Run an AML check on transaction TRX-789, then transfer $1000 to account ACC-99.'
);
