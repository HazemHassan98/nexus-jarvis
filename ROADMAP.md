# Roadmap

Ordered by how much each item improves the core loop. Each item states what it would prove.

## Next (measurement first)

1. **Owner confirms the golden labels.** Review `eval/private/golden.jsonl`, especially the judgment calls listed in TESTING.md. *Proves:* the eval measures your notion of a commitment, not the builder's.
2. **Hold-out eval.** Freeze the rules, import the next 30 days of mail, label it, then run `npm run eval`. *Proves:* generalization. Expect precision to drop below 1.00, and record by how much.
3. **Backtest ground truth.** Mark each backtest finding as slipped or not slipped. Report the hit rate and the median days of early warning.
4. **Two weeks of real use, then read `/recommendations/stats`.** Demote or rewrite any rule whose dismissal rate is above 50%.

## Then (data coverage)

5. **A live Gmail/Calendar sync job** instead of a JSONL export. Fetch full dates for automated mail (48 of 72 records were undated in this sample).
6. **Work mailbox and git history** as sources (`source='git'`). Work projects most likely live there, not in personal Gmail.
7. **Thread awareness.** Link replies to the original record, so "request → my reply → their follow-up" can close a commitment automatically.
8. **A meeting-series note template.** Accepting `MEETING_SERIES_NO_NOTES` would create one running note per series and link future occurrences to it.

## Later

9. **AI provider evaluated head-to-head.** `NEXUS_AI_PROVIDER=anthropic` already enforces verbatim quotes and spans. Add an `--provider` flag to `eval.js` so it's scored on the same golden set, and only enable it where it beats the rules.
10. Rebuild state from `activity_event` (real projections), if history queries outgrow the audit log.
11. Multi-device sync and auth beyond a single token (OIDC), if NEXUS is ever deployed beyond localhost.
12. Graph: filter by project and time window; layout caching for more than 500 nodes.

## Known gaps

- The e2e test covers one happy path plus validation via the API. No accessibility audit has been run yet.
- Search uses `english` stemming for user records and `simple` for imported mail. Mixed Arabic/English text works through `simple` but isn't stemmed.
- "Related" suggestions are word overlap only.

## Optional quality work (nothing here is required to use NEXUS)

- Confirm the builder's golden labels (judgment calls listed in TESTING.md) and run a 30-day hold-out eval of the mail rules.
- Mark each backtest finding as slipped or not slipped, to measure the radar's early warning.
- Put the code on GitHub and open a pull request. The full history is in the delivered `.bundle` file.
- JARVIS needs no manual check: it self-tests your model and voice on first start (Settings → Status).

## JARVIS next steps

See JARVIS_ARCHITECTURE.md → Roadmap: wake word (opt-in), allowlisted applications, streamed TTS audio, semantic retrieval via local embeddings, and OS notifications.
