# Hosted browser availability experiment

The Staging entry point is disabled. Setting the previous experiment flag
stops execution before any reservation or network request.

This was a diagnostic comparison for seven fixed public station pages. It has no
connection to the app search, database, routing, provider selection or release
pipeline. It uses a fresh [Agents API session](https://developers.openai.com/api/docs/guides/agents-api/configuration)
for each station. The model sees the public URL, operator, address, CCS threshold
and local time. Expected EVSE totals are checked locally after the turn.

## Local checks

With Node.js 24 and the experiment switch unset, run from the project root.

```sh
node --test scripts/agents-availability/*.test.mjs
```

Tests inject the HTTP client, event stream and reservation function. They use
neither credentials nor a network connection.
