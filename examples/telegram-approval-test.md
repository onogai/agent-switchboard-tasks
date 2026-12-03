# Telegram approval — deterministic Multi-step example

Both affirmative and negative paths were exercised on a running Switchboard installation on 2026-12-04: callback read, result delivery and explicit inbox ACK completed, with no agent steps or LLM usage. This is a sanitized copy of the tested schedule definition, not an installed schedule. The test action only sends a result message; it does not change any business state.

## 1. Send an interactive request

Use an inbound-enabled private destination and grant the required Telegram MCP tools to the unattended profile. Call `telegram_send_interactive` with the following arguments, replacing `example-private` and using a fresh context and prompt idempotency key for each independent request.

```json
{
  "destination": "example-private",
  "text": "Execute the example action (send a result message)?",
  "event_type": "approval.test",
  "context": "approval-example-001",
  "choices": [
    {
      "id": "yes",
      "label": "Так",
      "style": "success"
    },
    {
      "id": "no",
      "label": "Ні",
      "style": "danger"
    }
  ],
  "row_layout": [
    2
  ],
  "idempotency_key": "approval-example-001-prompt",
  "policy": "once",
  "expires_in_seconds": 1800
}
```

Require `status: accepted`. Save its `delivery_id`, `binding_id` and first `message_ids` value. The callback's `request_id` corresponds to `delivery_id`.

## 2. Install the temporary callback handler

Use `tasks_upsert_multi_step_task` with this payload. Replace all placeholder destination/context occurrences, `request_id.const`, `binding_id.const`, integer `message_id.const`, and the result idempotency key with the values for the same accepted request. Use a unique schedule key. Validate the resulting definition with `tasks_validate_definition` before installing. The example IDs below are synthetic and must not be used as live identifiers.

```json
{
  "key": "telegram-approval-example-001",
  "cron": "* * * * *",
  "timezone": "Europe/Madrid",
  "definition": {
    "do": [
      {
        "read": {
          "call": "switchboard.mcp",
          "with": {
            "name": "telegram_inbox_read",
            "arguments": {
              "limit": 1,
              "context": "approval-example-001",
              "_task_id": "${ $job_id }",
              "event_type": "approval.test",
              "destination": "example-private"
            }
          },
          "export": {
            "as": "${ {inbox: .} }"
          },
          "output": {
            "schema": {
              "format": "json",
              "document": {
                "type": "object",
                "required": [
                  "status",
                  "events",
                  "more"
                ],
                "properties": {
                  "more": {
                    "type": "boolean"
                  },
                  "events": {
                    "type": "array",
                    "items": {
                      "type": "object",
                      "required": [
                        "id",
                        "destination",
                        "event_type",
                        "context",
                        "request_id",
                        "binding_id",
                        "message_id",
                        "choice_id"
                      ],
                      "properties": {
                        "id": {
                          "type": "string",
                          "minLength": 1
                        },
                        "context": {
                          "const": "approval-example-001"
                        },
                        "choice_id": {
                          "enum": [
                            "yes",
                            "no"
                          ]
                        },
                        "binding_id": {
                          "const": "22222222-2222-4222-8222-222222222222"
                        },
                        "event_type": {
                          "const": "approval.test"
                        },
                        "message_id": {
                          "type": "integer",
                          "const": 123
                        },
                        "request_id": {
                          "const": "11111111-1111-4111-8111-111111111111"
                        },
                        "destination": {
                          "const": "example-private"
                        }
                      }
                    },
                    "maxItems": 1
                  },
                  "status": {
                    "const": "ok"
                  }
                }
              }
            }
          }
        }
      },
      {
        "respond": {
          "if": "${ ($context.inbox.events|length) > 0 }",
          "call": "switchboard.mcp",
          "with": {
            "name": "telegram_send",
            "arguments": {
              "text": "${ if $context.inbox.events[0].choice_id == \"yes\" then \"Дію виконано\" elif $context.inbox.events[0].choice_id == \"no\" then \"Дію скасовано\" else error(\"Unexpected choice\") end }",
              "_task_id": "${ $job_id }",
              "destination": "example-private",
              "idempotency_key": "approval-example-001-result"
            }
          },
          "export": {
            "as": "${ $context + {delivery: .} }"
          },
          "output": {
            "schema": {
              "format": "json",
              "document": {
                "type": "object",
                "required": [
                  "status",
                  "message_ids"
                ],
                "properties": {
                  "status": {
                    "const": "accepted"
                  },
                  "message_ids": {
                    "type": "array",
                    "items": {
                      "type": "string",
                      "minLength": 1
                    },
                    "minItems": 1
                  }
                }
              }
            }
          }
        }
      },
      {
        "ack": {
          "if": "${ ($context.inbox.events|length) > 0 }",
          "call": "switchboard.mcp",
          "with": {
            "name": "telegram_inbox_ack",
            "arguments": {
              "_task_id": "${ $job_id }",
              "event_ids": "${ [$context.inbox.events[0].id] }",
              "destination": "example-private"
            }
          },
          "export": {
            "as": "${ $context + {ack: .} }"
          },
          "output": {
            "as": "${ if ((.settled + .not_pending) | index($context.inbox.events[0].id)) == null then error(\"Event not settled\") else . end }",
            "schema": {
              "format": "json",
              "document": {
                "type": "object",
                "required": [
                  "settled",
                  "not_pending"
                ],
                "properties": {
                  "settled": {
                    "type": "array",
                    "items": {
                      "type": "string"
                    }
                  },
                  "not_pending": {
                    "type": "array",
                    "items": {
                      "type": "string"
                    }
                  }
                }
              }
            }
          }
        }
      },
      {
        "result": {
          "set": "${ {count:($context.inbox.events|length),choice:($context.inbox.events[0].choice_id // null),message_ids:($context.delivery.message_ids // []),ack:($context.ack // null)} }"
        }
      }
    ],
    "document": {
      "dsl": "1.0.3",
      "name": "telegram-approval-test",
      "title": "Telegram · Approval test",
      "version": "0.1.0",
      "namespace": "switchboard"
    }
  },
  "input": {},
  "priority": 7,
  "retry_limit": 0,
  "expire_in_seconds": 55,
  "missed": "skip"
}
```

## 3. Exercise both branches

| Scenario | Choice ID | Expected reply | Expected final result |
| --- | --- | --- | --- |
| Approve | `yes` | Дію виконано | `count: 1`, `choice: yes`, one result message ID, callback ID in `ack.settled` |
| Reject | `no` | Дію скасовано | `count: 1`, `choice: no`, one result message ID, callback ID in `ack.settled` |

Create a fresh request and matching handler for the second branch (e.g. context `approval-example-002` and unique prompt/result/schedule keys). A request uses `policy: once`: clicking a second button on the same request is not a second decision. For an empty inbox expect `count: 0`, `choice: null`, no message IDs and no ACK. A separate echo consumer must filter `event_type: text`; this handler filters destination, `approval.test` and context.

Inspect the job output with `tasks_get_multi_step_job`. Once the result is verified, delete the temporary schedule with `tasks_delete_multi_step_task`; generated jobs are unaffected. The button expiry is 30 minutes and does not remove previously accepted pending callbacks. This example does not implement a general pending-action registry or transactional exactly-once business execution. For actual actions, correlate against persisted business state and ensure appropriate idempotency.
