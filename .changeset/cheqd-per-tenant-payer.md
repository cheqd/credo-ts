---
'@credo-ts/cheqd': minor
---

Resolve the fee payer per write through `CheqdModuleConfig.resolvePayer`, so each tenant pays from its own account. A write with no payer is refused: the silent random-payer fallback is removed (reads use an unfunded in-memory wallet that never signs). `cosmosPayerSeed` still works but is deprecated. Also: `disconnect()` now closes connections instead of opening them, a raw hex payer key is decoded to its 32 bytes (it was read as the UTF-8 bytes of the hex text), and registrars return the payer, ledger and RPC failure reasons instead of only logging them.
