# Turn attachment delivery

A producer can implement `onDelivery(block, outcome)`. Keep the exact batch for each original block. Offer only new items while earlier batches are pending. Commit only that batch on `answered`. Release it for replay on `discarded`.

Core tracks the block in history by identity. A retry that keeps it does not need another copy. An empty response leaves it pending until the turn completes successfully. The first nonblank text or tool call confirms it, including a wrap-up response if the block remains. Rollback or compaction that removes the block releases it. A replacement with a copy also counts as removal.

Receipts live in memory. Keep the durable cursor unchanged until confirmation. A crash after the session append but before the cursor update can cause duplicate delivery on restart.
