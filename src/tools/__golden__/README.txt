Golden files of the core built-in tools.

bash/*.json
  The result of today's core Bash for each row of the table in
  src/tools/bash-golden.test.ts. One file for each row, one record for each
  step of the row (command, timeout, abort, content, isError, aborted, the
  ToolOutcome, the truncation data, the streamed text).

These files are the parity contract for ma-shell-plugin (ADR 0002).
Phase 3 of the background promotion moves Bash into that plugin. The plugin
Bash must give the same bytes for every row. Do not update a file without a
reason in the commit message. A change here is a change of what the model sees.

Check:   bun test src/tools/bash-golden.test.ts
Update:  UPDATE_BASH_GOLDENS=1 bun test src/tools/bash-golden.test.ts
         then run `bun run biome:fix` and read the diff of each file.
The update mode refuses to run when CI is set.

Only what is not the same on each machine is normalized: the temp dir path,
the byte counts that include it, the totals of the output cap row, and long
texts (stored as size, SHA-256, head and tail). The rules are in
src/tools/bash-golden-normalize.ts.

The text of the notices (timeout, abort, exit code, truncation) comes from the
text plugins in minimal-agent-plugins (ma-core-tools-plugin). A change of that
text changes these files too.

This file is .txt on purpose: the architecture test no-prompt-text refuses a
.md file under src/.
