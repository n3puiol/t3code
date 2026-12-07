/** The thread whose agent sent a message (`t3_thread_send`), as the partial index spells it. */
export const AGENT_SENT_MESSAGE_SENDER = "json_extract(payload_json, '$.senderThreadId')";

/**
 * Messages an agent in another thread sent. `getThreadFamilyLinks` reads them through the partial
 * index on this condition, which is only used when the read spells this text the same way.
 */
export const AGENT_SENT_MESSAGE_CONDITION = `json_valid(payload_json) AND ${AGENT_SENT_MESSAGE_SENDER} IS NOT NULL`;
