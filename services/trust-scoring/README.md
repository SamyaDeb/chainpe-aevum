# services/trust-scoring

Two processes, one package:

- **Trust worker** (`npm start -w @chainpe-aevum/trust-scoring`): recompute, flags, history, and the commitment publisher
  (TrustScoreRegistry, `SCORER_PRIVATE_KEY`).
- **ChainPe validator** (`npm run validator -w @chainpe-aevum/trust-scoring`): answers `ValidationRequest`s addressed to
  `VALIDATOR_PRIVATE_KEY` with objective checks and a content-addressed report; the relayer's keeper then calls `releaseWithValidation`.

Tests: `test/worker.test.ts` (trust worker + publisher), `test/validator.test.ts` (VER-03 on anvil).
