import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

import {
  AGENT_SENT_MESSAGE_CONDITION,
  AGENT_SENT_MESSAGE_SENDER,
} from "../../orchestration-v2/agentSentMessage.ts";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  // Only messages an agent sent to another thread, so a family's message edges read a few rows.
  yield* sql.unsafe(`
    CREATE INDEX IF NOT EXISTS orchestration_v2_projection_messages_agent_sender_idx
    ON orchestration_v2_projection_messages(${AGENT_SENT_MESSAGE_SENDER}, thread_id, created_at)
    WHERE ${AGENT_SENT_MESSAGE_CONDITION}
  `);
});
