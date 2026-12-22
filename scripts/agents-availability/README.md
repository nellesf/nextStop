# Hosted browser availability experiment

This is a diagnostic comparison for seven fixed public station pages. It has no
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

## One-off Staging run

1. Obtain explicit permission for each [browser origin](https://developers.openai.com/api/docs/guides/agents-api/tools/computer-use#handle-origin-access)
   for the current run. Permission for this experiment does not authorize
   future runs. Choose only the fixed sites in `probe.mjs`.
2. Verify the active Staging project, immutable backend image, site worker
   identity and pinned OpenAI secret version per the [Staging procedure](../../deploy/gcp-run/README.md).
   Use a temporary private Cloud Run job named `nextstop-experiment-...`
   with one task, one worker and zero retries. Do not mount the database,
   any user data or additional credentials. Reference the Staging secret as
   `OPENAI_API_KEY` in the job. Keep its value out of commands and logs.
3. Pass the site worker's Staging runtime, environment, site scope, research
   flag, budget bucket, budget ID, call limit and verified reserved prefix as
   required by [createCallBudget](../../backend/src/providers/preferred-sources/budget.ts).
   Reserve one automated slot per attempted station, including failures.
   Do not enable the separate manual device allowance.
4. Set `NEXTSTOP_AGENT_EXPERIMENT=yes`, `NEXTSTOP_PROBE_SITES` to space-separated
   station keys and `NEXTSTOP_PROBE_ORIGINS` to space-separated approved HTTPS
   origins without trailing slashes. The job starts in `/app`. Pass `node`
   the three arguments `--input-type=module`, `--eval` and the unmodified
   contents of `probe.mjs`. This resolves the compiled budget module relative
   to the deployed image. Verify job configuration and script digest before execution.
5. Check every structured `agent_probe` record. A successful job exit alone
   does not establish coverage. Stop on quota or budget denial. Verify
   `deleted` for every created session and remove the temporary job.
   If a create response was lost, reconcile only this attempt via session
   metadata `request_id`. Do not automatically replay the model turn.

## Interpretation

- Inspect the elapsed time from budget reservation to the answer or failure.
  `wallMs` includes final usage retrieval and deletion. Job startup and
  app routing are outside both figures. The experiment allows 100 seconds
  to distinguish a slow response from missing data. Compare each result
  separately with the app's 60-second timeout.
- The model may read a counter or count individual EVSEs. A visible number
  without an observation timestamp is undated. Keep snapshot age separate
  from the time since a connector last changed status. An unverified or
  blocked page is never evidence of zero vacancies.
- Compare each reading with a separately rendered page and record both
  observation times. This checks extraction, not physical availability.
  The experiment does not discover URLs or attest to nationwide coverage.
- Use one token usage record per session, including cached input where
  reported. Estimate model and sandbox charges separately with the
  [current prices](https://developers.openai.com/api/docs/pricing).
  The reservation counter measures attempts, not costs or internal model steps.
