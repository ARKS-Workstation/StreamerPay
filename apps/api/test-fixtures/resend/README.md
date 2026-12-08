Resend webhook bodies for the `/webhooks/resend` tests, shaped as the Resend SDK (v6) types its
`WebhookEventPayload`: `{ type, created_at, data }`, with `data.bounce: { message, subType, type }`
on a bounce. The tests sign each body with Svix's scheme at run time.
