---
project: "minimal-agent"
title: "Changelog"
type: changelog
status: living
created-at: "2026-05-01T00:00:00-0400"
updated-at: "2027-01-02T06:18:59-05:00"
format: "Keep a Changelog (pragmatic, date-stamped)"
latest-unreleased:
  - id: "2027-01-02-tool-owner-source"
    type: feat
    status: unreleased
    detail: "Additive. PluginLoader.loadedPackages() gives the display name of each plugin. PluginLoader.toolOwners() gives dynamicSource for a tool that a plugin registered at run time: the entryAbsolute of its handler, which is the skill folder for a skill tool. A host can then group tools by plugin and by skill."
  - id: "2027-01-02-overflow-recovery"
    type: fix
    status: unreleased
    detail: "Context recovery excludes marked attachments from retry text. In-place retries require fewer messages or a smaller payload. Rollback covers unanswered retries across local overflow checkpoints. Queue snapshots keep retry and wake metadata."
  - id: "2027-01-01-attachment-delivery"
    type: fix
    status: unreleased
    detail: "Turn attachment factories receive deliveryReceipts: true. Optional onDelivery confirms the original batch on text, a tool call or successful completion with an empty reply. A retained retry keeps the receipt pending. Rollback or compaction that drops the block releases it for replay. A crash after session append but before confirmation can duplicate a batch on restart. Details: docs/changes/2027-01-01-attachment-delivery.md."
  - id: "2027-01-01-reply-empty"
    type: fix
    status: unreleased
    detail: "When a normal reply ends without an answer, the turn can send one extra request with a new user message. This sends the full context again. Core does not retry after tool calls or an earlier answer. An unresolved empty reply emits reply_empty with afterTools and keeps the completed outcome."
  - id: "2027-01-01-rewind-undo"
    type: feat
    status: unreleased
    detail: "A host can go back to an earlier prompt of a session and undo that. The feature is off by default: the CLI turns it on only with MINIMAL_AGENT_REWIND_UX=1. Core has no switch of its own. It refuses each act with handler_unavailable until the host calls PluginLoader.setRewindHandler. The capability sessions:write has four new methods. rewind removes a prompt and all after it, and saves a full copy of the chat first. restoreRemovedChat makes a removed chat active again, and saves the active chat first. removedChat gives the newest removed chat or null, and removedChats gives all of them, newest first. An act is refused with the code changed when the session file is not as the caller saw it. Core deletes no saved copy automatically. The new hook channel history.didRewind tells plugins which tool calls an act removed or put back (docs/hooks.md). SessionStore.open has two new options, both false by default. With staleCheck, a write after another process replaced the session file throws an error with the code rewound_elsewhere. With rewindSweep, an open cleans up what a crashed rewind left. Three changes apply also with the switch off. Each new user record can have the optional field origin, which tells who wrote the text. The queue file keeps the source of each row. The short id of a session is no longer ambiguous because of its saved copies: a copy matches only a target that contains -backup- or ends with -backup. Known limits: files on the disk never go back. staleCheck needs a file system with stable inode numbers. No test covers two processes that take one stale lock in the same instant."
  - id: "2027-01-01-websocket-transport"
    type: feat
    status: unreleased
    detail: "Additive. NetworkClient can send a request through a WebSocket: the request sets protocol ws and the new field webSocket, and each server message comes back as one SSE frame. No other request changes, and core opens no socket without this pin. The caller gives a classify function, because core knows no vendor format. NetworkClient.webSockets shows the pool and is absent with MINIMAL_AGENT_TRANSPORT=fetch. The transport never sends a request two times and has no fallback, so the caller changes to HTTP. It does not use HTTPS_PROXY. RunContext.fork is true for a live fork. When the first stream request of an attempt throws, the next POST gets the status row and the watchdog hooks. Three changes of the upload contract: an uploaded image keeps its detail, the cache key has the upload MIME type (the same bytes as text and as CSV get two ids), and a request with the label files.upload, or with a label that ends with .files.upload, does not take the position of the primary stream request. Details: docs/changes/2026-12-31-websocket-transport.md."
  - id: "2026-12-31-compact-repeat-limit"
    type: fix
    status: unreleased
    detail: "An automatic compaction that fails again and again sends fewer summary requests. The first failed round has all its tries, at most 8 requests, or 3 for a bad end. Each later automatic round has one try, until a compaction gives a summary or the user compacts. With a turn each minute and a server that always fails, this is 34 requests in 24 hours. A CompactContext call of the model is an automatic round. An automatic compaction with no summary (a `tail`, or the stub after a context overflow or a policy deny) ends the pause, but does not give the 8 tries back. Thus one `tail` each hour gives 103 requests in 24 hours. A manual compaction always has all its tries, and the next automatic round then has them again. The pauses of 5 to 60 minutes, the notices and the kept history do not change. A quota wait and the recovery of an expired token do not count."
  - id: "2026-12-31-remote-compaction-fallback"
    type: fix
    status: unreleased
    detail: "A compaction through the provider endpoint that gives no usable result no longer removes the old context with no sign. Before, a manual compaction with no mode, and the mode remote, used the stub checkpoint when the provider had no endpoint or the request failed, and an empty answer replaced the history. Now each of them writes a summary with the model. This uses one model request of your quota (more if the request must be sent again). CompactStats has summaryText and remoteError then, and summaryCut when the history is too long for one summary. When the summary fails too, the compaction throws, the history stays, and nothing sends it again by itself. This applies to each provider. Only the reason exceeded (the context is full) still uses the stub, with the notice context_cut_no_summary. A message.willSend deny or a failed hook still gives the stub with no request. When the remote request goes out and fails, message.willSend runs one more time, for the summary. preferRemote false does not change. CompactFailure empty_summary now means that the remote answer had no message with text. A session that an older version compacted with the endpoint opens and continues as before, but its lost context does not come back."
  - id: "2026-12-31-summary-input-cut"
    type: fix
    status: unreleased
    detail: "A local compaction no longer drops messages with no sign. The summary request takes at most 120,000 characters, and the older messages that did not fit were lost silently. Now CompactStats has summaryCut, and a queued (automatic) compaction gives the new notice summary_input_cut: omittedMessages, missingChars, transcriptSaved, and sessionId when a transcript is saved. A message of the history counts when it has text and is in neither the summary request nor the kept tail, also when a message.willSend hook removed it. A message that only the hook added does not count. When a hook replaces message objects, a new object with the same index and role is the new version of the old message, but only when the length of the list stays the same. Else each message with text outside the tail that has no match counts, so the count can be too high. When not all messages fit, each message of the kept tail gets only a small part of the request first, and the messages outside the tail come before the rest of it. The kind compact.local_checkpoint gets the facts omittedMessages, missingChars and transcriptPath, only when something is missing. The first message that does not fit keeps its start and its end, with a mark and the number of missing characters. With no text to summarize, no request goes out, the history stays, and the compaction throws CompactSummaryStreamError with incomplete_summary and the upstreamType empty_input. Queued compactions then pause as after each other failed summary. A host that switches over the notice kinds needs the new kind. SessionPersistence has the new optional transcriptPath."
  - id: "2026-12-31-dropped-tool-call-notice"
    type: feat
    status: unreleased
    detail: "The notices max_tokens_continuing and stream_interrupted_continuing have the new optional field droppedToolCall: true. Core sets it when the reply that it continues ended inside a tool call: the call is dropped, and the text before it stays in the history. A host then knows that this text is not a piece of the final answer. The field is absent when no call was dropped. Additive: StreamedResponse.droppedToolCall, for a cut stream. At the output limit, truncatedToolBatch says the same, as before."
  - id: "2026-12-31-turn-end-outcome"
    type: feat
    status: unreleased
    detail: "The payload of turn.didEnd and turn.aborted has three new optional fields. outcome is the outcome that the run returns or reports (completed, truncated, failed, aborted, waiting), so a plugin can tell a truncated run from a completed run: ok is true for both. truncatedReason says why a truncated run is not complete, with the values of WireStopCause. stopReason is the value of the turn_completed event of the reply that ended the run, so a plugin can see a refusal, which has the outcome completed. The SIGTERM wrap-up has aborted true and the outcome truncated. ok, aborted, error and the channel do not change. A reader must accept an absent or an unknown value and must not show it as a success. When a tool ended the run, the end of the turn no longer gives the notice stop_reason_unknown for tool_use."
  - id: "2026-12-31-chat-no-end-mark"
    type: fix
    status: unreleased
    detail: "A Chat stream that closes with no finish_reason and no [DONE] no longer ends as a complete answer. With text, the text stays and the turn continues one time, then it ends as truncated. With no text, but with a value in the delta, the message or the text of a choice, with completion_tokens or reasoning_tokens above 0, or with a JSON body that has choices in place of a stream, the request goes again at most 3 times, then the turn waits with the error code no_answer. A JSON error with HTTP 200 is the same as an error frame: a permanent error is not sent again. With anything else, for example an empty body, only keepalives, any other JSON or usage.output_tokens, it is a connection fault: the request goes again with no limit, and the wait grows from 2 s to 60 s. The retrying status then has the new optional field detail with the value empty_reply, and the api.retry warning says that the server sent an empty reply. No other retry has the field. Text or reasoning stays completed, with the notice stop_reason_unknown, when [DONE] came or when the last frame is a final usage frame: token counts and no content, and no choices if an earlier frame also had usage. The new option endMarkOptional of translateOpenAIChatStream also accepts a text with no mark, for a server that is not known. A finish_reason tool_calls with no tool call is sent again at most 3 times, and a last reply with the stop reason tool_use and no tool call gets the notice stop_reason_unknown. Additive: closedChatStreamError, chatChunkHasAnswer, isJsonAnswer, JsonBodyDetector, the return value SseJsonBody of parseSse, onJsonBody of readDeltaSse, and an argument of terminalLessError."
  - id: "2026-12-31-reply-end-reason"
    type: fix
    status: unreleased
    detail: "A turn whose last reply is incomplete no longer ends as completed with no sign. The stop reasons context_window_exceeded and pause_turn, and an error with the stop details response_incomplete (the new constant RESPONSE_INCOMPLETE, for a Responses reply that is incomplete for a new reason or with no details), end the turn as truncated with the new notice reply_incomplete. The stop reason error, an unknown reason and no reason stay completed, with the new notice stop_reason_unknown. A host that switches over the notice kinds needs the two new kinds. Both notices come after turn_completed. The compaction after a context overflow error does not change. WireStopCause has the new truncated reasons. llm.request gives a plugin the stop reason unknown, not end_turn, when the server gave none."
  - id: "2026-12-31-compact-cut-summary"
    type: fix
    status: unreleased
    detail: "A compaction summary that is not complete no longer replaces the history. Before, a summary cut by the output limit, a refusal, a content filter, an unknown or absent stop reason, or a stream with no message_stop became the checkpoint, with no error. Only end_turn or stop_sequence with text is a complete summary now. max_tokens, a refusal, a content filter and a full context window are not sent again. Each other bad end gets at most 2 retries. The answer of a provider compaction endpoint has the same rule: the adapter throws when the answer is not complete, and the history is then not replaced with it. Network and overload retries keep their limits. The text of a broken stream is no longer kept as the summary after a second failure. When the summary request fails for good, the history also stays unchanged: before, the stub checkpoint removed the older messages. The compaction throws CompactSummaryStreamError with the category incomplete_summary or request_failed. upstreamType gives the end code or the error type, and detail gives the message. CompactFailure empty_summary is no longer sent for a summary of the model. A policy deny and an unknown model still give the stub. A queued (automatic) summary that fails gives the new notice compaction_failed, the turn continues, and the next queued summaries pause for 5 minutes, then for two times as long, at most 60 minutes. A manual compaction never waits for this pause. When a context overflow removes messages with no summary, the turn continues as before, with the new notice context_cut_no_summary: keptMessages, transcriptSaved, and sessionId when a transcript is saved. A host that switches over the notice kinds needs the two new kinds. compact.pending_failed has category and type for a summary error, and is then at info level."
  - id: "2026-12-31-sure-end-retry-limit"
    type: fix
    status: unreleased
    detail: "A lost connection no longer stops a turn after 3 retries. Over HTTP/2, a FIN, a destroyed socket and a RST_STREAM 0 or 8 look like a normal end of the body, so a reply with no answer and no end mark got the retry limit of a clean end. Now the limit applies in the agent loop when the end is sure: END_STREAM on HTTP/2, or an HTTP/1.1 body with a content-length or a transfer-encoding. It also applies when the reply itself shows its end, also if the connection is lost after it: a stop reason, data: [DONE], message_stop, the end frame of a Connect stream (Cursor), or a complete JSON body with an answer or an error in place of a stream. With any other end, the retries have no limit and the wait grows from 2 s to 60 s. This includes HTTP/1.1 with no length, HTTP/3, and each reply through a delta proxy. NetworkTransportInfo has the new optional field endIsSure. It selects only this limit: a complete reply stays complete, a cut reply stays cut, and a caller that reads the full body sees no change. canonicalSendFn keeps its limit for each end."
  - id: "2026-12-31-chat-stream-errors"
    type: fix
    status: unreleased
    detail: "An error frame in a Chat stream with HTTP 200 is now an error. Before, the turn could end as completed with no answer. A rate limit or a server overload is sent again, a quota error is not sent again, an auth error gets one more request, and a code that core does not know gets at most 3 retries. The finish reasons error and network_error are failures too, with at most 3 retries when no error frame gives a class. Any other unknown finish reason still completes the turn. An error field with only empty values is no error, and an error frame after a normal finish reason changes nothing. The error text shows only a code that is safe to show, not the text of the provider. HTTP errors and the error frames of the delta proxy keep their text."
  - id: "2026-12-31-anthropic-cut-stream"
    type: fix
    status: unreleased
    detail: "An Anthropic stream that closes with no message_stop is now a cut stream. With no text and no complete tool call, the request is sent again. When at least one event of the reply came (a ping is not one), it is sent at most 3 more times in a row, after waits of 2, 4 and 8 s. Then the turn waits for the host, and the error says that the server closed the stream with no answer. When nothing came, or only pings, the retries have no limit, the wait starts at 2 s and grows to 60 s, and the status says that the server sent an empty reply. A connection reset, a timeout, a rate limit and a server error keep their retries with no limit. After text, the text stays and the turn continues. After a complete tool call, that call runs one time. If the stream closes in the middle of a frame of a reply with a tool call, no call of that reply runs. An incomplete tool call never runs. A reply with a stop reason and all its blocks closed is complete, also with no message_stop. When the user aborts before message_stop, the turn is aborted for each provider, and the partial reply is not a cut stream."
  - id: "2026-12-31-side-call-partial-text"
    type: feat
    status: unreleased
    detail: "The error result of llm.request and llmFork.forkLive for a cut stream has the new optional field partialText: the text that came before the cut. A plugin can use it when a part is better than a second paid request. text stays empty, and the other fields do not change. The field is absent when there is no text, after a complete tool call, and for the Anthropic wire, where the text of a cut stream was never given to a plugin. A provider can also mark the text before an error as usable with the new field partialTextFor: for llm.request, for the fork, or for both. The Chat translator marks the text for a fork when the finish reason is error or network_error. One exception: with network_error and the error in the same frame there is no mark, so the memory strategy cold-fork keeps the old summary on plain and generic Chat. Without such a finish reason, the text before an error frame is not given, because core does not read the rest of the body and cannot see a lost connection. Additive: StreamErrorEvent.noPartialText, StreamErrorEvent.partialTextFor, MessageDeltaEvent.partialTextFor, StreamedResponse.noPartialText and StreamedResponse.partialTextFor."
  - id: "2026-12-31-side-call-cut-stream"
    type: fix
    status: unreleased
    detail: "llm.complete, llm.request and llmFork.forkLive give an error when the stream was cut, for each provider that reports the cut. Before, a plugin could get a part of an answer as the full answer. llm.complete does not send a cut request again. Other transient errors keep their retries. The timeoutMs of llm.complete now also stops the open request and the retries."
  - id: "2026-12-31-minimum-server-wait"
    type: fix
    status: unreleased
    detail: "A wait that the server gives is at least 2 s, also with Retry-After: 0 or a quota reset in the past. Before, such a server could cause retries with no pause. This applies to the agent loop, compaction and the side calls that core retries, for example llm.complete. The final request of a wrap-up keeps its own short wait. A retry ceiling that is not a number above 0 now gives the default ceiling, and a low ceiling does not make the 2 s minimum shorter. The normal backoff with no time from the server does not change."
  - id: "2027-01-01-schedule-delivery"
    type: feat
    status: unreleased
    detail: "Session snapshots preserve schedule tags, trigger counts and times for pending prompts. On resume, core treats valid prompts with missing or invalid tags as ordinary prompts. Drain tagged prompts before downgrading."
  - id: "2027-01-01-activity-events"
    type: feat
    status: unreleased
    detail: "Additive. Three new plugin channels, for observation only: work.didChange (the agent starts or ends work), wait.didChange (the run waits for the user) and background.didChange (the number of background items that will start a new turn). Core declares them and never emits them. The CLI emits the first two. ma-sub-agents-plugin and ma-background-plugin emit background.didChange. The payload types WorkDidChangePayload, WaitDidChangePayload, WaitKind and BackgroundDidChangePayload are in plugin-api/types/plugin. A consumer must accept a wait kind that it does not know. The order rules are in docs/hooks.md."
  - id: "2027-01-01-write-full-read"
    type: fix
    status: unreleased
    detail: "With file tracking, Write refuses to replace an existing file after a partial Read. Read the missing lines of the current version and wait for the results before sending Write again. Separate pages count together. With session persistence, the built-in SDK executor credits a Read only after the SDK appends the result to the transcript. Pass the original context and result. Do not clone, omit or modify them. A custom executor that clones or omits the context can credit a Read before the append. After a crash, Write can still succeed without that result in the transcript. Compaction and rewind keep credit for delivered Read results for the same file version, but a changed file needs a new Read. Text that replaces invalid UTF-8 bytes does not count as a full Read. The session saves unread line ranges, not file text. Older records without ranges need a new Read. For a small change, read the relevant part and use Edit. A new file needs no Read."
  - id: "2026-12-31-edit-write-observation"
    type: fix
    status: unreleased
    detail: "Edit and Write refuse a file that is not the one that the session read. Before, core compared only the size, the time and the file id, one time before the change. Now it also compares a SHA-256 digest of the bytes, and it checks the file again directly before the write. The record of a session from an older version has no digest, so after a resume the model must read a file again before it changes it. A Write to a file that was deleted after its Read is now refused until a new Read confirms that the file is gone. Before, that Write created the file at once. A Read that gives no content of a media file no longer permits a change. Edit now uses new_string as literal text (before, a sequence such as $& had a special meaning), counts matches that overlap, keeps the BOM, and refuses an empty old_string, equal strings, a lone surrogate and a file that is not UTF-8. Read, Edit and Write refuse a path that is not a regular file. The file <sid>.files.jsonl has the new fields deviceId, inodeId, sha256 and confirmedAbsent."
  - id: "2026-12-31-file-lock-owner"
    type: fix
    status: unreleased
    detail: "A lock of a live session on the same computer does not expire after 5 minutes. Before, a different session could remove it and write at the same time. Each lock now has a random token and the start time of its process, and a session removes only its own lock. The 5 minute limit still applies to a lock of a different computer, to a lock with no start time (for example from an older version), and to a process id that a different process uses now. A lock of a stopped process on the same computer is removed at any age, as before. Two calls on one file in the same session now wait for each other. Edit and Write check directly before the write that they still have the lock. The lock is not reentrant: a nested acquire waits and then times out. Restart old sessions after the update, because an old process can still remove a lock of a live session."
  - id: "2026-12-31-user-lock-files"
    type: fix
    status: unreleased
    detail: "Edit and Write no longer delete a file of the user that has the lock name. Before, an Edit of notes deleted notes.locked and reported success. A file is now a lock only when it has exactly the form of our lock record, or is the cut start of one. For any other content, a symbolic link, a folder or a file with no read permission, Edit and Write stop at once and change nothing. The user must examine, move or rename that file. This includes the locks of other harnesses and of other record versions: they are not accepted. An empty .locked file is never removed by Edit or Write. They wait while it is recent, and refuse at once when it is older than 5 minutes. Only an explicit LockStatus clear, or the user, removes it. In acquireLock, a harness value that is not minimal-agent is now an error."
  - id: "2026-12-31-edit-refusal-reason"
    type: feat
    status: unreleased
    detail: "Additive. The tool_result event of a refused Edit has data.reason, one of: missing_read, stale, absent, ambiguous, no_op, invalid_input, lock_timeout, lock_aborted, lock_error, lock_lost. A refused Write has no reason. An Edit that fails for a different cause has none too. An error result with empty text now keeps its data, for all tools."
  - id: "2026-12-31-edit-write-change-data"
    type: feat
    status: unreleased
    detail: "Additive. A completed Edit or Write has data in its tool_result event and in the session record. Edit: v, matches and lines (the old start line of each match). Write on a file with text: v, added and removed. Write of a new or empty file: v and newFile. The values are numbers, true and a list of numbers, never text or a path of the file. The model does not get this data. There is no data for an Edit with more than 100 matches, for a Write with a partial diff or no change, or when a hook changed an input other than the path. In a preview, equal first and last lines of old_string and new_string are now context, not changes."
  - id: "2026-12-31-file-records-fault"
    type: fix
    status: unreleased
    detail: "A fault of the file records no longer turns off a check or a Read. When the records exist but cannot be read, FileTrackingStore opens empty with the new field openError, so each change needs a new Read. The host must show that error. When a record cannot be saved, Read, Edit and Write still work, with one warning (file-tracking.save-failed). Before, Read gave an error and no content. The option dir is now optional: with no dir the store is in memory only."
  - id: "2026-12-31-similar-file-names"
    type: fix
    status: unreleased
    detail: "Edit uses a file with a similar name (a different white space character) only when a Read by the requested name opened that same file in the same process. After a restart or a fork, such a file needs a new Read. A host with no store no longer gets a similar name for Edit: it must send the exact name. Read still finds the similar name."
  - id: "2026-12-31-host-file-records"
    type: feat
    status: unreleased
    detail: "Additive. BootedHost.toolExecutorFor has the new option fileTrackingStore. With it, Edit and Write need a Read in that session. Without it, they change a file with no Read, as before. Make one store for each session and never share it between sessions. A lock now has the id of the session that runs the tool, also when one process has many sessions."
  - id: "2026-12-31-edit-write-refusal-facts"
    type: fix
    status: unreleased
    detail: "Write keeps the BOM of an existing file. Before, it removed the BOM. Write refuses content with a lone surrogate. Before, it wrote U+FFFD and reported success. An Edit in a folder that does not exist no longer creates the folder. Core gives the text provider new optional facts, so a refusal can name a step that works: state and similar for not_read, similar for stale, crlf for Edit.not_found, reason, noAccess and newFile for lock_failed, and reason for aborted. A provider can ignore them."
  - id: "2026-12-31-link-target-virtual-files"
    type: fix
    status: unreleased
    detail: "Read and Write of a symbolic link with no target now name the missing target and a step that can work. The refusal stays, and no tool creates the target through the link. Read shows the content of a virtual file whose reported size is not the size of its data. Such a Read does not permit an Edit or a Write. The virtual files were tested only as simulated files."
  - id: "2026-12-31-edit-preview-lines"
    type: fix
    status: unreleased
    detail: "The preview of an Edit shows each changed line one time, also when a line has two matches. When a change adds or removes the final line break, the patch has the row: No newline at end of file, after a backslash. A host that parses the patch text must accept this row."
  - id: "2026-12-31-write-preview-limits"
    type: fix
    status: unreleased
    detail: "The diff of a large Write has a limit. Before, core compared all lines of the two texts, and the memory use could become very large before the write. Now equal first and last lines are skipped. When the rest needs more than 10 million line comparisons (about 3100 lines changed to 3100 other lines), or when an existing file has more than 20000 changed lines (removed plus added), the patch shows only the start of the change, with at most 20 rows for each side and a last row that says so. The file is written in full. New in ./host/diff: isPartialDiff and diffLineCounts. Changes of an Edit that are near each other are in one hunk, so no context line shows two times. A Write that changes only the final line break now has a diff. A line break in a file path no longer makes false rows in the patch."
  - id: "2026-12-31-fork-token-estimate"
    type: fix
    status: unreleased
    detail: "The token estimate of a live fork no longer counts the metadata of tool results, because no provider gets it. Before, a session with much metadata could give a fork a smaller output limit, or let a prefix pass the minimum size by mistake. This applies only when the last live call reported no token usage."
  - id: "2026-12-31-login-refresh-at-exit"
    type: fix
    status: unreleased
    detail: "A login refresh that still runs when a session ends is now saved. Before, the end of the process could stop the request after the server had made a new token, and the login was lost. withRefreshWait makes dispose wait for an active refresh, 25 s at most. An abort of a turn ends only the wait of that turn, not the refresh. The host module auth-strategies exports withRefreshWait, hasActiveCredentialRefresh and the type RefreshWaitNotice. Only a host that calls withRefreshWait has the wait."
  - id: "2026-12-31-tool-did-batch-end-run"
    type: feat
    status: unreleased
    detail: "A tool.didBatch hook can set endRun to end the run normally after this batch, with no more model request. A halt wins over endRun. With endRun, core does not send turn.willStop and drops additionalContext."
  - id: "2026-12-28-tool-group-writes"
    type: feat
    status: released
    version: "0.1.4"
    detail: "Mode permissions can name the group @writes: every plugin or dynamic tool that declares the new optional field trigger.tool.readOnly: false. Order: exact name, group, *. A tool with no value is in no group, so nothing changes for it. The refusalHint of a rule now reaches the model and wins over the hint of the mode. User config: allow [*, X] now opens X (before, X was dropped), a name in allow and deny is denied (as the API text said), a user deny wins over a shipped allow of the same name (before, deny [*] refused nothing), and a user deny list keeps the group rules of the manifest, unless it is empty. A dynamic tool with a readOnly value that is not a boolean counts as false, with a log line. A changing tool that registers while its call waits for an approval does not run in a mode that refuses it. An unknown group matches nothing and gives one modes.unknown-tool-group warning. The Mode result has permissions.groups when a rule names the group. HostPolicySnapshot has the optional field writes. Changed signatures for a host: ModeManager.isToolAllowed and isToolAllowedByPermissions need the readOnly value, and policySnapshot needs the members (PluginLoader.writeToolNames()). It is a guard against accidents, not a sandbox."
  - id: "2026-12-27-early-dynamic-tools"
    type: fix
    status: released
    version: "0.1.3"
    detail: "A tool that a prompt fragment registers while PluginLoader.load still runs is no longer lost. Before, the callback was an optional call on the loader object, and load waits for the host-mode imports before that object exists. With the acp plugin loaded, each user skill with metadata.tools (for example mail) lost all its tools with no log. The new function addDynamicTools writes to the tool index directly, and the public method registerDynamicTools uses it too. No new wait at startup. A malformed handler in that gap now fails in its own fragment, the same as after load."
  - id: "2026-12-27-abort-before-plugin-tool"
    type: fix
    status: released
    version: "0.1.3"
    detail: "A plugin tool no longer starts when the user aborts while the call waits for an approval, its admission, the host view or its start."
  - id: "2026-12-27-broken-tool-arguments"
    type: fix
    status: released
    version: "0.1.3"
    detail: "A tool call whose arguments are not a JSON object no longer runs with {}. The model gets an error result for that call, and the other calls of the reply run. Empty arguments stay {}. Chat arguments that are null with no text are an error. Chat arguments that are not a string are an error too. This affects a compatible server that sends null for a tool with no input. Very deep arguments no longer stop the turn. The Chat and Anthropic translators no longer send { _raw }: they leave input out. Additive: StreamedResponse.toolInputFaults, ToolExecContext.inputFault, ToolExecutor.refusesFaultyInput, and the malformed field of tool_result.invalid_input. An executor that does not set refusesFaultyInput never gets such a call: core makes the error result."
  - id: "2026-12-27-final-tool-input"
    type: fix
    status: released
    version: "0.1.3"
    detail: "The final tool input of the server wins over the streamed deltas, also when it is {}. A placeholder never replaces deltas. When the source is not known and the values differ, the call gets an error result (conflicting values). Additive: tool_use_stop.inputSource with the values final and default."
  - id: "2026-12-27-lost-sse-frame"
    type: fix
    status: released
    version: "0.1.3"
    detail: "After a malformed frame before the end of a Chat or Anthropic reply, no tool call of that reply runs. When the reply still reaches its end, the request is sent again at most 3 times. A malformed frame after message_stop of an Anthropic reply has no effect. In a Chat reply, a malformed frame after the finish reason still counts, until [DONE] or the end of the short wait. A last SSE line that is cut at the end of the body is a lost frame too. The wait after a complete reply has a hard limit. Additive: message_delta.lostToolData, the parseSse option onMalformed with the argument afterStop, the parseSse return value SSE_FRAME_LOST, and the translateAnthropicStream option frameLost. The plugins of the same release need this core."
  - id: "2026-12-27-output-limit-tool-calls"
    type: fix
    status: released
    version: "0.1.3"
    detail: "No tool call of a batch that the output limit cut runs or goes into the history, also in a wrap-up and in AgentCore.send(). A call with broken arguments at the output limit marks its batch as cut. When the output limit closed a tool call in a Chat reply, a later finish reason no longer hides it."
  - id: "2026-12-27-repeat-run-limit-stop"
    type: fix
    status: released
    version: "0.1.3"
    detail: "A turn now stops after 8 equal tool failures in a run, also when a successful call follows the failure in the same reply. A resume of a turn that reached this limit now stops before a request. Before, a scheduled /continue could start it again. Known limit: each later scheduled /continue starts a new count, and a process restart loses the stop. Transient provider errors keep their retries with no limit."
  - id: "2026-12-27-run-context-turn-signal"
    type: feat
    status: released
    version: "0.1.3"
    detail: "Additive. New optional field RunContext.turnSignal: it aborts with the turn, also while a tool runs. The signal stays active while a reply pauses for a tool."
  - id: "2026-12-25-continue-after-refused-tool-call"
    type: feat
    status: released
    version: "0.1.3"
    detail: "Todo 035. When the server refused each tool call of a reply and ended it normally, AgentCore.run continues the turn one time. (1) translateOpenAIChatStream reads mtplx_stats.tool_calls_dropped and its reason, and gives stopDetails { type: tool_calls_not_run (new constant TOOL_CALLS_NOT_RUN), message: the reason code }. It never reads the text of the reply. The early message_delta of the delta proxy path has it too. (2) New rows 14 (continue) and 15 (stop completed) in the stop table, before row 13. Only for end_turn, no tool_use, and a reason in CONTINUED_NOT_RUN_REASONS, which has only undeclared_parameter. (3) The count is for one user turn (Streaks.notRun, maximum MAX_NOT_RUN_CONTINUATIONS = 1). No row sets it back, and the round checkpoint keeps it as the optional field notRunCount, so a resume does not continue again. (4) New TurnNotice kinds tool_calls_not_run_continuing and tool_calls_not_run_stopped. A host with an exhaustive switch over TurnNotice must add them. (5) New synthetic kind continue.tool_calls_not_run. It is a required text contract: core and the ma-turn-recovery-plugin must be updated together, or a host that requires TEXT_CONTRACTS does not boot. With no text, the turn ends as completed with the warning. A reply with no such field gives the same requests as before."
  - id: "2026-12-25-refresh-keeps-login"
    type: fix
    status: released
    version: "0.1.3"
    detail: "An OAuth refresh no longer writes over a login or a logout that came while its request ran. Before, a login as account B during the refresh of account A left the tokens of A in the store, and a logout was undone. New method AuthStore.setIf(providerId, name, secrets, accept) checks and writes under the store lock. The refresh stores its result only when the entry still has the exact secrets that were sent, and else uses the newer stored token. After a logout the turn that runs can use the new token, but nothing is written. The result goes to the entry that was read, also when the provider returns a different service id."
  - id: "2026-12-25-quota-wait-text"
    type: fix
    status: released
    version: "0.1.3"
    detail: "The api.retry warning shows a long wait as 1m 0s or 5d 12h, not as 475200.0s (todo 029). A quota wait with a known reset also shows its local time, and the date when the reset is not today: (reset at Fri 25 Dec 11:30). A wait below one minute stays in seconds. A reset time outside the range of Date is not shown. The structured fields (delay-ms, reset-at) do not change."
  - id: "2026-12-25-prime-stored-refresh"
    type: feat
    status: released
    version: "0.1.3"
    detail: "Additive. New optional field refreshStoredOAuth(credentialName) on ProviderSessionContext (todo 030). primeProviderSessionInfo gives it to ProviderPlugin.primeSessionInfo. It is the refresh that a model request uses after a 401: it holds the lock of the credential, uses the token of a session that did the refresh first, and stores the result. It gives null for a credential with no refresh. A prime that finds an expired token uses it and sends no refresh request of its own. fetchSessionInfo does not get it."
  - id: "2026-12-25-watchdog-abort-listener"
    type: fix
    status: released
    version: "0.1.3"
    detail: "withStreamWatchdog removes its abort listener from the signal of the caller at each end of the stream: a normal end, an error, a watchdog limit, a post-stop close, an abort and an early stop of the consumer (todo 032). Before, each model call of a turn left one listener on the signal until the turn ended."
  - id: "2026-12-25-oauth-refresh-lock"
    type: fix
    status: released
    version: "0.1.3"
    detail: "Two sessions that get a 401 at the same time no longer both send the same OAuth refresh token (todo 018). (1) The stored refresh holds a lock for that one credential (<auth file>.refresh-<service>-<hash>.lock) around read, request and write. After the wait it reads the store again, and uses a token that a different session wrote. (2) On invalid_grant it reads the store one more time before the login message. (3) AuthStore set, patch, remove and clear hold a short lock (<auth file>.lock), so two sessions that write different credentials do not lose each other's change. (4) infra/lockfile.ts: the signal listeners are fan-outs now. Before, they ended the process at once, also when the host had its own SIGINT or SIGTERM listener. New option staleAfterMs and new function acquireLockSync. A lock of a dead process is removed. When a live process keeps a lock too long (30 s for a refresh, 2 s for a store write), the session continues without it. Known limit: an older build takes no lock."
  - id: "2026-12-25-thinking-history-status"
    type: feat
    status: released
    version: "0.1.3"
    detail: "Additive. The default thinking history stays strip (todo 010 is rejected). New method AgentCore.getThinkingHistoryStatus() gives the mode, the effective policy, modelAllowsKeep and fallbackLatched for the current target. A host uses it to decide if it shows a reminder about keep. CacheSummaryPayload has two new optional fields: strategy (keep_thinking_history or inspected_by_owner, after 3 fixable misses) and modelSupportsKeepThinking. The payload version stays 1."
  - id: "2026-12-25-delta-sse-abort-signal"
    type: fix
    status: released
    version: "0.1.3"
    detail: "Additive. New optional field signal on DeltaSseOptions, for readDeltaSse only. Before, a reply whose body does not react to the abort of the request stayed open until its next byte, and the session stayed in flight. Now an abort before the reply is complete throws its reason and cancels the body, also in the wait for the first gzip bytes. After a complete reply, a user abort ends the stream, and an abort of the stream watchdog still waits for delta.done. With no signal nothing changes. The reader keeps no listener on the signal after the reply, and no chunk of the reply in memory. The generic-endpoint plugin gives the signal of the request."
  - id: "2026-12-25-media-hints-repair"
    type: fix
    status: released
    version: "0.1.3"
    detail: "Only an image with hints changes. No tool gives hints yet. (1) A PNG or WebP that its EXIF tag turns or mirrors gets no scale and no pointSize mark, also when the tag cannot be read, because Bun.Image does not read the tag of these formats. A JPEG with orientation 2 to 8 is always encoded again, upright and with no tag. (2) The preflight copy of the history (messageToMarkedCanonical) keeps each metadata mark of an image. Before, an answered preflight issue removed pointSize and scaleProved, and an old scale then counted after a switch to a smaller model. The request copy (messageToCanonical) has no mark, as before. (3) An image with transparent pixels over the byte limit first becomes a smaller PNG, while it keeps minPixelsPerPoint. Else, and when fewer than 1% of its pixels are not opaque (for example round window corners), it becomes a JPEG on a white ground (src/media/white-ground.ts). Before, a soft shadow became black and dark text on it was lost. (4) Each text with a scale says that pixel positions and points start at the top left corner of the image. (5) The text of an image that is not sent says that the number above it does not count. When the old fitter makes the image smaller, the line has the scale only, not the size factor too. Known limit: a version of core with no marks that opens a new session ignores pointSize and scaleProved. After a switch to a smaller model there, the scale in the text can be wrong."
  - id: "2026-12-25-tool-answer-id"
    type: feat
    status: released
    version: "0.1.3"
    detail: "Additive. New optional field answer_id on the tool trigger of a plugin handler (TUITrigger, ToolTrigger). Each tool call of one answer of the model has the same value, and each other answer has a different value, also after a resume, a compaction or a retry of the request, and in a sub-agent. The model wrote all the calls of one answer before it saw a result of them. The value is opaque: a handler only compares it for equality. A call that core runs again after recover() keeps it. A subprocess handler gets it in the trigger on stdin. Absent: the host does not know the answer. runToolCalls makes one random id for each answer and gives it to the executor as the new optional field ToolExecContext.answerId, so a host executor that wraps the core executor must pass the context on. The model does not see the id, and the session file does not hold it."
  - id: "2026-12-25-media-hints-fit"
    type: feat
    status: released
    version: "0.1.3"
    detail: "Additive. (1) New optional field MediaLimits.seen { maxSide, maxPixels?, patches? { size, max } }: the largest image that a model sees at its own size. A provider makes a larger image smaller with no message, and the model then gives its coordinates in the smaller image. Absent: unknown. (2) A plugin tool can put neutral hints on an image attachment: ToolAttachment.hints and ToolAttachmentWire.hints, type MediaHints { pointSize { width, height }, minPixelsPerPoint?, detail? 'full' }. Core then fits the image to the model (src/media/fit-for-model.ts), reads the size again from the bytes that it sends, and gives one scale, in points for each pixel. The general long edge is 1568 px, or more when the scale would be less than minPixelsPerPoint (default 1.037) pixels for each point. With detail 'full' the image is as large as the model can see. An image that has the correct size keeps its bytes. A PNG stays PNG up to 2,000,000 bytes at the final size, and always up to 1.1 million pixels. An image that can have transparency stays PNG up to the byte limit of the provider, because a JPEG makes a soft shadow black. Else it becomes a JPEG of quality 95. A JPEG that its EXIF tag turns by 90 degrees is always encoded again, upright and with no tag. Over the byte limit of the provider, core uses a lower quality (90, 80) and then a smaller size. (3) tool_text.Read.image_summary gets the optional facts scale and scaleProved, only for an image with hints. A model with no seen fact gets a small general size and scaleProved false. An image that core cannot encode and that is too large for the model gets no scale. An image with no hints has the same bytes, text and request body: golden tests src/media/no-hints-golden.test.ts and plugin-api/src/llm/tool-image-wire.test.ts. (4) An image with hints keeps the metadata field ImageBlock.pointSize, also in the session file. No provider gets it. Before each send, core keeps such an image inside the seen size and the learned limits of the present model. When the image changes, a text after it gives the new scale, and the model must not multiply. When core cannot fit the image, the text says that there is no proved scale. The history keeps the original, so a switch back sends it again. The metadata field ImageBlock.scaleProved says that the text of the image gives a proved scale. For a model with no seen fact, core then keeps the image inside the general size and adds one text that the scale can be wrong. An old session has no mark, and its images behave as before. (5) The media gate of a tool uses the provider id and the model id: resolveModelMediaContext takes an optional providerId."
  - id: "2026-12-24-many-image-limit"
    type: fix
    status: released
    version: "0.1.3"
    detail: "An image over a request limit of the provider no longer stops the session. Before, a request with more than 20 images and one image with a side over 3000 px got a 400 from Anthropic, and each later turn got the same 400. New optional field manyImages { threshold, maxDimension } on MediaLimits. (1) For a provider that declares it, core checks all the images of the history before each send, reads the size from the header, and resizes only an image that breaks a side limit. The declared byte value of one image is only the budget of a resized image: an image that is only over that value does not change before a send. This repairs a resumed session and a model switch. The session file and the history in memory keep the originals. (2) After a 400, 413, 415 or 422 that names an image limit (sides, bytes or count), core learns the limit for that provider and model, for the life of the session object, and sends again: first with the limit of the error, then with a small safe size (1568 px), then with a text in place of each image. A count error with no usable number keeps the newest half of the images, then only the newest image, then none. A number is used only when a limit word points to it, and not below 512 px or 100 KB. Without a clear number, core uses 1568 px, 1 MB or half of the images. Only the first 4000 characters of the error are read. A learned byte limit applies to each image. This is at most 3 more sends for one call, and each one is different. It also works for a provider with no declared limit. Errors about context length, tokens, rate, auth or thinking do not start it. (3) Read, tool attachments and user attachments resize a new image to the smallest side limit that can apply later (3000 px for Anthropic), so it does not change when the request passes 20 images. An image that is resized before a send, by Read or as a tool attachment has a text with the new size and the factor. For a resized user attachment, the model gets no size text. New diagnostic media.image-limit tells the user what changed. fitImageToBudget now limits both sides (a portrait image kept its height before) and reports the real output size and the factor. BEHAVIOR CHANGE for all providers: Read resizes an image over maxDimension, and does not refuse it. An image over 50 megapixels is still not decoded. PROMPT CACHE: an old image over 3000 px that entered the history before this fix changes one time, when the request passes 20 images, and the cache is lost from that image on. Known limits: a resumed session forgets a learned limit and can pay one more 400. The requests of a provider that does not declare manyImages do not change before an error."
  - id: "2026-12-24-delta-resume-after-failure"
    type: fix
    status: released
    version: "0.1.3"
    detail: "A failed turn through the delta proxy continues from the last stored prefix. Before, the generic-endpoint plugin sent the full history after any failed turn, and that history has no reasoning, because only the proxy holds it. A provider that requires the reasoning of earlier replies then rejected each request, and the session was stuck. The full history now goes out when the failure can come from the prefix: after a rejection of the provider (400, 413, 422), after 2 failures with an unknown cause, or after 3 with a 507. If the full history is rejected too, or fails 3 times with a 507 or 2 times for another cause, the next request uses the prefix again. A user stop is not counted. BEHAVIOR CHANGE in the native overlay: before, it kept the prefix after each HTTP error. New exports in ./plugin-api/llm/delta-proxy: prefixBlame, openDeltaSession, deltaScopeKey, and the types PrefixBlame, FailedDeltaTurn, DeltaFrameError and DeltaTarget. markDeltaDirty takes the failed turn as a second argument. The stream watchdog aborts a time limit with TimeLimitError (kind time_limit). Its name, message and code are those of a default abort, so other providers see no change. Known limits: a message that always fails sends the full history in each second turn. After a new target or a lost session of the proxy, such a provider can still reject the full history. If a 507 never ends, each turn still fails: 3 requests with the prefix, then 3 with the full history, and so on, with one request for each attempt. Tested with a real proxy and a real engine: one 507, a cut stream, a user abort and a lost delta.done at about 42,000 tokens, one 507 at about 130,000 tokens, and a provider that requires the reasoning after one 400 or one 507. At 130,000 tokens, the turn after one 507 read 165 tokens again (before: 129,449), and its first token came after 0.58 s (before: 123.8 s), median of 2 sessions. After one 400 with a provider that requires the reasoning, one more turn fails before the session recovers (before: no recovery in 9 turns). Limits of these tests: only 2 sessions for each case, and delta-proxy 0.2.2 (25965cd), not 0.3.0. Three or more failures in a row, a 500 and images passed only with a simulated engine."
  - id: "2026-12-24-native-delta-proxy"
    type: feat
    status: released
    version: "0.1.3"
    detail: "Additive. A native provider can send its chat requests through the delta proxy. New option proxySpeedup (endpoint, key, upstream, surface, upstreamProviderId) on AgentCoreConfig, SendOptions, the session options and BuildAgentCoreDeps. The provider keeps its credential, headers and model data. Only streaming conversation requests on the surface openai-chat-completions use the proxy, and also live forks. Quota, title, OAuth and compaction requests go directly to the provider. A model with a different surface gives a permanent error, and a target switch to it is refused with no change. With no upstream, the request URL of the provider is the upstream. An explicit upstream applies only to the start provider, so the credential of another provider does not go there. The history is sent in full again after a change of the provider, model, upstream or credential. A 401 that is not marked as a reply of the provider gives DeltaProxyAuthError and starts no OAuth refresh. The endpoint must use https, because the request carries the provider credential: plain http is permitted only for localhost, *.localhost, 127.0.0.0/8 and [::1]. A bad or refused endpoint gives a permanent ProviderError with the code delta_proxy.bad_endpoint, and nothing is sent. The generic-endpoint plugin does not use this check. New export ./plugin-api/llm/delta-proxy: the delta protocol, which the generic-endpoint plugin now shares, and withDeltaProxyTransport in ./host/network. A provider error in a delta stream uses the new proxy fields provider_code and provider_type: a billing error stops, a known overload is retried, and an unknown code is retried 3 times at most. The request inspector hides X-Delta-Proxy-Key and the secret parts of X-Delta-Upstream, and leaves out the image data. Known limits: a slow reader does not slow the stream, so a full reply can be in memory, and the net-dbg log has the full endpoint URL, with a password or query in it. The upstream URL can still use plain http. An older proxy does not mark a 401 of the provider, so an expired OAuth token is then not refreshed. If an adapter leaves an open reply with no read and no cancel, the next turns send the full history until the proxy closes that reply (todo 016). Tested live with opencode-go through a local build of the proxy. The deployed proxy and a live OAuth refresh were not tested."
  - id: "2026-12-24-user-rollback-draft-doubling"
    type: fix
    status: released
    version: "0.1.3"
    detail: "A restored draft no longer doubles after a failed turn and a resume. The failed prompt stayed in the session file, so the next resume joined it with the prompt that was sent again. New session record user_rollback (reason: turn_error, turn_aborted or draft_replaced), written directly before the next user record, so a resume with no new prompt keeps the draft. On restore, draft_replaced removes all trailing user text. The other two reasons remove the user records in ids: the prompt and the turn notes of the failed turn (runaway, continue and wrap-up). A rollback never removes a tool_result or a message of the last applied compact. AgentCore.rollbackPendingTurn now also removes the failed prompt and its notes when they are in the same message as a tool_result, and keeps queued text that was sent with that tool round. New: AgentCore.notePendingDraftExtracted, and the optional port method SessionPersistence.appendUserRollback. Core 0.1.2 opens a session with this record and ignores the record, so it can still show the doubled draft. Text that doubled before this fix stays in the draft. Known limit: after a resume with a draft and a /continue, the unsent draft stays in the history of the next resume, and if that draft is sent later, the next resume shows it two times."
  - id: "2026-12-24-error-tool-result-media-hoist"
    type: fix
    status: released
    version: "0.1.2"
    detail: "The Anthropic Messages API rejects a tool_result with is_error true that holds a non-text block, for example the screenshot of a tool batch that failed later. The shared Anthropic request encoder (plugin-api/src/llm/anthropic-request.ts) now moves each image and document of an error tool_result after all the blocks of the message, and leaves the text '<type> <n> is attached after the tool results' in its place. Any other non-text block becomes a text placeholder. A tool_result that is not an error does not change."
  - id: "2026-12-23-todo-005-complete-reply-kept"
    type: fix
    status: released
    version: "0.1.2"
    detail: "Todo 005 review B. After the end event of a reply, a socket reset ends the stream normally, so a complete reply is not sent again. parseSse takes signal (a user abort is still thrown), and waits at least 50 ms for a clean end of the body, so that an HTTP/1.1 connection can be used again. New stop conditions next to chatReplyComplete: responsesReplyComplete, anthropicReplyComplete and geminiReplyComplete (Gemini waits up to 2 s for its final usage, GEMINI_USAGE_GRACE_MS). A provider plugin passes them as stopAfter. A cancel that never settles no longer holds the turn, and frames that are already queued at the deadline are read. A reply that is cut before its end event still fails and is retried. Open: a watchdog limit that trips in the short grace of chat, Responses or Gemini still sends the request again."
  - id: "2026-12-23-todo-005-gzip-early-stop"
    type: fix
    status: released
    version: "0.1.2"
    detail: "Todo 005 follow-up. replayStream.cancel (plugin-api/src/utils/sse-parser.ts) called rest.releaseLock() before rest.cancel(reason), so a gzip chat reply that stops early (finish_reason, [DONE], or a consumer that stops) threw an unhandled TypeError 'The reader is not attached to a stream' and the source was never cancelled. The body already inflated by fetch (gzip header) and a compressed body both hit it; ma-llm-opencode-go-plugin passes contentEncoding for chat, Anthropic and Responses streams. Now cancel is called first, with no wait for it, and the lock is released when the cancel settles. Tests: gzip early stop for [DONE], an open socket, and a consumer stop, plus a trailing usage chunk inside the grace."
  - id: "2026-12-23-media-reject-recovery"
    type: fix
    status: released
    version: "0.1.2"
    detail: "When a provider rejects a request because of media input (image, document, audio, video), core strips every media block from the history, replaces each with a short text placeholder, emits one media_stripped warning notice, and resends the turn once. The media step runs inside sendAttemptLoop, after the thinking ladder step and before the auto-retry schedule, with the current ladder step; it adds one send to the bound (4 sends at most for one call), and an abort or a target change stops it. The placeholder keeps tool_use/tool_result pairing. The matcher is provider-neutral: a 400, 415 or 422 status (or no status), a refusal word and a media word in the same sentence (image_url, input_image and input_audio count); a limit word (size, format, dimension, count, resolution) in that sentence excludes it. No session latch: a later image is stripped again on the next rejection. The strip changes only memory, not the session log, so --resume loads the images again and pays one more rejected request. New TurnNotice kind media_stripped { severity: warn, model, count }; hosts must render it."
  - id: "2026-12-23-todo-005-reply-on-open-connection"
    type: fix
    status: released
    version: "0.1.2"
    detail: "Todo 005. parseSse takes stopAfter and stopGraceMs: a chat stream stops reading a short grace (CHAT_REPLY_GRACE_MS 250 ms) after finish_reason, taking a trailing usage chunk or [DONE] if it comes, then cancels the wire from our side. Before, a provider that kept the socket open after the reply held the turn until the stream watchdog fired stream_idle, and the request was sent again (the provider can bill it twice). A stream cut before finish_reason still fails and is retried."
  - id: "2026-12-23-thinking-history-keep-phase-2"
    type: feat
    status: released
    version: "0.1.2"
    detail: "Phase 2 of thinking-cache stability. The default stays strip: keep requires the explicit Capabilities.thinkingHistoryKeep flag (with priorThinking keep-all and explicit cache markers); every other model stays on strip. The new session record thinking_policy (ThinkingPolicyRecord) persists mode, ladderStep, reason, reprobeAfterCompactions, compactionsSinceLatch, keepFromAssistantIndex and ladder retry state (ladderRetryCount, nextLadderRetryAt, ladderRetryDelayMs, ladderRetryLimitReached) across save, resume and fork; a strip-to-keep resume removes prior assistant thinking once at that boundary, and a session that ran in keep before gets a cleaned policy record in strip. Remote compaction sends no thinking or redacted_thinking blocks; a turn that has only thinking gets the text block \"(thinking omitted)\" (in keep and in strip). A rejected kept history steps down the bounded ladder keep -> strip -> strip_all with at most 2 resends per turn and req.thinking unchanged; StreamedResponse.thinkingStripped latches a provider-side strip; post-compaction re-probes back off exponentially (cap 64). After strip_all exhaustion, automatic ladder retries wait 30 s, 2 min, 10 min, then 30 min (limit 4) and start each retry from strip (a new turn that finds a scheduled retry sends at once, with no wait); the schedule and count are saved across a restart, one retrying status event with a 30 s heartbeat is emitted during each wait, a target switch or an abort ends the wait and gives the attempt back, and after the fourth retry the turn pauses waiting with the pause error text saying that automatic retries are exhausted. strip mode never starts the ladder."
  - id: "2026-12-23-cache-did-summary"
    type: feat
    status: released
    version: "0.1.2"
    detail: "Additive, todo 009 (Phase 3 of the thinking-cache work). New contract in ./plugin-api/types/cache-break (exported from ./plugin-api): CACHE_DID_SUMMARY = \"cache.didSummary\", CacheMissCategory = fixable | expected | external | unknown, CacheSummaryMiss and CacheSummaryPayload. The cache plugin sends the running summary of the session when its miss count is at a milestone (1, 3, 10, 30 and so on), not one warning for each turn. Core sends and changes no request: a miss is a cost, never an error, and no resend."
  - id: "2026-12-23-wrap-up-no-retry-after-cut"
    type: fix
    status: released
    version: "0.1.2"
    detail: "Todo 007. The wrap-up final turn no longer retries a watchdog cut of an attempt that was in flight: wrapUpRetryWaitMs returns undefined for the tags attempt_too_long and stream_idle (IN_FLIGHT_CUT_TAGS in src/sdk/wrap-up.ts). Before, the 18 s attempt limit (WRAP_UP_ATTEMPT_TIMEOUT_MS) cut the final request, and the final turn sent the same prompt again at once, about 18 s apart. The provider may still complete and bill the first request, so the same prompt was billed two times. The watchdog starts with the attempt, when the request body is in the network client, so a cut does not prove that the provider got no request. (stream_truncated has no class and never retried.) A transient failure before any request byte went out (for example network_error) and a short Retry-After still retry, inside the 40 s deadline."
  - id: "2026-12-23-unknown-provider-code-retry-limit"
    type: fix
    status: released
    version: "0.1.2"
    detail: "Todo 004. A transient error that carries unknownProviderCode (set by the provider plugin: a code that is not a known transient fault, after the provider ran, for example content_policy_violation in a 200 stream) is retried at most 3 times in a round (MAX_UNKNOWN_PROVIDER_CODE_RETRIES). Then the turn pauses as waiting, with a message that names the code. withRetry throws the same message with code set. Before, the retry had no limit, and the provider can bill each repeat. An error with no unknownProviderCode (timeout, 5xx, rate limit, overload, dropped connection) keeps its unlimited retry."
  - id: "2026-12-23-plugin-subprocess-neutral-cwd"
    type: security
    status: released
    version: "0.1.2"
    detail: "Security (todo 003). Plugin subprocess handlers (tool, event, prompt fragment) start in a neutral empty folder, so Bun reads no tsconfig.json, jsconfig.json, bunfig.toml or .env of the project. New exports in ./plugin-api/utils/self-spawn: PROJECT_CWD_ENV (MINIMAL_AGENT_CWD), PLUGIN_DIR_ENV (TUI_PLUGIN_DIR), pluginNeutralCwd(), pluginExecArgv() and hasBunShebang(). A command whose first line names bun is started by this Bun with BUN_ISOLATION_FLAGS before the script path (a compiled binary starts the command as it is). The project folder arrives as MINIMAL_AGENT_CWD and the package dir as TUI_PLUGIN_DIR. buildHandlerEnv sets MINIMAL_AGENT_CWD to process.cwd(). BREAKING for plugins: before, a tool or event handler started in its package dir, and a prompt fragment started in the project folder. A handler that opens package files by a relative path must use TUI_PLUGIN_DIR, and a fragment that reads $PWD for the project must read MINIMAL_AGENT_CWD."

  - id: "2026-12-23-project-plugin-trust"
    type: security
    status: released
    version: "0.1.2"
    detail: "New in ./host-kit/plugin-loader: gateProjectPlugins, approveProjectPlugins, projectTrustPath and TRUST_PROJECT_PLUGINS_ENV. A host passes its plugin roots through the gate, which removes each project root that the user did not approve. The approval is in <agent home>/project-plugins.json, by real path and content hash."
  - id: "2026-12-23-bun-isolation-flags"
    type: fix
    status: released
    version: "0.1.2"
    detail: "Security. New export BUN_ISOLATION_FLAGS in ./plugin-api/utils/self-spawn: --config=/dev/null, --no-env-file, --no-install, --tsconfig-override=/dev/null. From source, selfSpawn().agent() is [execPath, ...flags, argv[1]] and script() is [execPath, ...flags, devPath], so a child does not use the tsconfig.json or jsconfig.json paths (also of a parent folder, they can replace even the absolute entry script), run the bunfig.toml preload, read the .env, or install packages from the .npmrc registry of the folder where it starts. The override also applies to the script and its imports: plugin code from source cannot use tsconfig paths. The compiled argv and the MINIMAL_AGENT_BIN override do not change: an override that starts bun must carry the flags itself. A test that asserts an exact source argv must add the flags."
  - id: "2026-12-23-system-cache-marker-cap-2"
    type: change
    status: released
    version: "0.1.2"
    detail: "Phase 1 of thinking-cache stability. buildAgentSystemBody (src/llm/system-prompt.ts) now emits at most 2 system cache markers: global scope on instructions, plus one per-session marker on the last per-session block (sessionContext when present, else afterInstructions). Previously both afterInstructions and sessionContext carried markers (3 system markers total), which forced rollingCacheOptions to drop the F1 rolling anchor marker under the 4-marker API cap. Freeing slot 3 lets the F1 anchor and tail markers fit (2 + 2 = 4) with zero drops in capCacheMarkers."
  - id: "2026-12-23-plugin-lifecycle-daemon-lease"
    type: feat
    status: released
    version: "0.1.2"
    detail: "Plugin lifecycle. (1) New manifest field timeoutMs on a handler (positive integer): it replaces the default dispatch timeout of the loader. A module handler that ignores ctx.abort no longer holds the call: 20 ms after a timeout or an abort the call ends with an error result. (2) A tool result can set infraError (also from a json subprocess handler), and a timeout sets infraError timeout. A tool module can export recover(ctx): when it returns recovered true, the call is sent again, one time at most. (3) A handler module can export dispose(). New PluginLoader.dispose({graceMs?}) (default 1500 ms) and registerDisposer(fn). A host must call dispose. (4) New subpath ./plugin-api/utils/daemon-lease: acquireLease, refreshLease, releaseLease, sweepLeases, countLiveLeases, shouldBootSweep and createSessionLeaseHandle, for a daemon that many sessions share. The lease files are in <sock>.leases/<pid> and expire after 24 h with no refresh. (5) ./host-kit/plugin-loader exports childRegistry, DEFAULT_TERMINATE_GRACE_MS (1500) and terminateAllChildrenGraceful(graceMs?): SIGTERM to each child, then SIGKILL after the grace."
  - id: "2026-12-23-config-event-hooks"
    type: feat
    status: released
    version: "0.1.2"
    detail: "Additive. HookHandlerContext and CommandContext get hookEvents?: HookEvents {on(name, fn), isPrivate(name)} (plugin-api/types/plugin), one port for each session, so a config hook plugin can subscribe to an exact EventBus event. Events are public by default. Private in core: editor.key, editor.buffer.set, editor.buffer.changed, editor.submitted, history.edit.expanded, prompt.input.changed, prompt.inject, command.run, message.didSend, memory.saved, quota.headersReceived. prompt.submitted is public. New manifest field headless.privateEvents (exact <pluginId>.<name> names; a prefix check, not a proof of ownership; a core channel name is a manifest error). Delivery is by emit scope. Core does not filter on payload.sid (it can name a worker), so a script that needs only its own session must compare payload.sid with the top-level sid. In a scoped session, a command handler now gets the agent and env of that session. See docs/hooks.md."
  - id: "2026-12-23-claude-56-self-heal"
    type: fix
    status: released
    version: "0.1.2"
    detail: "Self-heal for Claude 5.6 edge cases. (1) New canonical stop reason schema_enforcement_failed (mapStopReason maps it). sendOnce discards such a response (src/sdk/schema-enforcement.ts): it never reaches history, persistence or tool dispatch. It becomes a transient error with the tag SCHEMA_ENFORCEMENT_FAILED_TAG, so the normal retry, backoff and retry-boundary path runs. The stop table bounds it: MAX_SCHEMA_ENFORCEMENT_RETRIES = 2 retries per round, then row 11 stop waiting (the checkpoint stays, the run can resume). (2) llm.request side calls never parse a schema_enforcement_failed text: reason invalid-json, detail schema_enforcement_failed. One attempt only, the caller plugin retries. A live fork gives an error result with the same detail. (3) isThinkingHistoryRejection no longer matches the 5.6 \"bound to a different conversation\" 400. The anthropic plugin heals it with drop_block. A strip leaves a gap that fails the same prefix check, and the F2b strip latch held for the whole session."
  - id: "2026-12-22-self-spawn-bun"
    type: fix
    status: released
  - id: "2026-12-19-session-target-match"
    type: feat
    status: released
  - id: "2026-12-15-stream-idle-300s-quota-wait"
    type: fix
    status: released
    detail: "Phase 0 of the antigravity stall fix (research PLAN track A). (1) The default mid-stream idle budget with no open block is now 300 s (was 30 s): DEFAULT_STREAM_IDLE_TIMEOUT_MS = DEFAULT_SILENT_BLOCK_IDLE_TIMEOUT_MS in src/llm/transport/watchdog.ts. Reason: Gemini sends a functionCall with all its args in one SSE frame, so a big tool argument gives 30 to 146 s of silence with no open block, and the 30 s budget cut each attempt. After an in-block canonical ping, the no-block budget is the keepalive budget (90 s): keepaliveIdleTimeout = min(idle, keepalive), the keepalive budget is no longer raised to the no-block idle. resolveStreamTimeouts: with no explicit and no env idle value, an env silent-block value also sets the no-block idle. Explicit SendOptions.streamIdleTimeoutMs (wrap-up 10 s) and MINIMAL_AGENT_STREAM_IDLE_TIMEOUT_MS still win. (2) After message_stop, a body that stays open closes after postStopGraceMs (default 10 s) of silence, with no error, no onStall and no retry (before: no limit). (3) classifyError(err, nowMs?) turns a transient rate_limit_error with a Retry-After longer than LONG_RETRY_AFTER_MS (300 s) into recoverable + wait_for_quota with resetAt = now + Retry-After and resetSource retry-after (before: a blind sleep, 5.5 days in one live case).. The agent loop and withRetry pass the retry clock now. SYSTEM_CLOCK.sleep sleeps in slices of at most 60 s (MAX_SLEEP_SLICE_MS, sliceSleep). (4) The wrap-up final turn does not retry an error with resetAt (a quota wait), and retries a short Retry-After only when retryAfterMs <= left - WRAP_UP_RETRY_MIN_MS (wrapUpRetryWaitMs). Review fixes: (5) the Retry-After promotion applies to each transient error type, not only rate_limit_error. (6) A compaction summary with a quota wait waits until resetAt (src/agent/run-compact-quota-wait.ts) and keeps the history, no stub. (7) resolveStreamTimeouts clamps both block budgets up to a configured no-block idle; the watchdog clamps neither. (8) The post-stop close aborts with PostStopCloseError (isPostStopClose)."
  - id: "2026-11-27-plugin-prompt-diet-tests"
    type: chore
    status: released
    detail: "Tests only (337dde3). The plugins prompt diet removes the PROMPT.md of schedule and diff-view (13 plugins with tools no longer add a system prompt section, their usage text is in their tool descriptions). src/plugins/schedule.load.integration.test.ts now checks that schedule adds no system prompt section and that the ScheduleCronList and ScheduleCronDelete descriptions name /loop. src/plugins/integration.test.ts checks that diff-view adds no section and that the block has no <ma::plugins> envelope or <ma::plugin id=> block. The rule that a tool plugin section is named by its tool keeps its own tests (loader/helpers.test.ts, loader.prompt.test.ts, synthetic fixture plugins). No code change."
  - id: "2026-11-27-tool-result-media-hoist"
    type: fix
    status: released
    detail: "An image in a tool_result now reaches an OpenAI Chat model. Before, the Chat encoder sent only the text of a tool result, so the image was lost. New public subpath ./plugin-api/llm/tool-result-media: hoistToolResultMedia(messages) and TOOL_RESULT_MEDIA_TEXT {marker(n, kind?), label(id)}. Pure: the same array comes back when no tool result has media. In a message, each media block (image, audio, video, file) of a tool_result becomes the text marker '<kind> <n> is attached after the tool results' (n counts across the message, from 1). After the last tool_result and before the other blocks of the message come one label 'Images from tool result <id>:' and the media of each tool result that had media, in order. The tool_result keeps its id, isError and other keys. A run of consecutive role tool messages is one group: one user message after the last one holds a label and the media for each tool message with media (OpenAI Chat and Ollama reject a user message between the tool messages of one turn). The id in a label is cut to [A-Za-z0-9_-], 64 chars max, else unknown. buildOpenAIChatBody runs it, so the image goes as image_url in a user message after all the tool messages. Run it after the modality check: a model with no image input has placeholders and nothing moves. The plugins encoders use it too."
  - id: "2026-11-27-subprocess-tool-attachments"
    type: feat
    status: released
    detail: "Additive. A subprocess tool handler can send attachments, so a plugin in any language can return a screenshot. New manifest field handler.output: text | json on a subprocess handler (ManifestHandlerEntry). Default text: no change, all of stdout is the content. json: stdout is one JSON object with the tool_result fields (content string, is_error, display, displayHeader, displayFooter, suppressToolTime, attachments; kind optional, must be tool_result). A non-zero exit sets is_error. Stdout that is not such an object is the content with is_error: true and a subprocess.json-invalid warning {exe, bytes (UTF-8 bytes of stdout), code}. A bad output value fails the manifest. New plugin-api type ToolAttachmentWire {base64: string, mimeType?, label?}. TUIResult attachments is now ReadonlyArray<ToolAttachment | ToolAttachmentWire>. PluginLoader.dispatch decodes each wire entry to bytes for every tool handler (subprocess and module), before the tool round (src/plugins/loader/attachment-wire.ts). Rules: strict standard base64 (A-Z a-z 0-9 + /, length a multiple of 4, 0 to 2 = only at the end, no whitespace, not empty). The string length is checked before the decode: max 44739244 characters (MAX_ATTACHMENT_BASE64_CHARS, the base64 length of MAX_ATTACHMENT_BYTES), then the decoded size against MAX_ATTACHMENT_BYTES. Max 8 wire entries for each result (MAX_WIRE_ATTACHMENTS), and max 64 MiB decoded for all of them (MAX_WIRE_TOTAL_BYTES, checked from the base64 lengths before the decode). A dropped entry gets tool-attachment.invalid {pluginId, tool, index, reason: base64-not-string, base64-too-long, base64-invalid, too-large, too-many, total-too-large}, keeps its place (so a later file keeps its number) and the tool call does not fail. Limit: the subprocess stdout cap is 5 MiB (MAX_STDOUT_BYTES in src/plugins/loader/helpers.ts) and counts the JSON text, so base64 of about 3.7 MiB of bytes fits. Over the cap the call fails with tool_result.subprocess_overflow, as before."
  - id: "2026-11-27-plugin-tool-attachments"
    type: feat
    status: released
    detail: "Additive. The tool_result arm of TUIResult gets attachments?: ReadonlyArray<ToolAttachment>, with the new type ToolAttachment {bytes: Uint8Array, mimeType?: string, label?: string}. Core saves each attachment in the session blob dir as <toolUseId>-<n>.<ext> (n is the array position from 1, also when an earlier entry is ignored; ext from the magic bytes, else bin; an id with characters outside [A-Za-z0-9_-] gets them changed to _ and a suffix of 8 hex of its sha256). New BlobStore.writeAttachment(toolUseId, n, ext, bytes) writes the file, and BlobStore.list(), stats() and the LRU caps (maxBlobsPerSession, maxBytesPerSession) now count these files (id: the file name); the .raw form has no change. Then each attachment goes through the Read media gate (decideReadFile). A maximum of 3 image blocks for each result (MAX_ATTACHMENT_IMAGES): the last image entries win the slots, so a plugin puts the newest image last. Each attachment gets a binary-result tag (mime: the sniffed type, else the mimeType hint; size, path, sha256, tool, label). Over MAX_ATTACHMENT_BYTES (32 MiB, 1/8 of the default session cap) or over a lower maxBytesPerSession: no file, no gate, the tool_text.Read.too_large text and a tag with no path. The store off or absent: no file, the gate still runs. The data-URI scrub of the plugin body now runs before the attachment lines go in, so a data URI in the body is still scrubbed. Core ignores an entry whose bytes is not a Uint8Array (a subprocess handler sends the base64 wire form, see 2026-11-27-subprocess-tool-attachments). label is trimmed, cut to 80 characters and escaped by the codec; the tag shows it only when the binary-result kind of the loaded manifest declares a label attr, else the codec drops it. A failed write emits tool-attachment.write-failed {tool, file}."
  - id: "2026-11-27-side-call-session-credential"
    type: fix
    status: released
    detail: "Plugin side calls (llm.request and llm.complete, used by the title plugin) now send with the credential of the session, not the store default of the provider (the auto name with the lowest number). With 2 or more stored credentials of one provider and a session pinned to another one, the API could refuse the title call (HTTP 403). The name comes from the session scope target, else from the new BuildHostOptions.target (the loader passes its targetSource, the live target of a host with one session). A scope target wins, and a scope with no name does not read BuildHostOptions.target. The name counts only when the target names the provider of the model. Both calls pass it to resolveStartupAuth and set SendOptions.credentialName, because the transport reads the store again. LlmSideDeps.resolveAuth gets an optional 3rd arg credentialName; new optional dep LlmSideDeps.sessionCredentialName(providerId). No target or no name: the provider default, as before."
  - id: "2026-11-23-sideband-display-handlers"
    type: feat
    status: released
    detail: "Additive. A manifest sideband kind can declare display: {handler: {type: module, path, export?: default}, host?: boolean}. Only the owner of the kind loads it (else sideband.display-not-owner); a bad display drops the display only (sideband_display_invalid) and keeps the kind. SidebandApi gets hasDisplay(kind), displayNode(node, opts) and display(text, opts) -> {segments, changed}; SidebandDisplay {label, text?, truncated?, missing?}. Each handler call is sync: a throw (also a throwing getter on the result), a thenable or a bad result gives no display and one sideband.display-failed warning for each kind. Core cleans the label (no escapes or control chars, 80 cells) and drops text in label mode. loadSidebandOnly takes display: {hostOptions?}; without it nothing new loads. New subpath ./plugin-api/utils/display-format (displayMarkdown, displayXml, fenceFor, openFence, xmlSafe). displayMarkdown never closes a user fence: inside an open backtick fence the node fence is tildes, inside an open tilde fence it is backticks, else backticks longer than each backtick run of the text. sessions:files: during a display call for a sid, read, readHead, stat and usage also accept that sid when it is safe and has a session file, also when the process does not own it (a dump of an old session); create keeps the owned rule. The read scope opens only for a trusted caller: a host (the loader API, loadSidebandOnly) or a plugin with sessions:read. Each other plugin ctx.sideband (tool, event, hook, fragment, synthetic text, prompt template, provider RunContext) is a view with no read scope, so a display there reads only owned sessions (new sidebandForPlugin(api, capabilities) in ./host/sideband). Accepted risk: a plugin with sessions:read can read the display files of another session through its display, the same reach that sessions:read already gives. Reads now open with O_RDONLY|O_NOFOLLOW|O_NONBLOCK and fstat: a symlink, FIFO, socket or dir gives null (O_NOFOLLOW checks only the last path part; on Windows the flags are 0, so there is no symlink guard). read takes opts.maxBytes; new optional readHead(sid, name, maxBytes) -> {text, bytes, truncated}, cut on a UTF-8 boundary."
  - id: "2026-11-22-sessions-files-capability"
    type: feat
    status: released
    detail: "Additive (paste plugin v3, B2). New capability sessions:files (in both capability lists): host.sessionFiles (SessionFilesApi: create, read, stat, usage) stores immutable UTF-8 files at <sessionsDir>/<sid>.files/<pluginId>/<name>. create is exclusive (tmp file, fsync, link; gives ok, exists, over-cap or error, never throws, never overwrites). Dirs 0700, files 0600, made on the first create. Caps: 32 MB for each file and 256 MB for each plugin dir of a sid, read from the disk at each create (two API instances share them). New public subpath ./host/session-files: createSessionFilesApi({sessionsDir, pluginId, caps?}) and the types SessionFilesApi, SessionFileCreate. SessionStore.fork hard-links <sid>.files/** to the new sid (copy on EXDEV); cleanupIfUnused removes <sid>.files/. Owned sid: the sid must be safe and have a session file (<sid>.jsonl); the core host also requires that the process owns it (scope sid, process sid or the host isOwnedSession), as sessions:meta does. A rejected sid gives error (create, no dir), null (read, stat) or zeros (usage). createSessionFilesApi takes an optional isOwnedSession. An unsafe plugin id that declares sessions:files emits one warning. See docs/changes/2026-11-22-sessions-files.md."
  - id: "2026-11-22-hook-host-opt-in"
    type: feat
    status: released
    detail: "Additive (paste plugin v3, B4). A manifest hook subscription accepts host: boolean, as an event subscription does. With host: true, the handler gets ctx.host (HookHandlerContext.host), the capability host of the plugin with only the manifest capabilities. Without it, no host."
  - id: "2026-11-22-inline-kinds-not-attachments"
    type: fix
    status: released
    detail: "A registered sideband kind with placement inline (intercom-peer, redacted-asset) is no longer a harness attachment (isRuntimeAttachmentText rule 1). A user message that starts with such a tag is now kept in replay, the resume draft and sessions:read body parts, and a tag-only block gets no restore mark."
  - id: "2026-11-22-send-budget-after-will-send"
    type: fix
    status: released
    detail: "wrapTransportWithLifecycle computes maxTokens again (resolveMaxOutputTokens) when a message.willSend listener changed the messages or the system. A listener that grew a message on a model whose output shares the context window no longer gives context_length_exceeded. The cap only gets smaller."
  - id: "2026-11-22-paste-code-leaves-core"
    type: refactor
    status: released
    detail: "BREAKING (paste plugin v3, phase A). The paste and clipboard code left core; the CLI owns it with the same API (src/paste/paste-intercept.ts, clipboard.ts, clipboard-token.ts, detect.ts). Removed subpaths: ./host/paste-intercept (mediaPasteInterceptor, acceptOrWarn), ./host/clipboard (readClipboardImage, clipboardImage, clipboardImageSync, hasClipboardImage, clipboardChangeCount, clipboardText) and ./host/clipboard-token (clipboardImageToken). This reverses the 2026-11-11-presentation-subpaths-leave-core note that ./host/paste-intercept stays. New public subpath ./host-kit/media: checkMedia, defaultMediaLimits, getSessionMediaRegistry, createMediaRegistry, formatMediaToken, parseMediaTokens, resolveModelMediaContext, isTypedMediaPath, processDiagnostics and the types SyntheticTextResolver, Diagnostics, MediaRegistry, MediaLimits, ModelMediaContext and Verdict. No behavior change. New guards: public-api.test.ts bans the 3 old subpaths, and core-boundary-guard.test.ts scans all non-test src/** for the old media file imports and the clipboard tokens. The media registry origin tag clipboard stays."
  - id: "2026-11-21-remove-tool-output-conventions"
    type: change
    status: released
    detail: "BREAKING. Removed: the tool-output-conventions system-prompt part, its slot, the --system-tool-output-conventions / -file / --no- flags, the env vars and the config keys. SystemPromptSlot is now only instructions. Removed with it: the text.system.toolOutputConventions contract, the toolOutputConventions override part (SystemPromptOverrides, StartupProfilePartName, SystemSlotId), the config keys systemPrompt.toolOutputConventions(File), the env vars MINIMAL_AGENT_SYSTEM_TOOL_OUTPUT_CONVENTIONS(_FILE), SystemPromptPartsContext.blobStoreEnabled, ToolExecutor.blobStoreEnabled, ComputeStartupHashesInput.blobStoreEnabled and InstructionsBlockOptions.blobStoreEnabled. The harness still writes blobs and still adds the raw-output footer and the output-preview annotation. Breaking: old flags now fail as unknown flags; the system prompt bytes change (one prompt cache miss). The startup systemHash changes. The first resume of an old session shows the drift warning one time. After that, the hash does not depend on the blob-store setting. A manifest that declares the slot `toolOutputConventions` now fails `systemPromptBase` validation, and the diagnostic names the slot (prompt.system_base_data_invalid has the attrs pluginId, field and slot). An old <sid>.profile.json that has the toolOutputConventions part still loads: the parser ignores that part (REMOVED_PART_NAMES)."
  - id: "2026-11-21-sideband-trailing-full-region"
    type: fix
    status: released
    detail: "SidebandApi.trailing (src/sideband/api.ts) gave only the last part of an end region when the codec hint (trailingStart) knew only some kinds. The real hint does not know raw-output, so a tool result that ends with raw-output + output-preview (+ mode-active) gave only the preview (and mode-active), and bodyEnd fell after the raw-output tag. Callers that cut the body with it (CLI findAnnotationStart, replay stripTrailingAnnotations, the Read highlight path) kept the raw-output tag in the body. Now, after an accepted hint, trailing adds the nodes that end right before the region (a parse of the text before it, at most 16 passes). The old doc limit ('a hint that finds only the last part of a region is not detected') is gone. Model bytes do not change."
  - id: "2026-11-20-startup-profile-removed-loop-safety"
    type: fix
    status: landed
    detail: "parseStartupProfile (src/session/startup-profile.ts) now drops the removed prompt part name systemPrompt.loopSafety and does not reject the profile with unknown-field. Before core 2c02521c, a host wrote this part into each <sid>.profile.json. After 2c02521c, a sub-agent start or a resume with such a profile failed with 'unknown-field systemPrompt.loopSafety'. Each other unknown part name is still rejected. REMOVED_PART_NAMES holds the names to drop."
  - id: "2026-11-20-editor-submitted-channel"
    type: feat
    status: landed
    detail: "Additive. New bus channel editor.submitted (broadcast-async, permission hooks:editor.submitted, payload EditorSubmittedPayload {text, cwd, sid, submittedAt} in plugin-api/types/plugin). The interactive host emits it once for each non-blank line that the user submits in the editor (raw typed text, before slash-command dispatch or expansion). prompt.inject, recovery, /continue, expansion and headless prompts never emit it. prompt.submitted stays the queue event (any origin, see source); plugins that need typed input only (history) must use editor.submitted."
  - id: "2026-11-20-provider-owned-token-estimate"
    type: change
    status: landed
    detail: "BREAKING. Token estimation is a provider -> model decision; core has no ratio, no formula default and no hardcoded number. plugin-api/llm/token-estimate: DEFAULT_CHARS_PER_TOKEN and estimateTokensFromText are removed; makeCharRatioEstimator(ratio) throws a RangeError on a ratio that is not a finite number > 0 (no fallback); new makeCharClassEstimator(params: CharClassEstimatorParams) (char-class weighted heuristic, all weights required, optional scripts and scale) and type CharClassScriptWeight. src/llm/token-estimate: new lookupTokenEstimator(modelId, providerId?) -> TokenEstimator | undefined (provider-scoped, then global id); estimateTokensForModel(modelId, text, providerId?) now returns number | undefined (no fallback). Callers: the max_tokens clamp (resolveMaxOutputTokens / estimateRequestInputTokens) uses the UTF-8 byte count as a ratio-free upper bound when there is no estimator (new export utf8ByteLength, new input field providerId); canonical-send skips the estimated session usage; computeSessionUsage and usage-stats mark an estimated turn with no estimator as unknown (SessionUsage.tokensUnknown, IndexSummaryRecord.tokensUnknown, UsageEvent.tokensUnknown, UsageTotals.unknownTurns; the turn adds 0 to tokens and estimated stays true); a summary with tokensUnknown is not written to the index sidecar (the catalog computes it again, also an old line with estimated true and tokens 0), so a later plugin estimator can give the count; the CLI sessions list shows — for it; the live llm.outputDelta rate and the compact progress deltaTokens come only from the model estimator (no estimator: no delta); StreamDeltaAccumulator.add takes the text (was a char count) and getStreamDeltaAccumulator(estimateTokens?) takes the estimator; StreamAssemblerHooks.estimateTokens is new. RequestSnapshot.providerId is new (selected provider, else the registry provider of the model). See docs/changes/2026-11-20-provider-owned-token-estimate.md."
  - id: "2026-11-20-host-token-estimate"
    type: feat
    status: landed
    detail: "Additive. New public subpath ./host/token-estimate: lookupTokenEstimator(modelId, providerId?) -> TokenEstimator | undefined, estimateTokensForModel(modelId, text, providerId?) -> number | undefined (no default ratio), type TokenEstimator. The CLI uses it for the approximate token labels of the request dump."
  - id: "2026-11-20-remove-reflection-checkpoints"
    type: change
    status: landed
    detail: "BREAKING. Core no longer has reflection checkpoints (loop safety). Removed: the loopSafety system prompt slot (SystemPromptSlot is instructions | toolOutputConventions; text.system.loopSafety contract), SystemPromptPartsContext.reflectionInterval/reflectionCooldownMs, AgentCoreConfig.reflectionInterval/reflectionCooldownMs/reflectionCheckpointRounds, the reflectionGate port (ReflectionGatePort), the synthetic kinds runtime.reflection_checkpoint and runtime.reflection_ack_result, the reflection_ack TurnNotice, the reflection-ack pseudo-tool, the loopSafety/loopSafetyFile config keys and MINIMAL_AGENT_SYSTEM_LOOP_SAFETY(_FILE) env vars. A plugin can add the same feature later with the new generic hooks. Added: HookHandlerContext.countdown (CountdownFn/CountdownRequest/CountdownResult; PluginLoaderOptions.countdown, default plainCountdown). BREAKING for typed stubs: countdown is a REQUIRED field of HookHandlerContext, so a test stub or a hand-built context typed as HookHandlerContext must add it (for example plainCountdown). Also added: ToolDidBatchPayload.round (1-based, per run), and the tool.didBatch allow additionalContext goes into the user message of the next request."
  - id: "2026-11-20-concurrency-cap-default-10"
    type: change
    status: landed
    detail: "DEFAULT_MAX_CONCURRENT_TOOL_CALLS (src/config/concurrency-cap.ts) is now 10 (was 1), the same as the CLI default. runToolCalls (src/sdk/tool-calls.ts) uses this constant when AgentCoreConfig.maxConcurrentToolCalls is omitted or invalid (was a literal 1). An SDK host without a cap now runs waves of concurrency-safe calls. The tool opt-in and ToolExecutor.concurrency stay necessary. Set maxConcurrentToolCalls 1 (or the env / config value) for the old serial loop. See docs/changes/2026-11-20-concurrency-cap-default-10.md."
  - id: "2026-11-20-request-snapshot-wire"
    type: feat
    status: landed
    detail: "Additive. RequestSnapshot.headers and RequestSnapshot.body (llm.requestWillSend). headers: the final HTTP headers of the primary stream request, lowercase, sorted, secrets masked (authorization, x-api-key, proxy-authorization, cookie, set-cookie, names that match /token|secret|key|auth|session|cookie/i, and values that look like a key, bearer or JWT) as `<redacted:N chars>` or `…abcd` (at most the last 4 chars, only for a value of 32 chars or more; the auth scheme word stays). body: the top-level wire-body fields minus the keys the snapshot already gives (SNAPSHOT_BODY_OMIT_KEYS), from the real wire body, with secret-like values masked; a body key that names a secret (token, auth_token, api_token, session_token, bearer, private_key, client_secret, password, credential(s), api_key(s)) masks its whole value (string, array or object); an identity key (user_id, device_id, account_uuid, account_id, session_id, org_id, organization_id, in any case and with or without _ or -) masks its whole value as `<redacted:N chars>` with no tail, for example the Anthropic OAuth metadata.user_id JSON string (device_id, account_uuid, session_id); new export isIdentityBodyKey; and count keys (max_tokens, max_output_tokens, budget_tokens, other *_tokens counts) stay visible. Timing: the event now fires later, inside onRequest, after the credential lookup and the request build and before the wire call; a slow subscriber delays the wire call. A send that fails before the wire publishes in finally, after the failure, without headers and body. canonicalAttemptFn now publishes at the wire call of the primary stream request (bindPrimaryStreamRequest onRequest), once per attempt; with no wire call it publishes in finally without the two fields. Still zero cost with no subscriber. New exports in ./host/request-inspector: type RequestWireView."
  - id: "2026-11-20-cache-ttl-default-1h"
    type: change
    status: landed
    detail: "DEFAULT_CACHE_TTL (src/cache/cache-ttl.ts) is now \"1h\" (was \"5m\"), to match the official Claude Code harness, which sends ttl 1h on every cache breakpoint (network logs of 2026-11-19). All breakpoints (system blocks, rolling tail, anchor) use it when no --cache-ttl, MINIMAL_AGENT_CACHE_TTL or config cacheTtl is set. Use 5m to get the old behavior. Cache writes cost more with 1h. The system-prompt byte fixtures and startup hashes are regenerated (only ttl and the two hashes change). CLI: the --cache-ttl help default is now 1h."
  - id: "2026-11-20-wave-hook-fixes"
    type: fix
    status: landed
    detail: "Two fixes of the wave scheduler (src/sdk/tool-call-waves.ts). (1) A loop failure right after the post-run section goes to a waiting call no longer runs tool.didInvoke and the blob write for that call: the call checks the failure again after it gets the section (and after it waits for earlier calls), gives the section to the next waiter and stops. (2) A wave call now gets its run slot before its admission: tool.willInvoke runs only for a call that can start right after it. An abort while a call waits for a slot gives the 'tool aborted by user' result with no hook. A call that the per-input check makes serial gives its slot back. Effect: a slow human approval now holds one run slot. New optional gate ToolCallGates.beforeAdmission (the tool round calls it right before tool.willInvoke). Cap 1 and the serial path do not change (goldens unchanged). Remaining case (X2): a call made serial by the per-input check waits for earlier calls after its tool.willInvoke. See docs/changes/2026-11-20-wave-hook-fixes.md."
  - id: "2026-11-20-hook-ctx-run"
    type: feat
    status: landed
    detail: "Additive. HookHandlerContext.run?: RunModeFact and TUIContext.run?: RunModeFact (tool handlers). registerHookSub gets an optional last argument {runMode, env}; the hook ctx and the tool ctx (PluginLoader.dispatch) get ctx.run as a lazy getter of resolveRunModeFact (new defineRunFact in src/plugins/loader/event-subs.ts: the host getter runs only on the first read). The same rule as EventHandlerContext.run (that one stays eager). The loader passes opts.runMode. A hook or tool handler can now tell a headless run (one-shot, stream-json, subagent) from the REPL. The turn signal now reaches the turn.willStop chain: LifecyclePort.beforeTurnStop(payload, signal?), HookBus/Hooks.emitChain(channel, payload, {signal}?) (new ChainEmitOptions). Each listener gets the caller signal merged into ctx.abort; on its abort the chain ends at once with no halt and clears the per-listener timeout timer (the timer stays ref'd, see hook-bus.ts withTimeout). Used by the ma-background turn.willStop hook and BackgroundRun."
  - id: "2026-11-20-stream-timeouts"
    type: fix
    status: landed
    detail: "Faster stalled-stream detection. Pre-stream (attempt start to first body byte) has two sub-phases. Before the headers: 60 s for a remote endpoint, 120 s for a local URL host (loopback 127/8, ::1, 0.0.0.0, IPv4-mapped loopback, private 10/8, 172.16/12, 192.168/16, link-local 169.254/16 and fe80::/10, CGNAT 100.64/10, ULA fc00::/7, localhost, *.localhost, *.local, *.lan, *.internal, *.home.arpa, single-label names). The budget starts at the remote value; the request URL sets it before the wire call. Each pre-stream retry of the same send target doubles the pre-headers budget, up to 240 s (60, 120, 240 s); the transport keeps the count (src/llm/transport/pre-stream-streak.ts, keyed by session, provider and model; the first body byte clears it), because the agent loop calls canonicalAttemptFn once for each attempt. After the headers arrive: 120 s (the server accepted the request; the wait is prefill). Silent-block idle (thinking or tool-input block open) is 90 s after the attempt received a canonical ping WHILE a silent block was open (Anthropic event: ping, Responses keepalive), and stays 300 s otherwise; a ping outside a silent block (the OpenAI-Chat role-only first chunk) does not count. Core decides by the ping, not by a surface id, because the provider-decoupling ratchet bans provider names in core code. Mid-stream idle stays 30 s. New env overrides, positive integer ms: MINIMAL_AGENT_STREAM_IDLE_TIMEOUT_MS, MINIMAL_AGENT_SILENT_BLOCK_IDLE_TIMEOUT_MS (floor 1000), MINIMAL_AGENT_RESPONSE_HEADERS_TIMEOUT_MS (floor 5000; replaces the 60/120 s base and doubles the same way; set it for big uploads on a slow link). A bad value is ignored, and a value under the floor is raised to it, with one transport.stream-timeouts warn for each session, key and value. Precedence: explicit SendOptions (wrap-up; fixed, does not grow) > env > default. New src/llm/transport/stream-timeouts.ts (resolveStreamTimeouts, isLocalHost); WatchdogOptions.keepaliveSilentBlockIdleTimeoutMs and headersWaitBodyTimeoutMs; WatchdogPhaseControl.setResponseHeadersTimeoutMs and setHeadersWaitBodyTimeoutMs; StallInfo.budgetMs (api.stream-stalled budget-ms); bindPrimaryStreamRequest hook onRequest. No request bytes change."
  - id: "2026-11-20-concurrent-tool-calls"
    type: feat
    status: landed
    detail: "Additive. Opt-in concurrent tool calls. Consecutive concurrency-safe calls of a batch form a wave; their runs overlap, at most the concurrency cap at once; a serial call is a barrier. Cap: AgentCoreConfig.maxConcurrentToolCalls (also BuildAgentCoreDeps, RuntimeCoreDeps); resolveMaxConcurrentToolCalls in ./host/config: env MINIMAL_AGENT_MAX_CONCURRENT_TOOL_CALLS over config maxConcurrentToolCalls over DEFAULT_MAX_CONCURRENT_TOOL_CALLS = 1 (src/config/concurrency-cap.ts; the CLI commit sets 10 later). Cap 1, or no two concurrency-safe calls in a row, runs the old serial loop byte for byte. Opt-in: built-ins Read, Glob, Grep, FilesStats; manifest trigger.tool.concurrencySafe; handler export concurrencySafe(input) checked after admission (a throw = serial call); interactive true = always serial. Admission one call at a time in call order, after tool_call and running_tool. Post-run section (result chain, tool.didInvoke, blob write, toolView outcome) one call at a time in end order. Save, tool_output, tool_result, results[] and tool.didBatch in call order; saved results are always a prefix. New optional ports: ToolCallGates (admitted returns boolean, ran, inCallOrder), ToolConcurrencyPolicy, ToolExecutor.concurrency, ToolExecContext.gates and concurrent, ToolViewEvent started.concurrent (absent when false). See docs/changes/2026-11-20-concurrent-tool-calls.md."
  - id: "2026-11-19-sessions-read-title"
    type: feat
    status: landed
    detail: "Additive. The sessions:read capability gets title(sid): string | null, a synchronous read of the saved title of one session (user, then ai, then derived; an empty title is skipped). It reads only index-meta.jsonl (readTitleState), not index.jsonl, so a plugin can call it on a timer. It gives null for an unsafe sid, for a sid with no session file, and for a sid with no saved title. Added to SessionsReadApi in the host capabilities and in the plugin-api copy (the drift test covers both). meta() reads the title from the same helper."
  - id: "2026-11-19-title-side-call"
    type: feat
    status: landed
    detail: "Additive. Plugin side calls and the session title record. host.llm.request(req) (capability llm:complete; LlmSideRequest/LlmSideResult): purpose title|summary|aux, outputSchema to json_schema, thinking off, effort, abortSignal, price ceiling maxUsdPerMTokIn (default 1.0 for title), session provider only unless allowOtherProvider; one attempt, one abort signal (timeout 10000 ms, caller, host shutdown); never throws (stopReason + reason). Anthropic thinking off sends {type: disabled} only for title requests on adaptive models at effort high or lower. Side-call usage goes to the aux bucket (runAsAuxUsage, addAuxUsage, auxTotals), not to turns or contextSize; this also applies to llm.complete (ma-memory). Event subscriptions with host true give ctx.host to module handlers; EventHandlerContext.run is a RunModeFact (repl, one-shot, stream-json, host, subagent). prompt.submitted gets source (user, command, expand, recovery, continue). New capability sessions:meta (host.sessionMeta getTitle/setTitle, explicit sid that core checks). Title lines (kind title, v 1) in index-meta.jsonl (appendIndexMeta, sanitizeTitle, readTitleState); ParsedSessionIndex.titles; SessionCatalogRow.title and titleSource (user > ai > derived). host.models.utilityFor(providerId?) with adapter recommendUtilityModel. See docs/changes/2026-11-19-title-side-call.md."
  - id: "2026-11-19-session-lineage-backfill"
    type: feat
    status: landed
    detail: "Additive. Sidecar lineage lines (kind lineage, v 1; IndexLineageRecord, isIndexLineageRecord) merged by parseSessionIndexText only when the index line has no leadSid; ParsedSessionIndex.lineages; IndexRecord.lineageSource. New backfillLineage({dir, dryRun, since}) on ./host/session-index: links old sub-agent sessions to their lead from the lead transcript spawn text or the attach ppid (one match only). SessionCatalogRow.lineageSource and forkOf (meta parentSid); optional SessionCatalogIo.readHead. See docs/changes/2026-11-19-session-catalog.md (addendum)."
  - id: "2026-11-19-session-catalog"
    type: feat
    status: landed
    detail: "Additive. New session catalog in ./host/session-index: listSessions(opts) gives one page of rows (rows, total, hiddenCount, unknownCount) with sub-agent children under their lead, and filters since, cwd, model and query (the query matches sid, cwd, model, and the title only when the row has a summary line). New sidecar index-meta.jsonl (indexMetaFilePath): summary lines (kind summary, v 3, INDEX_SUMMARY_VERSION = 3) and tombstone lines (kind tombstone, optional indexBytes cut). index.jsonl is now append-only: cleanup of an empty session appends a tombstone to the sidecar and no longer rewrites the index with O_TRUNC (that rewrite lost lines of other processes). New readers readParsedSessionIndex(dir?) and an optional 2nd argument of parseSessionIndexText(text, metaText). New lineage fields on index lines (leadSid, agentId, role; isPinnedSubagentSid). Status rules (detachStatus, STOP_SIGNAL_EXIT_CODES): exit 0, 129, 130 and 143 are done; an error detach and other non-zero exits are failed. bashChildEnv drops the 8 sub-agent identity keys (SUBAGENT_IDENTITY_ENV_KEYS) and keeps the config keys. Old builds still rewrite index.jsonl in cleanup; do not mix old and new builds on one store. See docs/changes/2026-11-19-session-catalog.md."
  - id: "2026-11-19-request-inspector"
    type: refactor
    status: landed
    detail: "BREAKING. The transport no longer formats the --debug request dump. It publishes a typed llm.requestWillSend event (RequestWillSendEvent: sessionId, ts, a redacted RequestSnapshot, and the request's diagnostics handle) on a request inspector channel: SendOptions.requestInspector, else processRequestInspector(). New subpath ./host/request-inspector (REQUEST_WILL_SEND, REQUEST_INSPECTOR_SOURCE, createRequestInspector, processRequestInspector and the types). Zero cost: with no subscriber the send path does one hasSubscribers() check and builds nothing. Core no longer reads DEBUG or VERBOSE for the dump. Removed: src/llm/transport/debug.ts (requestDumpRows, requestDumpLines, debugRequestOptions, isDebug, isVerbose), the private src/utils/truncate-hint.ts, and the type RequestDumpRowData from ./host/diagnostics. The CLI owns the text and the TUI view now and re-emits the same transport.request-dump rows with --debug. See docs/changes/2026-11-19-request-inspector.md."
  - id: "2026-11-18-cache-anchor-default-on"
    type: feat
    status: landed
    detail: "The prompt-cache anchor marker (cacheAnchor) is now ON by default. resolveCacheAnchor returns enabled true from the default layer, and createCacheSendState treats an absent cacheAnchor as ON. Only an explicit false turns it off: config \"cacheAnchor\": false, MINIMAL_AGENT_CACHE_ANCHOR=0, or --no-cache-anchor. thinkingHistory is unchanged and stays strip by default."
  - id: "2026-11-18-ma02-transcript-line"
    type: fix
    status: landed
    detail: "The MA-02 instruction line (ma-base-prompt-plugin, plugins repo) no longer says that every session has a transcript file at <agentHome>/sessions/<sid>.jsonl. A host can keep a session in memory only (the web host without MA_WEB_PERSIST_DIR), and the model then looked for a file that never exists (owner's capture, 11-18). The line now names the file only when the host saves it, says that some hosts keep it in memory, and points at SessionInfo for the id. Only the system-prompt byte fixtures change; no request or event shape changes."
  - id: "2026-11-18-session-plugin-scope"
    type: fix
    status: landed
    detail: "A host with many sessions in one process (the web host) gives each session its own plugin scope: openSession({ pluginScope: { version } }). Each run of that session runs in an AsyncLocalStorage session scope (infra/session-scope.ts). In it, a plugin tool dispatch gives ctx.agent, ctx.env MINIMAL_AGENT_*, queryModelInfo, recommendSubagentModels, queryTarget and host.sessionInfo.tokens of THIS session from its live AgentCore; event and hook handlers get its agent; addSessionUsage also folds into the session's own SessionTokenCounter; net-dbg records into a folder named by the session id; the transport sends the session id as the provider conversation id. Why: in the web host SessionInfo and ModelInfo reported the boot default model (deepseek-v4.1-flash / opencode-zen) in a cursor session, the process sid or 'unknown', and the usage of every session together, and two sessions shared one net-dbg folder (owner, 11-18). A session without pluginScope (the CLI) changes nothing: the loader values and the process counters stay as before."
  - id: "2026-11-18-prompt-cache-anchor-append-only"
    type: feat
    status: landed
    detail: "Prompt-cache fix, behind flags that are OFF by default, so request bodies stay byte-identical to before. (1) Anchor: a second rolling cache_control marker on the message before the latest assistant turn (MINIMAL_AGENT_CACHE_ANCHOR, --cache-anchor, config cacheAnchor). (2) Cap: at most 4 cache_control markers in the final Anthropic body; the anchor is dropped first, the tail never. No effect today (the maximum is 3+1). (3) Append-only thinking for keep-all Anthropic models (MINIMAL_AGENT_THINKING_HISTORY=keep, --thinking-history keep, config thinkingHistory); the default stays strip. (4) Recovery: a 400 about modified thinking or its signature retries the same turn once with strip, and latches strip for the session. Why: stripStaleThinking removed thinking from older assistant messages on every request, so the previous request's prefix never matched and a long tool loop read 0 cached tokens (about 2.1M tokens written in 11 requests in one session). Live A/B on Haiku 5.5: keep + anchor is 40-44% of today's cost with 0 cache misses and 0 400s. Open: sub-agent flag inheritance, the strip-mode gap, keep plus compaction, and a large-body live gate before keep can be the default."
  - id: "2026-11-18-tool-result-text-rendered-by-core"
    type: feat
    status: landed
    detail: "Erratum E8, owner rule 5. The stage contract (experimental) changes: for a registered kind core now renders the text of a plugin annotation from kind, attrs and body, and overwrites the text that the plugin gave. The body is neutralized first with the codec of the sideband registry. A render failure drops that one annotation with the diagnostic tool-result-chain.sideband-render-failed (cause throw, non-string or no-codec); the rest of the stage result stays. The caps count the rendered text. A body field above 2048 bytes drops the stage result (reason size). The tool round gets the codec through a new optional ToolRoundContext.sideband that the executor adapter builds from the sideband registry (createTextRenderer). The stage context stays {signal}. No model-byte change for existing plugins: none returns annotations today."
  - id: "2026-11-18-resume-waits-for-user"
    type: fix
    status: landed
    detail: "A resumed session never continues an unfinished turn by itself. noteSessionResumed() (the /continue command) now continues a turn that a crash, a kill or a pause left unfinished (a round checkpoint with round > 0), at its next round, the same as run(_, { resume: true }): no new user turn and no resumed marker. With no unfinished turn it keeps the resumed-marker turn. A new message instead starts a new turn at round 1, and that turn clears the checkpoint when it settles. The lastTurnRoundCheckpoint doc says a host must wait for the user. The CLI part (cli fix/resume-waits-for-user) removes the automatic continue before the REPL mounts and from --prompt runs, and shows a /continue hint"
  - id: "2026-11-18-second-clamp-grown-blob"
    type: feat
    status: landed
    detail: "Milestone M3c, step C. When a pre-outcome or post-blob stage grows the text and the second clamp cuts it, core now writes the grown text (the body before the cut, with no footer and no notice) to <toolUseId>_grown.raw in the blob store, and the raw-output annotation points to it. An existing raw-output annotation of the first blob is replaced in place; if there is none, it is added right after output-truncated. The output-preview path and the rawPath of the session record also point to the grown file. The first blob file is not changed. The same guards as the first blob apply: no store, a skip-list tool, an aborted call, a text under the minimum, or a failed write keep the old behavior (cut text and notice, no blob). No stage means no change; the 51 request goldens do not change. No plugin in the repos declares stages, so no live path reaches this today. The blob id is `<id>_grown` (an underscore, not a dot), so the host capability blobs:read lists it and can read it (its id rule is ^[A-Za-z0-9_-]+$); a test checks that a listed id is readable. Known limits: (1) the outcome event that the host already got keeps the old truncInfo; (2) with a very small maxBlobsPerSession (1) the grown write evicts the first blob of the same call, but the raw-output footer and the session record cite the grown file, so no cited path is lost; (3) the session blob count (countBlobs in sessions-read.ts) counts every .raw file, so it rises by one for each call with a grown blob; (4) the persisted record keeps its existing optional fields rawPath, rawBytes and rawSha256 and only their values change (they point to the grown file); no field is added, and an older build reads the same fields; (5) after a chain phase the tool_result is_error is the stage outcome value (false), and with no stage it stays undefined when the tool gives none (lead decision Q5); nothing in the repos compares it with === false."
  - id: "2026-11-18-tool-outcome-readers"
    type: feat
    status: landed
    detail: "Milestone M3 (core part). Additive. The tool_result event of the SDK (ToolResultEvent) and the wire event carry two optional metadata fields: data (the structured data of the tool outcome) and annotations (each one has the kind and the attrs only, never offsets or text). A key is absent when there is nothing to report, so an existing event snapshot and a consumer that ignores the new keys do not change; the stream-json tool_result line carries them when present (for example output-preview with shown, total and tool). New leaf export viewPersistedOutcome and the type OutcomeView in plugin-api (plugin-api/src/types/tool-outcome-view.ts): the guarded reader of a stored outcome. It checks the offsets against the content (D8 rule 1), never throws, and returns undefined when the offsets do not fit, for example after an attachment that a model cannot take became a placeholder text block; a reader then keeps its own text reading. ToolViewOutcome (the host view port) gets an optional outcome {bodyEnd, annotations: [{kind, attrs?, start, end}], data?}, built from finalizeOutcome in the tool round and omitted when the final text differs from the joined outcome. The model-facing bytes do not change (the request goldens are unchanged). The tool-outcome host golden (src/agent/tool-outcome.golden.json) gained the new keys: the model part is equal, and the events differ only by the added outcome blocks and one annotations key on the stream-json route line"
  - id: "2026-11-18-tool-output-clamp-surrogate"
    type: fix
    status: landed
    detail: "Milestone M3c, core part (steps 4a and 4b). The per-line clamp (8192 UTF-16 units) no longer splits a surrogate pair. When the high unit is the last kept unit and the low unit follows, the kept text has one unit less (maxChars - 1), and the marker \"...(+Nch)\" shows the real number of removed units. Every other line is byte-equal to before (lone surrogates, a pair that ends at the cap, ASCII). A fuzz test against the old function (8000 seeded cases, 768 split cases) proves it. No request golden holds a per-line marker, so no golden changes. The clamp facts now include totalLinesKnown (true when the caller gave the total lines, false when core measured them). The notice renderer sends cutMidLine, longLines, lineCharCap, lastLinePartial, nextOffset and totalLinesKnown to the text kind as optional facts. An older text plugin ignores them, so the notice bytes do not change. The output-truncated annotation attrs carry totalLinesKnown. Known issue K1 (not changed): in the Read notice, shown bytes count the numbered text and total bytes count the raw file."
  - id: "2026-11-18-read-truncation-notice-text"
    type: fix
    status: landed
    detail: "Milestone M3c, step 4c (text part, in the plugin ma-core-tools-plugin; core changes only 2 test pins). The Read truncation notice text changes in 3 cases. A: only the per-line clamp cut text (every line is shown, no byte cut inside a line): the notice says that all lines are shown, how many long lines the harness cut and at about how many characters, and sends the model to Grep or Bash with cut -c (no offset hint; the old text pointed at an offset past the end). B: the byte cut is inside a line: the hint says that the line is partial and gives the new offset, which shows that line again from its start. Unknown total (totalLinesKnown false): no offset hint and no line count. Order of the checks: unknown total, A, B, else the old text. A normal byte cut at a line end keeps the old text byte for byte. Other tools keep their text. An old core that does not send the new facts keeps the old text for every case. Two new request goldens (read-truncated-long-lines, read-truncated-partial-line); no existing golden changes. The 2 core test pins of the 73/73 case now hold the case A text. The real Read tool always sets the total lines, so unknown total cannot happen with the real Read tool (tested on the provider with facts only). Known issue K1 (not changed, M3e): the units of shown bytes (numbered text) and total bytes (raw file) in the notice differ."
  - id: "2026-11-17-tool-outcome-persisted"
    type: feat
    status: landed
    detail: "Milestone M2. A tool_result session record can carry an optional outcome (SPEC D8): {v: 1, bodyEnd, annotations: [{kind, attrs?, start, end}], data?, schema?}. It holds offsets into the model text and no text of its own. The tool round builds it with attachPersistedOutcome and passes it as the 4th argument of SessionStore.appendToolResult. The converter uses the one join of finalizeOutcome and writes no record when its text differs from the block text. Plugin spans use the same caps at write and at restore (8 spans per outcome, 2048 bytes per text, 8192 bytes per outcome with attrs, 16 attrs, 256 bytes per attr string); a core span text above 4096 bytes drops the record; data above 16000 UTF-8 bytes is dropped with one diagnostic. Restore never throws on bad stored data: it checks the record against the restored text and drops a bad record or span with a diagnostic. A record written before M2 loads as before. The SDK path (runToolCalls) checks the outcome again against the final result content, so a host wrapper that changes the content gets no outcome. The plugin id core is reserved: a plugin package with that id is skipped with a diagnostic, and the registry refuses a plugin sideband kind with a core kind name (rule core-kind). Wire encoders send the model text only: block.outcome and block.sideband never reach a request (plugin-api/src/llm canonical messages, openai-chat, anthropic-request). The record has no owner field (the owner follows from the kind). Known limits: one over-cap diagnostics span drops the whole record (W3: drop only that span); the persisted outcome is checked 3 times on the CLI path (attach, runToolCalls, persistence), each check capped by the same limits"
  - id: "2026-11-17-tool-outcome-stages"
    type: feat
    status: landed
    detail: "Milestone M1 (core part). BREAKING for tool-result transform stages (EXPERIMENTAL API; no plugin in minimal-agent-plugins declares toolResultTransforms). A stage now gets and returns a ToolOutcome {body, annotations, ...}, not the flat fields. TOOL_OUTCOME_FIELD_TABLE sets the type check, the merge and the read-only fields. A missing key keeps the input value, and the same value is not a change. A wrong type (reason shape) or a change to a read-only field (reason field-readonly) drops the whole stage result. Owner rules (reason owner): a stage cannot remove, change, reorder or forge an annotation of another owner, or add a core kind. The plugin id core is reserved: a stage with the plugin id core, an empty id, or an id that breaks the plugin manifest id rule (ID_RE) never runs (so an id such as beh_one runs, and core\\u200b does not). Plugin annotation limits: join is only \"\\n\\n\", \"\\n\" or \"\"; attrs are strings, finite numbers or booleans (NaN and Infinity give shape), and attr keys follow the sideband name rule; 8 annotations per outcome for all plugins together, 2048 bytes per text, 8192 bytes per outcome with attrs, 16 attrs, 256 bytes per attr string (reason shape or size). An annotation with an unknown or unregistered kind is dropped alone, and the rest of the stage result applies (at most one tool-result-chain.sideband-dropped diagnostic per stage call). New root export CORE_ANNOTATION_KINDS. New pure joinOutcome/finalizeOutcome (one join rule for core and persistence). The truncation clamp now returns typed facts (kept, notice, info, facts) inside core; the exported truncation API and the notice bytes do not change. The tool round builds a ToolOutcome on every path and the block text is finalize(outcome); the temporary glue adapter is removed (M1 part U4). The model-facing bytes do not change (51 request goldens equal; 6004-case fuzz probe of the clamp, 0 differences)"
  - id: "2026-11-17-tool-outcome-round"
    type: feat
    status: landed
    detail: "Milestone M1 (part U4). A second clamp runs after the pre-outcome phase when a stage makes the body text longer than the limit; the output-truncated annotation is replaced in place or added first. The text above the limit is not saved in a blob (follow-up). The mode stamp comes from ModeManager.activeStampFacts() (one clock read for the facts and the text). ToolFeedbackTracker has a new read-only streakThreshold getter. The model-facing bytes do not change (51 request goldens equal; U3 shadow parity 51/51, 0 mismatch)."
  - id: "2026-11-17-target-switch-anytime"
    type: feat
    status: landed
    detail: "BREAKING for hosts that relied on the old contract. Each change of the live target (switchTarget, setModel, setEffort) now ends a retry or quota wait with no turn abort, builds the system prompt again, and discards the thinking from before the change. New session record target_switch. See the Added entry."
  - id: "2026-11-17-tool-result-chain-active"
    type: feat
    status: landed
    detail: "Milestone M0. The tool-result transform chain is now active in production. The loader collects toolResultTransforms from the manifests. It builds the sideband registry from the sideband kinds and sidebandCodec. It validates the chain at load. The tool round runs the 5 phases in this order: clamp, pre-outcome, post-blob, final, stamp. Each stage fails open: it gets a frozen copy, and a throw, a timeout or a bad result keeps the input of the stage. Each stage has a time limit of 2000 ms. A manifest or decl timeoutMs can lower it. The stage gets the turn abort signal in a second ctx argument. The live history keeps block.sideband. Encoders never send it. The model-facing bytes do not change (the request goldens are unchanged). The API is EXPERIMENTAL: the stage shape changes in the next release, when ToolOutcome (body, annotations) replaces the flat fields"
  - id: "2026-11-16-compact-errors-typed"
    type: refactor
    status: landed
    detail: "BREAKING (core-prompts decouple 15e.3, rows c3..c10). Core holds no compaction error or fallback text. New CoreErrors in ./errors (message \"\", facts only): CompactBusyError (a compaction of the same history is in progress; was Error \"compact aborted: compact already in progress\"), CompactRaceError (history changed during the compaction), CompactModeUnsupportedError {mode: fork} (was Error \"compact fork: ...\"), CompactSendPolicyError {errorName} (the message.willSend port threw; was Error \"send policy hook threw <name>\"), CompactSummaryStreamError {retryable, category?, upstreamType?, detail?, status?: 401} with the stream cause (was Error \"local summary stream error (retryable=...)\"). ./host/compact-contract: CompactStats.remoteError and summaryError are now CompactFailure {code: send_denied | remote_unavailable | unknown_model | empty_summary | request_failed, reason?, model?, error? (CoreErrorJson), detail?} (were strings). parseCompactArgs returns error: CompactArgsError {code: duplicate_mode | unknown_argument | unknown_mode | bad_tail, token, value?} (was a string); new exported types CompactFailure, CompactArgsError, ParsedCompactArgs. Session notes from runCompact are key=value log lines built from the facts (for example \"compact: remote fallback=local code=remote_unavailable\", \"compact: summary fallback=stub code=send_denied reason=...\"). The fallback, retry (retryable flag), 401 recovery and throw paths take the same decisions as before. CompactSummaryStreamError.status is 401 when the stream cause is a 401 by is401 (status/opts.status 401 or AuthError) or its message names HTTP 401 (the old message test, now a superset). Two visible changes: (a) the CLI /compact footer (\"remote unavailable: ...\" / \"summary failed: ...\") now shows for a CoreError cause; the old code stored err.message, which is \"\" for a CoreError, so the footer was skipped. (b) classifyError tags a connection-level cause (for example socket hang up, ECONNRESET) as network_error in place on the error object, so a request_failed CompactFailure.error can carry fields.streamErrorType \"network_error\", and the session note shows it in its error= JSON. The local-stub stats note nests the failure as remoteError.code=... / summaryError.code=... (for example \"compact: local reason=manual messages 4->2 summaryError.code=unknown_model model=...\"). compact.pending_failed errorKind is now the kind (for example CompactModeUnsupportedError, was Error). Hosts render the kinds and codes (CLI core-text.ts: coreCompactErrorRenderer, compactFailureText, compactArgsErrorText; the /compact argv texts keep their old bytes)"
  - id: "2026-11-16-lifecycle-denied-error"
    type: refactor
    status: landed
    detail: "BREAKING (core-prompts decouple 15e.2, Q6, spec R-ERR-CLS-9). Core holds no default lifecycle deny text. New LifecycleDeniedError (./errors), a CoreError with fields hook (turn.willStart | message.willSend | tool.willInvoke | tool.didBatch | compact.willRun | subagent.willSpawn), reason? (the plugin reason, absent when empty), pluginId?, tool?, failure? ({label?, detail} of a failed failClosed listener) and additionalContext. It replaces LifecycleSendDeniedError (removed from src/sdk/with-lifecycle-send.ts): a message.willSend deny now throws LifecycleDeniedError, a compact.willRun deny throws it (was a plain Error with the reason as message), and a tool.didBatch deny emits an error event with error {kind, fields} and message \"\". ./sdk/ports and ./sdk/lifecycle: the chainResultToDecision default deny reason is now \"\" (was \"Blocked by lifecycle policy hook.\"); PolicyDecision deny/ask get optional pluginId and failure facts (type DenyFailure); ./sdk/lifecycle has the new deniedError(hook, decision). The adapter default texts (Turn/Send/Compact/Sub-agent spawn blocked by lifecycle policy hook., Agentic loop stopped by tool.didBatch hook., The approval hook failed (...)) and the HookBus failClosed reason (Denied: approval hook ... failed (...)) are removed: ChainEmitResult keeps failed and failure, reason is absent. The deny is decided by the decision action, never by reason text. Hosts render the kind (CLI core-text.ts, web chat-stream adapter). Every error event for a CoreError (this deny, CompactNoProviderError, the auth kinds) has message \"\" and carries error {kind, fields}: a consumer of event.message must read event.error (ma-acp-plugin and ma-sub-agents-plugin do). The tool.didBatch turnEnd error is the reason, else \"tool.didBatch\". The api.recovery-failed diagnostic shows a CoreError as its kind and JSON fields (recoveryErrorText in src/llm/transport/retry.ts), not only the class name"
  - id: "2026-11-16-schema-errors-structured"
    type: refactor
    status: landed
    detail: "BREAKING (core-prompts decouple 15e.1b, Q8). ./sdk/output-schema: validateJsonAnswer is removed (no caller; the CLI has its own check in src/oneshot/json-schema-check.ts). validateAgainstSchema now returns structured errors: ValidationResult.errors is SchemaError[] ({path, rule: enum | type | required | additional, key?, expected?, got?}), not message strings. Core holds no validator prose. tool_result.invalid_input facts are now tool, count and flat indexed per-error facts path.i, rule.i, key.i, expected.i (type tokens joined with ,), got.i (was tool, detail). ma-turn-recovery-plugin rebuilds the same text, so request bytes do not change. parseSchemaFile is unchanged"
  - id: "2026-11-15-network-observe-capability"
    type: feat
    status: landed
    detail: "New capability token network:observe. A plugin that declares it gets ctx.host.network.observe(observer), which returns a stop function. The observer (NetworkWireObserver in ./plugin-api/net/types: onRequest, onResponse, onChunk, onEnd, onError) sees the raw traffic of the host network client for every provider, before any adapter parses the response. It cannot change traffic: the request and response are frozen copies and each chunk is a private copy. It cannot break a request: a callback that throws emits one network.wire-observer warn and the request continues. It sees what net-dbg records, no more: redactHeaders and redactBody apply, and a request with capture.responseBody false sends no chunks. New NetworkClient.addObserver(observer) returns a remove function and appends after the built-in observers, so net-dbg records a chunk first. The observer list is a copy-on-write holder shared with withRequestDiagnostics views. New src/network/wire-observer.ts (createWireObserver, createNetworkObserveApi), exported from ./host/network. BuildHostOptions takes networkClient and pluginName. captureRequestBody is exported from src/network/net-dbg-observer.ts"
  - id: "2026-11-12-embedded-plugin-source"
    type: feat
    status: landed
    detail: "New src/plugins/source.ts: PluginPackage (name, dir, root, kind disk|embedded, resolve, readText, importModule, hasFile, execPath) with a disk implementation that keeps the old existsSync/readFileSync/import(abs) behavior, and an embedded implementation over a registered EmbeddedPluginTable ({ buildId, packages: { <dir name>: { texts, modules, files } } }, keys normalized by normalizePackagePath). New public subpath ./host-kit/embedded-plugins: registerEmbeddedPlugins(table, { cacheRoot? }), clearEmbeddedPlugins, hasEmbeddedPlugins, embeddedPluginPackages, pluginPackageFor, materializeEmbedded(pkg, rel, { mode? }) (readFileSync + tmp write + chmod + rename into <agentHome>/cache/embedded/<buildId>/<pkg>/<rel>, mode 0755, reused when size and mode match), pruneEmbeddedCache, findEmbeddedScript(<manifest id>/<name>). The registered table is the lowest-precedence source (after every disk root of the embedded tier), so project and user copies of an id win. Discovery, the catalog, the CLI command loader, provider discovery (registerDiscoveredProviders adds embedded providers after every root, new discoverEmbeddedProviderPlugins) and every loader stage (tools, events, hooks, commands, setup, fragments, host modes, replay renderers, turn attachments, error renderers, promptTemplate) read plugin files through PluginPackage. An embedded package's ctx.packageDir is its real cache dir. Manifest: new optional scripts map (name to relative path, name forms a valid self-spawn id with the manifest id), exposed as ManifestFile.scripts"
  - id: "2026-11-12-self-spawn"
    type: feat
    status: landed
    detail: "New ./plugin-api/utils/self-spawn: selfSpawn() returns { agent(), script(id, devPath), childEnv(env?) }, plus isStandaloneExecutable, childEnv, isValidScriptId, assertScriptId, SCRIPT_ID_RE, BUN_BE_BUN_ENV, AGENT_BIN_ENV, RUN_SCRIPT_ARG and SelfSpawnOptions (argv, execPath, standalone, env seams). From source agent() is [execPath, argv[1]] and script() is [execPath, devPath]. In a compiled binary agent() is [execPath] and script() is [execPath, __run, id]. MINIMAL_AGENT_BIN (split on whitespace) overrides agent() in both modes. A script id is <plugin-id>/<name>, each part [a-z0-9][a-z0-9_-]*. A bad id or a relative devPath throws. childEnv copies env and drops BUN_BE_BUN and undefined values. isStandaloneExecutable moved here, src/plugins/loader/host-core-resolver.ts re-exports it. BUN_BE_BUN no longer reaches a user command: the Bash tool env, buildHandlerEnv (ctx.env of every plugin handler), and the tool, event and prompt-fragment subprocess spawns all pass through childEnv"
  - id: "2026-11-11-retry-boundary-event"
    type: feat
    status: landed
    detail: "S14.4. New AgentEvent retry-boundary { type, id, attempt } (./sdk/events). It marks the start of a retry after streamed text. id is the text block id of the turn (for example 1:text). attempt is the attempt that starts next. It is opt-in with the run option emitDeltas, like text_delta. It is not in the stream-json kinds: the CLI writes a text_delta line for it. Core holds no marker text any more: retryStallMarker is removed from core and from withRetry, and AgentCore.run no longer yields the marker string. A host renders the boundary itself (the CLI prints the same bytes as before in the REPL, the open-responses stream and stream-json). Three accepted behavior changes: (a) a run without emitDeltas (print mode) shows no marker after a retry. (b) finalText and the --output-schema check input hold no marker. (c) the llm.complete result of the plugin host factory holds no marker"
  - id: "2026-11-11-per-run-output-schema-temperature"
    type: feat
    status: landed
    detail: "AgentCore.run takes per-run outputSchema, temperature and outputStrict. New one-shot setters for the next run: setNextRunOutputSchema, setNextRunTemperature, setNextRunOutputStrict. New setOutputStrict sets the session value. A per-run value lives for that run only. The temperature goes on a request only when the model registry entry accepts it. Else the run sends none and emits one agent.temperature-ignored warn. strict goes into outputConfig.format only with a schema. A model with structuredOutputs false gets one llm.strict-unsupported warn per run. The run never fails for either. ./host-kit/build-agent-core: buildAgentCore and openAgentCoreSession take outputStrict and appendSystemPrompt. The append text lands after the instructions and the plugin after-instructions text, and it is folded into systemHash, so a resume with other text shows drift. sendOptionsToCanonical sets outputFormat.name from the schema title (only [a-zA-Z0-9_-], max 64, default output) and passes strict. ./host/host-mode: HostSession.run takes HostRunOptions (outputSchema, temperature, outputStrict). HostRuntime.openSession takes HostOpenSessionOptions with systemPrompt { mode: append | override, text }. New modules src/sdk/run-temperature.ts (resolveMaxOutputTokens moved there) and src/sdk/run-output-strict.ts"
  - id: "2026-11-11-provider-structured-output-format"
    type: fix
    status: landed
    detail: "./plugin-api/llm: CanonicalRequest gets purpose?: title, the explicit marker of the internal title probe. Anthropic classifyRequest returns title only for that marker. Before, every json_schema request with no tools counted as a title probe, so a user schema run lost the default effort. output_config.format is now exactly { type: json_schema, schema } (no name, no strict). A tool with strict: true sends strict: true. OpenAI Chat: json_schema.name keeps only [a-zA-Z0-9_-], max 64 chars, default output (was response). strict: true goes on the wire only when the request asks for it and the model has structuredOutputs. New exports sanitizeSchemaName and wantsStrictSchema"
  - id: "2026-11-11-send-request-view"
    type: feat
    status: landed
    detail: "message.willSend: SendSnapshot (./sdk/lifecycle) gets two optional fields. request is a read-only SendRequestView of requestType, tools, maxTokens, thinking, outputConfig and temperature. compact is true on a compaction send. A listener can read them (for example a dry-run dump). Changes to them are ignored: only messages and system stay rewritable. New export requestView(opts) in src/sdk/with-lifecycle-send.ts. Plugin host: ModelsReadApi gets findForProvider(idOrAlias, providerId), a provider-scoped lookup with no cross-provider fallback (find stays last-write-wins)"
  - id: "2026-11-11-plugin-prompt-suppression"
    type: feat
    status: landed
    detail: "Per-plugin prompt-text suppression. New public subpath ./host/plugin-prompt-resolution (resolvePluginPromptSuppression, isPluginPromptSuppressed, NO_PLUGIN_PROMPT_SUPPRESSION, PluginPromptSuppression, PluginPromptsConfigValue). PluginLoader.load and bootHost (./host-kit/host-boot) take a new pluginPrompts option. A suppressed plugin still loads, advertises its tools and runs its prompt fragments. Only its text (PROMPT.md body, sessionContext and afterInstructions fragments) is dropped. bootHost resolves the config, then MINIMAL_AGENT_PLUGIN_PROMPTS. An explicit pluginPrompts wins. ./host/config: new UserConfig.plugins.prompts (false, true, or { all, keep, suppress }) and loadPluginPromptsConfig(). The plugin id prompts is reserved: parseManifest throws the new ReservedPluginIdError (RESERVED_PLUGIN_IDS), discovery rethrows it, and the load fails. See docs/plugin-prompt-architecture.md"
  - id: "2026-11-11-presentation-subpaths-leave-core"
    type: refactor
    status: landed
    detail: "BREAKING (S29, S41 follow-up). Terminal presentation left core; the CLI owns it with the same API. Removed subpaths: ./host/tool-time (fmtToolTime, ToolTimeTracker; CLI src/ui/tool-transcript/tool-time.ts), ./host/quota-summary (formatQuotaWindows; CLI src/ui/chrome/quota-summary.ts), ./host/queue-restore (formatRestoredMessages; CLI src/editor/queue-restore.ts), ./host/truncate-hint (truncHint; CLI src/ui/style/truncate-hint.ts, clampWithHint stays private in core for the debug dump). ./host/session-artifacts loses formatSessionArtifacts (CLI src/commands/session-artifacts-format.ts), inspectSessionArtifacts stays. ./host/config: UserConfig drops the terminal keys spinner, formatter, formatterArgs, header, autoAsk, skipQuota, nerdGlyphCells, scrollback and the plugin key statusBar. loadUserConfig ignores them like any unknown key, and SubmittedAtStyle and normalizeSubmittedAtStyle are removed. The CLI reads those keys from the same file (src/config/terminal-config.ts); the quota-status plugin already read statusBar itself. ./host-kit/auto-plugins: bootstrapUserPlugins drops the styles, showSpinner, and spinnerFactory options and the BootstrapSpinner types; the result label is plain text. QuotaWindow and QuotaSnapshot stay in ./plugin-api/llm/provider-plugin. ./host/paste-intercept stays (media ingestion, not rendering). New public-api.test.ts guard: no terminal presentation subpath (tool-time, quota-summary, queue-restore, truncate-hint, ansi, palette, unified-diff) may come back"
  - id: "2026-11-02-version-static-import"
    type: feat
    status: landed
    detail: "AGENT_VERSION (./host/build-info) comes from a static JSON import of package.json, not a file read at module load. A bun build --compile binary reports the same version as a run from source. A missing package.json is now a build error, not a 0.0.0 fallback. New export manifestVersion(manifest)"
  - id: "2026-11-02-embedded-core-prompts"
    type: feat
    status: landed
    detail: "Core prompt .md files are imported as text in src/prompts/embedded.ts. loadPromptText serves core prompt paths (the source dir, or /$bunfs/prompts/<key> in a compiled binary) from that map, so a bun build --compile binary needs no src/prompts on disk. Plugin prompt paths still read from disk. A new core prompt file needs an entry in embedded.ts. A test in prompts.test.ts fails when the map and the files differ"
  - id: "2026-11-02-host-core-static-module-map"
    type: feat
    status: landed
    detail: "The host-core resolver serves each public subpath from src/plugins/loader/host-core-modules.ts, a generated map with one static require() per exports entry. It resolves no export by package name at run time, so it works inside a bun build --compile binary, and the bundler embeds every public module for plugins on disk. New script: bun run gen:host-core-modules (--check to verify). A test in host-core-resolver.test.ts fails when the map and the exports map differ"
  - id: "2026-11-02-fetch-account-plan"
    type: feat
    status: landed
    detail: "New optional ProviderPlugin.fetchAccountPlan(auth, ctx?) hook (./plugin-api/llm/provider-plugin). It reads the plan, seat, role, and usage windows of one stored credential from the provider's account endpoints and spends no model quota. It resolves null for an auth kind the provider cannot inspect. New contract types AccountPlanInfo and AccountPlanContext, also re-exported from ./host/provider-plugin"
  - id: "2026-11-01-host-boot-credential-name"
    type: feat
    status: landed
    detail: "./host-kit/host-boot: BootedHost.resolveAuth(modelId, providerId?, credentialName?) takes an optional stored credential name and passes it to resolveStartupAuth. New BootedHost.listCredentials() lists the stored credentials by provider (one entry per credential). CredentialedProvider is re-exported from ./host-kit/host-boot. The no-credentials error and storedProvidersHint name each provider once"
  - id: "2026-11-01-s24-loops-move"
    type: refactor
    status: landed
    detail: "S24 file moves, no behavior change. executeToolRound moved from src/agent/tool-round.ts to src/loops/tool-round.ts. The tool executor adapter (src/adapters/tool-executor-adapter.ts) and the build step (src/adapters/build-agent-core.ts) are now one file, src/loops/assemble.ts. The output-preview tag and hint text moved from src/tools/PROMPTS.ts to src/prompts/runtime/output-preview*.tmpl.md. Public subpath names and their export names do not change (./host-kit/build-agent-core, ./host-kit/tool-executor-adapter). Model and JSON-route bytes do not change"
  - id: "2026-11-01-s24-s29-tool-view-events"
    type: refactor
    status: landed
    detail: "BREAKING (S24, S29): the tool round builds no transcript rows and reads no terminal size. New ToolViewPort (toolView on ToolExecutorAdapterDeps and BuildAgentCoreDeps) gets plain events: refused, input_error, mode, started, plugin_result, output, executed, outcome. Removed: ToolTranscriptFormatter, PLAIN_TOOL_TRANSCRIPT, the CodeHighlighter types, writeTranscript, transcriptFormatter, codeHighlighter, toolTimeTracker, and presentation from the adapter and buildAgentCore deps, ToolRegistryAdapter.presentation(), ToolExecResult.display, plainDiffDisplay, DerivedDisplay. ToolEnvValues is now { env } (the host picks COLUMNS/LINES). New tool_result records carry no display fields. Old records restore unchanged. Model and JSON-route bytes do not change (tool-outcome-golden.test.ts)"
  - id: "2026-11-01-ask-deadline-denies"
    type: fix
    status: landed
    detail: "Decision 34. In askUserFallback \"registry\" mode, an ask with no isDefault option no longer cancels the send on its deadline (before, the turn stopped). PendingAskRegistry now rejects that ask with the new AskDeniedError (src/sdk/preflight-ask.ts). The preflight step then denies the issue exactly as in \"none\" mode: an ask_denied notice, a preflight.ask-denied diag event, the request goes out unchanged, and the turn continues. The issue code is not asked again in that turn. An explicit session.answer(id, null) still cancels that send. Tests: core tests now find the plugins repo through one helper (src/test-utils/sibling-repo.ts): MA_PLUGINS_DIR, then ../plugins, then ../minimal-agent-plugins. Without it, the tests that need it skip and the helper prints one reason line. MA_REQUIRE_PLUGINS=1 makes a missing repo or plugin fail. Core CI clones the plugins repo to ../plugins when the PLUGINS_DEPLOY_KEY secret is set, and then sets MA_REQUIRE_PLUGINS=1"
  - id: "2026-11-01-plan-oauth-leaves-core"
    type: refactor
    status: landed
    detail: "BREAKING (decision 39). Core is provider-neutral: the plan OAuth client left src/auth/auth.ts. ./host/auth now exports only the AuthResult, TokenAuthResult, and ProviderNativeAuthResult types and legacyAuthToProviderAuth. Removed from ./host/auth: ANTHROPIC_PLAN_OAUTH, getAuth, GetAuthDeps, readCredentials, writeCredentials, clearCredentials, refreshAccessToken, getOauthRefreshConfig, OAuthRefreshConfig, TokenRefreshResult, CredentialsData, credentialsToSecrets, secretsToCredentials. The provider plugin owns the endpoints, the client id, the token exchange, and the refresh through the existing ProviderPlugin.oauthLogin contract (serviceId, readAuth, refreshCredential). It uses the same store key, so stored credentials load with no change. Hosts resolve auth with ./host/provider-auth (resolveStartupAuth) or ./host/auth-strategies, and clear it with clearProviderCredentials or clearAllCredentials. The llm:complete host capability now resolves the credential of the model's own provider. Before, it always read the plan OAuth entry and failed when that entry was missing. The provider-token baseline is empty"
  - id: "2026-11-01-canonical-usage-input-excludes-cache"
    type: fix
    status: landed
    detail: "CanonicalUsage.inputTokens now has one documented meaning: uncached input only. cacheReadTokens and cacheCreationTokens are disjoint from it. Context-window used is the sum of the three. The OpenAI Chat translator (plugin-api/llm/openai-chat) copied prompt_tokens, which already includes cached_tokens. So used and cost counted cached tokens twice (prompt 1500 with 200 cached showed 1700). It now sets inputTokens to prompt_tokens minus cached_tokens. Anthropic input_tokens already excludes cache, so its mapping does not change. New docs section: provider-plugin-standards.md, Usage counters"
  - id: "2026-11-01-item-started-label-removed"
    type: refactor
    status: landed
    detail: "BREAKING (decision 38, S37). ItemStartedEvent loses the old label alias. Read toolName. In-process sinks and event-log readers no longer see label. The json and stream-json wire bytes do not change: serializeEvent and serializeStreamJsonLine add label back on a tool_use item_started, just before toolName, with the same value"
  - id: "2026-11-01-ask-user-no-wait"
    type: fix
    status: landed
    detail: "BREAKING (decisions 11, 34). Session askUserFallback now defaults to \"none\". With no ports.askUser and no per-run askUser, a preflight ask resolves at once: an ask_denied notice, a preflight.ask-denied diag event, and the request goes out unchanged. Before, the default \"registry\" waited for session.answer with no deadline, so a run with no person hung forever. \"registry\" now needs the new SessionOptions.askDeadlineMs, or openSession throws. On the deadline the ask resolves with its isDefault option, or null (a decline, which cancels that send) when it has none, plus a session.ask-deadline diag event. PendingAskRegistry takes a required { deadlineMs, onDeadline? } options object. A host that answers asks through session.answer must pass askUserFallback: \"registry\" and askDeadlineMs"
  - id: "2026-11-01-host-boot-loader-diagnostics-relay"
    type: fix
    status: landed
    detail: "S20 (WP-09d): bootHost no longer gives the plugin loader a fixed logger. Before, a plugin hook or event handler that threw during a session run went to host.diagnostics, not to the log of that session. Now the loader default logger reports through the diagnostics relay, as in the CLI: inside a run to the session of that run, outside a run to host.diagnostics (warning or worse, as plugin-warning). Every loader diagnostic also goes to the process bus. Routine loader notices (id shadow, manifest opt-out, platform gate) no longer appear in host.diagnostics"
  - id: "2026-11-01-s44-zero-baselines"
    type: refactor
    status: landed
    detail: "BREAKING (S44, S45, S2, WP-13). Removed exports: ./plugin-api/utils/file-lock, ./plugin-api/utils/bounded-drain, ./plugin-api/utils/platform (no consumer imports them; platform stays in the ./plugin-api root). Removed PluginLoaderOptions.handlerEnv (no host passes it, decision 33). New PluginLoaderOptions.handlerStdio: the host gives plugin handlers its streams. Core no longer hands process.stdin/stdout/stderr to handlers, so ToolHandlerContext.stdin/stdout/stderr, PromptFragmentContext.stderr, EventHandlerContext.stderr, and HookHandlerContext.stderr are optional. Removed the deprecated ModeProvider.promptPrefix. Deleted src/cache/cache.ts (CacheAnomalyDetector, terminal style codes, only tests used it, decision 14). New zero-baselines.test.ts (S44) and core-boundary-guard.test.ts (S2). The public-closure baseline keeps only term-width (ansi 1, the SGR reset) and the S2429 tool-executor-adapter row. The provider-token baseline keeps only auth/auth.ts and its test"
  - id: "2026-11-01-s41-terminal-helpers-leave-core"
    type: refactor
    status: landed
    detail: "BREAKING (S41): ./plugin-api/utils/ansi, ./plugin-api/utils/palette, and ./plugin-api/utils/unified-diff are removed (also from the ./plugin-api root). They live in minimal-agent-cli src/terminal-kit; plugin ui code gets them through ctx.tui.kit, headless code reads ./plugin-api/utils/style-slots. src/plugins/manifest-legacy.ts is deleted: parseManifest rejects a flat manifest (top-level tuis, hooks, liveAreaSlots, and so on) and a tool entry with icon, color, or headerKey, with a clear error. ManifestHandler loses icon, color, headerKey. Edit/Write display is the plain patch (plainDiffDisplay); new optional ToolTranscriptFormatter.renderUnifiedDiff colors it. formatQuotaWindows and bootstrapUserPlugins take an optional styles option (default plain). The public-closure scan counts ANSI_CODES references as ANSI (decision 27); the ansi.ts and palette.ts baseline entries are gone"
  - id: "2026-11-01-synthetic-tool-result-persisted"
    type: fix
    status: landed
    detail: "Decision 31 (WP-17c). A tool result that core makes itself, with no tool run (the note for a tool call a kill cut off, and the result of a call an abort skipped), is now written to the session log by hosts whose appendToolResult does nothing (the CLI). Before, the pair lived in memory only, so a second --resume dropped the cut-off tool_use. New optional port method SessionPersistence.appendSyntheticToolResult. SessionPersistenceAdapter implements it. Without it, core calls appendToolResult"
  - id: "2026-11-01-style-slots"
    type: feat
    status: landed
    detail: "S41 step 1: new ./plugin-api/utils/style-slots (createStyleSlots, TerminalKit, TerminalCodes, TerminalStyles, TerminalPalette, TextStyle, TERMINAL_*_NAMES). Headless plugin code reads display styles from plain style slots. New TerminalUiCapability.kit (required), ManifestUiBlock.setup, UiSetupContext, UiSetupHandler. The terminal host runs ui.setup and installs its kit"
  - id: "2026-11-01-loader-diagnostics-per-run"
    type: fix
    status: landed
    detail: "S20: with two sessions on one plugin loader, loader diagnostics of a run reach the log of that run's session. Before, the last attached session got all of them. Session.run sets a run scope (AsyncLocalStorage, src/diagnostics/run-scope.ts). Outside a run, the loader reports to the one attached session, or to its runtime-level handle when two or more are attached"
  - id: "2026-11-01-resume-stop-cases"
    type: fix
    status: landed
    detail: "Decision 31 (S50, WP-17b). A user abort (AbortError or an aborted signal) now clears the round checkpoint, so --resume never continues a cancelled turn. A crash or a kill keeps it. On resume, a tool call that a kill cut off keeps its tool_use and gets a synthetic error tool_result that says the call may have run fully, partly, or not at all. The tool never runs again by itself. loadSession keeps that last cut-off tool round only when the turn has a mid-turn checkpoint. New: repairMessages opts.keepCutOffToolCalls, closeInterruptedToolCalls, toolCallInterruptedByStopResult"
  - id: "2026-11-01-resume-event-log-null"
    type: feat
    status: landed
    detail: "runtime.resumeSession takes eventLogPath: null to keep the event log in memory only (no <id>.events.jsonl sidecar). The CLI --resume uses it (S50, WP-17)"
  - id: "2026-11-01-manifest-split-headless"
    type: refactor
    status: landed
    detail: "BREAKING (S31): manifests get a headless block (tools, modes, events, hooks, promptFragments, commands, hostModes, setup, replayRenderers, turnAttachments) and a ui block. Core loads headless only and ignores ui. Legacy flat manifests load through src/plugins/manifest-legacy.ts with one notice for flat UI fields (deleted in S41). ManifestFile.tuis is now tools; ManifestFile.liveAreaSlots, LoadedPlugin.liveAreaSlots, and PluginLoader.getLiveAreaSlots are removed (the terminal host loads ui blocks); new PluginLoader.loadedPackages(). Core no longer sets TUI_PLUGIN_PROTOCOL or MINIMAL_AGENT_PALETTE; hosts pass PluginLoaderOptions.handlerEnv. New plugin-api names: ToolTrigger, ToolHandlerContext, ToolHandlerResult, ToolHandler, TerminalUiCapability, ManifestUiBlock, LiveAreaHandlerContext.tui"
  - id: "2026-11-01-plugin-diagnostics-injected"
    type: refactor
    status: landed
    detail: "S20: the 13 plugin-host diag sites use injected handles; the global diag inventory is empty. PluginLoaderOptions.diagnostics, PluginLoader.attachSessionDiagnostics(scope) and diagnostics(); openAgentCoreSession attaches the session scope, so loader diagnostics during a run reach the session log as ch:diag entries. New Session.diagnostics. parseManifest takes { warn }"
  - id: "2026-11-01-plugin-roots-from-host"
    type: refactor
    status: landed
    detail: "BREAKING (S40): core takes plugin roots as data. PluginLoaderOptions gets roots ({ embedded, user, home, project }, each dir holds package dirs) and loses projectDir and siblingDirs. resolveSiblingPluginRoots and resolveProviderPluginRoots are removed. bootProviderDiscovery takes { roots }. scanPluginCatalog/buildPluginCatalog take PluginRoots. bootHost takes pluginRoots, providerRoots, and pluginSync ({ targetDir, repoUrl }) and loses embeddedDir, projectDir, homeDir, siblingDirs, and skipPluginSync. bootstrapUserPlugins needs repoUrl; DEFAULT_PLUGINS_REPO is removed. New exports: PluginRoots, PluginRootTier, PLUGIN_ROOT_TIERS, providerRootsOf (./host-kit/plugin-loader)"
  - id: "2026-11-01-ui-callbacks-removed"
    type: refactor
    status: landed
    detail: "BREAKING (S36, S37): AgentCore.run and Session.run drop the UI callbacks onThinkingStart, onThinkingChunk, onThinkingStop, onTextStop, onNotice, drainQueuedUserText, onQueueInject, and beforeReflectionCheckpoint. TranscriptSink and AgentCoreConfig.transcriptSink are removed. New opt-in event kinds block_started and block_stopped. SendOptions onThinkingStart/onThinkingStop/onTextStop become onBlockEdge"
  - id: "2026-11-01-print-mode-moved-to-cli"
    type: refactor
    status: landed
    detail: "BREAKING: the ./sdk/print-mode export is removed. The module picks an output mode from CLI flags, so it moved to minimal-agent-cli (src/print-mode.ts). The unused formatCacheLine helper is removed from src/cache/cache.ts"
  - id: "2026-11-01-host-boot"
    type: feat
    status: landed
    detail: "New public subpath ./host-kit/host-boot: bootHost() boots providers, plugins, tools, and auth in the CLI boot order, with no terminal I/O; listBootedModels() returns ModelRow[]; missing plugin node_modules is a diagnostic, not an install (docs/host-boot.md)"
  - id: "2026-11-01-cli-moved-core-is-a-library"
    type: refactor
    status: landed
    detail: "The CLI moved to minimal-agent-cli; core is a library. Core has no bin, no entry point, and no terminal host code"
  - id: "2026-10-31-host-mode-review-fixes"
    type: fix
    status: landed
    detail: "Host mode: getEffort reads the live core, HostSession.run applies turn.willStart, a second signal or the grace period ends the process, --host-mode <id> is not a prompt; setModel accepts [1m] ids; preflight adoption of an unknown id keeps the model and emits a new public TurnNotice variant, model_adopt_failed (./sdk/turn-notice), severity warn"
  - id: "2026-10-31-model-effort-switching"
    type: feat
    status: landed
    detail: "AgentCore.setModel/setEffort/getEffort validate against the model registry (same-provider only); the preflight adoptModelId auto-adoption shares the same checked path and emits a new public TurnNotice variant, model_adopted (./sdk/turn-notice), severity info, on every automatic model change"
  - id: "2026-10-31-engine-writes-closure"
    type: feat
    status: landed
    detail: "No direct writes in engine code (S25), config imports no CLI or UI code (S26), public closure ratchet (S32)"
  - id: "2026-10-31-one-loop-unbounded-run"
    type: feat
    status: landed
    detail: "decideNext stop table, unbounded retry with smart recovery, error classes as data; no round or retry caps"
  - id: "2026-10-31-migration-manifest-timer-inventory"
    type: feat
    status: landed
    detail: "Migration manifest (S7) and core timer inventory (S43) ratchets; dead UI seams removed; docs match the tree"
  - id: "2026-10-31-bun-test-whole-suite"
    type: fix
    status: landed
    detail: "bun test runs the whole suite; a preload makes process.exit throw in tests"
  - id: "2026-10-31-agentcore-one-loop"
    type: refactor
    status: landed
    detail: "Legacy Agent class and bridge loop deleted; AgentCore is the one loop"
  - id: "2026-10-31-core-public-package"
    type: feat
    status: landed
    detail: "Package renamed to @minimal-agent/core with an exports map; plugin-api folded in, no workspace dependency"
  - id: "2026-10-14-prompt-writing-style-audit"
    type: chore
    status: landed
    detail: "Writing-style cleanup of model-facing prose plus prompt-audit rules"
  - id: "2026-10-04-builtin-tool-input-aliases"
    type: fix
    status: landed
    detail: "Read/Write/Edit accept path alias, validate required fields before IO"
  - id: "2026-10-01-compact-provider-preamble-retry-cap"
    type: fix
    status: landed
  - id: "2026-09-15-curl-pipe-installer"
    type: feat
    status: landed
  - id: "2026-09-10-compact-multi-mode"
    type: feat
    status: landed
  - id: "2026-09-02-write-contents-alias"
    type: fix
    status: landed
  - id: "2026-08-31-auth-credential-details"
    type: feat
    status: landed
  - id: "2026-08-21-paste-stacked-ghost-frames"
    type: fix
    status: landed
    commits: ["ff34290"]
  - id: "2026-08-18-http2-stream-aborted-retry"
    type: fix
    status: landed
  - id: "2026-08-18-glob-pattern-alias"
    type: fix
    status: landed
  - id: "2026-08-17-effort-flag-does-not-swallow-fast"
    type: fix
    status: landed
  - id: "2026-08-09-raw-mode-mdstream-fence-paint"
    type: fix
    status: landed
    commits: ["7cf4357"]
  - id: "2026-08-05-husky-commitlint-ci"
    type: chore
    status: landed
    detail: "Husky + Commitlint + CI commitlint job; Actions checkout/upload-artifact v7"
  - id: "2026-08-05-tool-output-mega-line-caps"
    type: fix
    status: landed
  - id: "2026-08-01-resume-credential-pin-provider-scope"
    type: fix
    status: landed
  - id: "2026-07-30-openai-chat-thinking-stop-before-text"
    type: fix
    status: landed
  - id: "2026-07-12-never-give-up-terminal-less-thinking-idle"
    type: fix
    status: shipped
    commits: ["15c295c", "cbcf119", "dc020a2"]
    research: "private/retry-fix/PROGRESS.md"
related:
  - "docs/changes/"
  - "private/retry-fix/PROGRESS.md"
---

# Changelog

All notable changes to this project are documented here.

The format is loosely based on [Keep a Changelog](https://keepachangelog.com/),
and the project follows a pragmatic, date-stamped release rhythm. Longer
write-ups live under [`docs/changes/`](changes/); research handoffs under
`private/*/PROGRESS.md` when present.

## [Unreleased]

## [0.1.4] - 2026-12-28

The entries in the frontmatter with `version: "0.1.4"` are the full list of the changes since 0.1.3.

## [0.1.3] - 2026-12-27

The entries in the frontmatter with `version: "0.1.3"` are the full list of the changes since 0.1.2.

## [0.1.2] - 2026-12-24 and earlier

The entries in the frontmatter with `version: "0.1.2"` are the full list of the changes since 0.1.1.

BREAKING: remove the home plugin root tier (PluginRoots.home, homeDir). Precedence is project > user > embedded.

### Fixed

- 2026-12-23: **The wrap-up final turn does not send a prompt twice after a
  watchdog cut.** `wrapUpRetryWaitMs` now returns `undefined` for the retry
  tags `attempt_too_long` and `stream_idle` (`IN_FLIGHT_CUT_TAGS` in
  `src/sdk/wrap-up.ts`). The watchdog starts with the attempt, when the
  request body is already in the network client, so a cut at the 18 s attempt
  limit does not prove that the provider got no request: it can still
  complete that prompt and bill it. Before, the final turn sent the same
  prompt again at once, about 18 s apart (todo 007). A transient failure
  before any request byte went out, for example `network_error`, and a short
  `Retry-After` still retry, inside the 40 s deadline.
- 2026-12-23: **A host can hold back project plugins until the user approves
  them.** New in `./host-kit/plugin-loader`: `gateProjectPlugins` removes each
  project root that is not approved, and `approveProjectPlugins` records an
  approval in `<agent home>/project-plugins.json`. An approval is for one real
  path and one content hash of all files, so a change needs a new one. An
  unreadable root, or a manifest path that leaves the root, cannot be
  approved. `MINIMAL_AGENT_TRUST_PROJECT_PLUGINS`
  (`TRUST_PROJECT_PLUGINS_ENV`) trusts one root (its real path,
  `projectTrustValue`) or all roots (`1`) for one run. `PluginLoader` and `bootHost` do not call the gate:
  each host must do it.
- 2026-12-23: **Bun does not run project code before a `selfSpawn` child
  starts from source.** `selfSpawn().agent()` and `.script()` put the new
  `BUN_ISOLATION_FLAGS` (`--config=/dev/null`, `--no-env-file`,
  `--no-install`, `--tsconfig-override=/dev/null`) before the script path.
  Before, the folder where the child started could run its code with no trust
  prompt: the `paths` of a `tsconfig.json` or `jsconfig.json` (also in a
  parent folder) replaced the script, and a `bunfig.toml` preload ran. Bun
  also read its `.env`. Code that runs from source thus cannot use `paths` of
  its own `tsconfig.json`, and Bun does not install a missing package for it:
  run `bun install` in the plugin. The compiled argv and the
  `MINIMAL_AGENT_BIN` override do not change. An override that starts `bun`
  must carry the flags itself. This is only about the files that Bun reads.
  The trust of project plugins is the entry above.

- 2026-12-23: **Self-heal for Claude 5.6 stop and history errors.** A
  response with the new stop reason `schema_enforcement_failed` is discarded:
  its tool calls do not run and it does not go into history. The loop retries
  it at most 2 times in a round, then the round pauses as `waiting`. A side
  call (`llm.request`) never parses such a text as JSON. The thinking strip
  fallback (F2b) no longer fires on the 5.6 "bound to a different
  conversation" 400, because the anthropic plugin heals it with `drop_block`.

### Added

- 2026-12-23: **Thinking-history keep mode and bounded self-healing (Phase 2).**
  Keep requires the explicit `Capabilities.thinkingHistoryKeep` flag (with
  `priorThinking: "keep-all"` and explicit cache markers); every other model
  stays on the default `strip`. `ThinkingPolicyRecord` persists the mode,
  ladder step, failure reason, `keepFromAssistantIndex` and
  `ladderRetryCount`/`nextLadderRetryAt`/`ladderRetryDelayMs`/`ladderRetryLimitReached`
  across save, resume and fork, and a `strip -> keep` resume removes prior
  assistant thinking once at that boundary. Remote compaction drops `thinking`
  and `redacted_thinking` blocks. A rejected kept history steps down the
  bounded ladder `keep -> strip -> strip_all` with at most 2 resends per turn
  and leaves `req.thinking` unchanged. `StreamedResponse.thinkingStripped`
  latches a provider-side strip; post-compaction re-probes back off
  exponentially (cap 64); and `strip_all` exhaustion schedules automatic
  retries (30s, 2m, 10m, 30m cap, limit 4) persisted across restart, each
  starting from `strip`. `strip` mode never starts the ladder.
- 2026-12-23: **Cache-miss summary contract (`cache.didSummary`).** Todo 009.
  `plugin-api/types/cache-break` (exported from `./plugin-api`) adds
  `CACHE_DID_SUMMARY`, the type `CacheMissCategory` (`fixable`, `expected`,
  `external`, `unknown`), `CacheSummaryMiss` and `CacheSummaryPayload`. The
  cache plugin (`ma-cache-plugin`) sends the running summary of the session
  when its miss count is at a milestone (1, 3, 10, 30 and so on), not one
  warning for each turn. A summary is loud only for a `fixable` miss with a real cost. A miss is a
  cost, never an error: core changes no request and sends no resend.
- 2026-12-23: **`ctx.hookEvents` for configuration hooks.** Hook and command
  handlers get an optional port, `HookEvents` in `plugin-api/types/plugin`,
  with `on(name, fn)` and `isPrivate(name)`. It subscribes to one exact
  EventBus event in the current session. Events are public by default. Core
  keeps a private list, and a plugin adds its own names with the new manifest
  field `headless.privateEvents`. That field checks only the plugin id prefix,
  and a core channel name in it is a manifest error. `prompt.submitted` is
  public and carries the prompt text. Core does not filter on `payload.sid`,
  which can name a worker. A script that needs only its own session must
  compare `payload.sid` with the top-level `sid`. See
  [`docs/hooks.md`](hooks.md).
- 2026-12-19: **`matchSidPrefix` and `matchSessionTarget`** in
  `src/session/session-index.ts` (public subpath `host/session-index`). They
  return the result of a `<sid|last>` lookup as data: `resolved` with the
  sid, `ambiguous` with the prefix and each index record that matches, or
  `none` when `last` finds no session. A host uses them to give a different
  error for an ambiguous prefix and for an empty index.
  `resolveSidByPrefix` and `resolveSessionTarget` keep their behavior
  (`null` for the two cases) and now call the new functions.
- 2026-11-20: **New bus channel `editor.submitted`** (broadcast-async,
  permission `hooks:editor.submitted`, payload `EditorSubmittedPayload`
  `{text, cwd, sid, submittedAt}` in `plugin-api/types/plugin`). The
  interactive host emits it once for each non-blank line that the user
  submits in the editor, with the raw typed text, before slash-command
  dispatch or expansion. `prompt.inject`, recovery, `/continue`, expansion
  and headless prompts never emit it. `prompt.submitted` stays the queue
  event (any origin, see `source`); plugins that need typed input only
  (history) must use `editor.submitted`.
- 2026-11-20: **`PromptSource` has the new value `"inject"`.** It is the text
  from a `prompt.inject` emit (for example an intercom, background-job,
  sub-agent, cron or cloud wake). The CLI sends it for each injected prompt,
  so a plugin can tell injected text from typed text.
- 2026-11-20: **New subpath `./host/token-estimate`.** It exports
  `lookupTokenEstimator(modelId, providerId?)`,
  `estimateTokensForModel(modelId, text, providerId?)` (both give
  `undefined` when the model has no estimator) and the type
  `TokenEstimator`. The CLI request dump uses it for the approximate token
  labels.
- 2026-11-20: **`RequestSnapshot.providerId`.** The provider of the request
  (the selected provider, else the registry provider of the model).

### Changed

- 2026-12-23: **System prompt emits at most 2 cache markers (Phase 1).**
  `buildAgentSystemBody` (`src/llm/system-prompt.ts`) now puts `cache_control`
  on `instructions` (`scope: "global"`) and on only the last per-session block
  (`sessionContext` when present, else `afterInstructions`). Dropping the
  redundant middle marker frees slot 3 inside the 4-marker Anthropic API cap so
  the F1 rolling anchor marker fits alongside the tail marker (`2 + 2 = 4`)
  with zero drops in `capCacheMarkers`.
- 2026-12-23: **A slash command in a scoped session gets the agent of that
  session.** `ctx.agent` and `ctx.env` of a command handler now come from the
  session scope, as they do for hook handlers. A host with one session sees
  no change.
- 2026-12-15: **The mid-stream idle budget is 300 s, and a long Retry-After
  is a quota wait.** Phase 0 of the antigravity stall fix (research PLAN
  track A). This entry replaces "Mid-stream idle stays 30 s" in the
  2026-11-20 entry below.
  - The default no-block mid-stream idle budget is 300 s (was 30 s).
    Gemini sends a `functionCall` with all its args in one SSE frame, so a
    big tool argument gives a long silence with no open block. After an
    in-block canonical `ping`, the no-block budget is the keepalive budget
    (90 s). With only `MINIMAL_AGENT_SILENT_BLOCK_IDLE_TIMEOUT_MS` set, the
    no-block idle follows it. Explicit `SendOptions.streamIdleTimeoutMs`
    (wrap-up 10 s) and `MINIMAL_AGENT_STREAM_IDLE_TIMEOUT_MS` still win.
  - After `message_stop`, a body that stays open closes after 10 s of
    silence (`postStopGraceMs`), with no error and no retry.
  - `classifyError(err, nowMs?)`: a transient `rate_limit_error` with a
    Retry-After longer than 300 s (`LONG_RETRY_AFTER_MS`) becomes
    `recoverable` + `wait_for_quota` with `resetAt` and
    `resetSource: "retry-after"`. `SYSTEM_CLOCK.sleep` sleeps in slices of
    at most 60 s.
  - The wrap-up final turn does not retry an error with `resetAt` or
    `retryAfterMs`.
  - Review fixes (same day): the Retry-After promotion applies to each
    transient error type (a 503 with a multi-day Retry-After is a quota
    wait too). A compaction summary that gets a quota wait waits until
    `resetAt` (note "waiting for quota reset at <ISO>"), sends again and
    keeps the history: it never commits the stub for a quota wait.
    `resolveStreamTimeouts` clamps both block budgets up to a configured
    no-block idle (explicit or env), the watchdog clamps neither. The
    post-stop close aborts with a typed `PostStopCloseError`
    (`isPostStopClose`). The wrap-up final turn retries a short
    Retry-After when `retryAfterMs <= left - WRAP_UP_RETRY_MIN_MS`
    (`wrapUpRetryWaitMs`), after the wait.

- 2026-11-20: **BREAKING: token estimation is a provider -> model decision.**
  Core holds no ratio, no formula default and no hardcoded number.
  - plugin-api `llm/token-estimate`: `DEFAULT_CHARS_PER_TOKEN` and
    `estimateTokensFromText` are removed. `makeCharRatioEstimator(ratio)`
    has no default: a ratio that is not a finite number > 0 throws a
    `RangeError` at construction. New `makeCharClassEstimator(params)`
    (char-class weighted heuristic; all weights are required).
  - `lookupTokenEstimator(modelId, providerId?)` is new.
    `estimateTokensForModel(modelId, text, providerId?)` now returns
    `number | undefined` (no fallback ratio).
  - With no estimator: the `max_tokens` clamp uses the UTF-8 byte count
    (an upper bound of the token count); the live context bar skips the
    estimate (no update); the live token rate (`llm.outputDelta`) and the
    compact progress emit nothing.
  - With no estimator, the session usage and the usage stats mark the
    count as not known, not as 0: new `SessionUsage.tokensUnknown`,
    `IndexSummaryRecord.tokensUnknown`, `UsageEvent.tokensUnknown` and
    `UsageTotals.unknownTurns` (the turn adds 0 to `tokens`; `estimated`
    stays true). The session store and the catalog do not write a summary
    with `tokensUnknown` to `index-meta.jsonl`, and the catalog computes
    again an old line with `estimated: true` and `tokens: 0`. Thus an
    estimator that a plugin registers later gives the count. The CLI
    sessions list shows `—` for such a session, not `~0`.
  - `StreamDeltaAccumulator.add(text)` takes the text (was a char count).
  See [`changes/2026-11-20-provider-owned-token-estimate.md`](changes/2026-11-20-provider-owned-token-estimate.md).

- 2026-11-20: **`llm.requestWillSend` gives the HTTP headers and the other
  body fields.** New `RequestSnapshot.headers` (final wire headers, lowercase,
  sorted, secrets masked) and `RequestSnapshot.body` (wire-body keys that the
  snapshot does not already give, for example `tool_choice`, `temperature`,
  `metadata`, `context_management`; secret-like values masked; identity
  keys `user_id`, `device_id`, `account_uuid`, `account_id`, `session_id`,
  `org_id` and `organization_id` mask their whole value with no tail, for
  example the Anthropic OAuth `metadata.user_id` JSON string). The event is
  now published at the wire call of the primary stream request. Still zero
  cost with no subscriber. See `docs/changes/2026-11-19-request-inspector.md`.

- 2026-11-20: **Faster stalled-stream detection.** The pre-stream limit
  (attempt start to the first body byte) has two sub-phases. Before the
  headers: 60 s for a remote endpoint, 120 s for a local URL host
  (loopback, private, link-local or CGNAT address, `localhost`,
  `*.localhost`, `*.local`, `*.lan`, `*.internal`, `*.home.arpa`, or a
  single-label name). Each pre-stream retry of the same send target
  doubles this budget, up to 240 s. After the headers arrive: 120 s (the
  wait is server prefill). The silent-block idle limit (thinking or
  tool-input block open) is 90 s after the attempt received a canonical
  `ping` inside an open silent block (Anthropic `event: ping`, Responses
  `keepalive`), and stays 300 s otherwise. A ping outside a silent block
  does not count. Mid-stream idle stays 30 s. New env overrides (positive
  integer ms): `MINIMAL_AGENT_STREAM_IDLE_TIMEOUT_MS`,
  `MINIMAL_AGENT_SILENT_BLOCK_IDLE_TIMEOUT_MS` (floor 1 s),
  `MINIMAL_AGENT_RESPONSE_HEADERS_TIMEOUT_MS` (floor 5 s; the base that
  doubles; set it for big uploads on a slow link). A bad value is ignored
  and a low value is raised to the floor, with a warn diagnostic.
  Precedence: explicit `SendOptions` (wrap-up; fixed) > env > default
  (`src/llm/transport/stream-timeouts.ts`).

- 2026-11-20: **Concurrent tool calls (waves).** Consecutive
  concurrency-safe tool calls of one batch form a wave, and their runs
  overlap, at most the concurrency cap at the same time. A serial call is a
  barrier. The cap is `maxConcurrentToolCalls` (`AgentCoreConfig`, config
  key) and the env `MINIMAL_AGENT_MAX_CONCURRENT_TOOL_CALLS` (env wins;
  `resolveMaxConcurrentToolCalls` in `./host/config`). The default is 1 in
  `src/config/concurrency-cap.ts`; the CLI commit sets 10 later. Cap 1 runs
  the old loop with the same events and saved bytes. A tool must opt in:
  the built-ins `Read`, `Glob`, `Grep` and `FilesStats`, the manifest field
  `concurrencySafe` on a tool trigger, and an optional handler export
  `concurrencySafe(input)` that core calls after admission (a throw gives a
  serial call). `interactive: true` is always a serial call. Admission runs
  one call at a time in call order. The result chain, `tool.didInvoke`, the
  blob write and the toolView outcome run one call at a time in end order.
  The save, `tool_output`, `tool_result` and `tool.didBatch` stay in call
  order, so the saved results are always a prefix. New optional port
  fields: `ToolCallGates`, `ToolConcurrencyPolicy`,
  `ToolExecutor.concurrency`, `ToolExecContext.gates` / `concurrent`, and
  `started.concurrent` on the tool view port. All API changes are additive.
  Details in
  [`changes/2026-11-20-concurrent-tool-calls.md`](changes/2026-11-20-concurrent-tool-calls.md).
- 2026-11-20: **Run wrap-up and the signal fan-out tag.** A host can abort
  the run signal with a `WrapUpReason` (`kind: "wrap_up"`, optional `text`,
  `tools`, `deadlineAt`; `sdk/wrap-up.ts`, `llm/transport/wrap-up-abort.ts`).
  That is not a user abort: the loop stops the request, the retry wait, the
  tool run or a recovery compaction, closes each open tool call, and sends
  ONE final request with the host note, only the host tools, short timeouts
  and at most one retry (transient only). The run ends `truncated`, with no
  `error` event, and each `turn_started` has its `turn_completed` (an
  unanswered final request gives `stopReason` "error"). A wrap-up before
  the round request exists stays a plain abort (`error` "aborted",
  `run_finished` aborted). New exports: `WRAP_UP_TURN_END`,
  `WRAP_UP_RETRY_MIN_MS`, `WRAP_UP_MIN_BUDGET_MS`, `wrapUpBudgetMs`, and in
  the plugin-api file-lock module `SIGNAL_FANOUT` and `signalOwnerCount`.
  The file-lock signal listener is now tagged as a fan-out: it defers to an
  untagged owner listener (the CLI headless wrap-up, host mode), and exits
  130/143 only when no owner exists. The Bash child env also drops
  `MINIMAL_AGENT_WRAP_UP_TOOLS`, `MINIMAL_AGENT_SUBAGENT_BUDGET` and
  `MINIMAL_AGENT_SUBAGENT_STARTED_AT` (`SUBAGENT_IDENTITY_ENV_KEYS`).

- 2026-11-19: **Plugin side calls and the session title record.** New
  `host.llm.request()` (capability `llm:complete`): a schema, thinking off,
  effort, one attempt, one abort signal (timeout, caller, host shutdown), a
  price ceiling and the session provider rule. It never throws; the result
  has `stopReason`, `reason`, usage and cost. Side-call usage goes to an aux
  bucket (`runAsAuxUsage`), not to `turns` or `contextSize`; this also
  applies to `llm.complete()`. Event subscriptions with `"host": true` give
  `ctx.host` to module handlers, and `ctx.run` gives the run mode.
  `prompt.submitted` gets `source`. New capability `sessions:meta`
  (`getTitle(sid)`, `setTitle({sid, …})`) writes `kind: "title"` lines to
  `index-meta.jsonl`. The catalog row gets `title` and `titleSource`
  (user > ai > derived). New `host.models.utilityFor()`. All API changes are
  additive. Details in
  [`changes/2026-11-19-title-side-call.md`](changes/2026-11-19-title-side-call.md).
- 2026-11-19: **Lineage backfill for old sub-agent sessions.** New sidecar
  `kind: "lineage"` lines (merged only when the index line has no
  `leadSid`), `backfillLineage({dir, dryRun, since})` in
  `./host/session-index`, and catalog row fields `lineageSource` and
  `forkOf`. See `docs/changes/2026-11-19-session-catalog.md` (addendum).
- 2026-11-19: **Session catalog and the `index-meta.jsonl` sidecar.**
  New `listSessions(opts)` in `./host/session-index` gives one page of
  session rows (`rows`, `total`, `hiddenCount`, `unknownCount`), with
  sub-agent children under their lead and the filters `since`, `cwd`,
  `model` and `query` (the query matches the sid, cwd and model, and the
  title only when the row has a summary line). Summary lines (`v: 3`) and
  tombstone lines go to the new sidecar `index-meta.jsonl`
  (`indexMetaFilePath`). `index.jsonl` is now append-only: cleanup of an
  empty session appends a tombstone and no longer rewrites the index with
  `O_TRUNC`, which lost the lines of other processes. New
  `readParsedSessionIndex(dir?)`; `parseSessionIndexText` takes an optional
  sidecar text. New lineage fields (`leadSid`, `agentId`, `role`). Exit 0,
  129, 130 and 143 give `done`; other non-zero exits and errors give
  `failed`. `bashChildEnv` drops the sub-agent identity env keys. All API
  changes are additive. Old builds still rewrite `index.jsonl` in cleanup,
  so do not run old and new builds on one store. Details in
  [`changes/2026-11-19-session-catalog.md`](changes/2026-11-19-session-catalog.md).

- 2026-11-19: **BREAKING: typed `llm.requestWillSend` instead of the text
  request dump.** Before each attempt, `canonicalAttemptFn` publishes a
  redacted request snapshot on the request inspector
  (`SendOptions.requestInspector`, else `processRequestInspector()`; new
  subpath `./host/request-inspector`). With no subscriber it builds nothing
  (zero cost). Core no longer formats debug text and no longer reads `DEBUG` /
  `VERBOSE` for the dump. Removed: `src/llm/transport/debug.ts`
  (`requestDumpRows`, `requestDumpLines`, `debugRequestOptions`, `isDebug`,
  `isVerbose`), the private `src/utils/truncate-hint.ts`, and the type
  `RequestDumpRowData` from `./host/diagnostics`. Hosts format the dump; the
  CLI renders it with `--debug` / `--verbose`. Details in
  [`changes/2026-11-19-request-inspector.md`](changes/2026-11-19-request-inspector.md).

- 2026-11-18: **The prompt-cache anchor marker is ON by default.** The anchor
  (a second rolling `cache_control` marker on the message before the latest
  assistant turn) no longer needs a flag. `resolveCacheAnchor` returns
  `{ enabled: true, source: "default" }` when no layer sets it, and
  `createCacheSendState` treats an absent `cacheAnchor` as ON. Only an explicit
  off turns it off: config `"cacheAnchor": false`,
  `MINIMAL_AGENT_CACHE_ANCHOR=0`, or `--no-cache-anchor` in the CLI. The cap of
  4 markers still drops the anchor first when the system prompt already uses 3.
  `thinkingHistory` is unchanged and stays `strip` by default.

### Added

- 2026-11-20: **Generic hooks for a loop-control plugin.**
  - `HookHandlerContext.countdown` (`CountdownFn`, `CountdownRequest`,
    `CountdownResult`). A hook handler can ask the host for a wait with a
    visible countdown that the user can skip. The result is `"elapsed"`,
    `"skipped"` or `"aborted"`. The function never rejects. A host gives
    its own function in `PluginLoaderOptions.countdown`. Other hosts get
    `plainCountdown` (`src/plugins/loader/countdown.ts`): a plain wait
    that obeys the request signal and never gives `"skipped"`.
    **BREAKING for typed stubs:** `countdown` is a REQUIRED field of
    `HookHandlerContext` (the loader always sets it). A test stub or a
    hand-built context typed as `HookHandlerContext` must add it, for
    example `countdown: plainCountdown` or `async () => "elapsed"`.
  - `ToolDidBatchPayload.round`: the 1-based index of the tool round in
    the current run. A new run starts at 1 again. A `resume` run continues
    the count of the paused turn.
  - The `additionalContext` of a `tool.didBatch` allow becomes user
    content of the next model request (one `<ma::agent::policy>` line for
    each entry, after the tool results).

- 2026-11-20: **`HookHandlerContext.run` and `TUIContext.run`.** A manifest
  hook handler and a tool handler get the run-mode fact (`RunModeFact`:
  mode, interactive, subagent) on `ctx.run`, with the same rule as an event
  handler. It is a lazy getter (`defineRunFact`): the host getter runs only
  when the handler reads `ctx.run`. `registerHookSub` takes an optional last
  argument `{ runMode, env }`. The loader passes its `runMode` getter. With
  no fact and no sub-agent env, `ctx.run` is `undefined`. Additive.
- 2026-11-20: **`turn.willStop` gets the turn signal.**
  `LifecyclePort.beforeTurnStop(payload, signal?)` and
  `emitChain(channel, payload, { signal }?)` (`ChainEmitOptions`). Each
  listener gets the signal in `ctx.abort` (merged with the bus dispose
  signal). When the turn aborts, the chain ends at once with no halt, and
  the per-listener timeout timer is cleared. Additive.

- 2026-11-18: **`cache.didBreak`: one plugin bus event for each prompt-cache
  break** (`plugin-api/src/types/cache-break.ts`, exported from
  `@minimal-agent/core/plugin-api` as `CACHE_DID_BREAK` and
  `CacheBreakPayload`, `v: 1`). A break is a fact: the previous turn of the
  same history left a cached prefix, and this turn did not read it. The
  payload has the cost (`lost`, `written`, `expectedRead`), the cause, the
  gap and the TTL, and `actionable`. A frontend shows breaks from this
  event, not from the log severity. `ma-cache-plugin` sends it.
  - `PromptFragmentContext.emit`: a module prompt fragment can emit on the
    plugin bus, and it can keep the function and call it after it returns
    (the cache plugin's network watcher does). It never throws.
  - `src/plugins/loader/shape-emit.ts`: the shape-aware emit of event and
    hook handlers, in one place. Same behaviour as the two copies it
    replaces.
  - `createNetworkObserveApi` gives the same frozen object for the same
    client and owner. Before, each `buildPluginHost` call made a new one, so
    a plugin could not tell that it had already attached a watcher, and a
    second loader in one process sent each cache event two times.

- 2026-11-18: **Prompt-cache fix: an anchor marker, a cap of 4 markers, and
  append-only thinking, all behind flags that are OFF by default.** With the
  defaults, request bodies are byte-identical to before (`48721c3`, Matthew).
  - Anchor (`MINIMAL_AGENT_CACHE_ANCHOR`, `--cache-anchor`, config
    `cacheAnchor`): a second rolling `cache_control` marker on the message
    before the latest assistant turn.
  - Cap: at most 4 `cache_control` markers in the final Anthropic body. The
    anchor is dropped first and the tail marker never. No effect today (the
    most is 3 + 1).
  - Append-only thinking for keep-all Anthropic models
    (`MINIMAL_AGENT_THINKING_HISTORY=keep`, `--thinking-history keep`, config
    `thinkingHistory`). The default stays `strip`.
  - Recovery: a 400 about modified thinking or its signature retries the same
    turn once with strip, and latches strip for the session.
  - Why: `stripStaleThinking()` removed thinking from older assistant messages
    on every request, so the previous request's prefix never matched. After
    about 18 to 22 messages in one tool loop, every request read 0 cached
    tokens (about 2.1M tokens written in 11 requests in one session). A live
    A/B on Haiku 5.5 (`research/2026-11-18-session-ffcf4115-cache-anomalies`,
    evidence 24): keep + anchor costs 40 to 44 percent of today, with 0 cache
    misses and 0 400s.
  - Not done: sub-agent flag inheritance, the strip-mode gap, keep with
    compaction, and a large-body live gate before keep can be the default.

- 2026-11-17: the `model_adopted` notice has two optional fields,
  `fromTarget` and `toTarget` (type `NoticeTarget`: `credentialName`,
  `providerId`, `model`, `effort`). `AgentCore.switchTarget` sets them, so a
  host can name each value that a target switch changed: with only `from`
  and `to` (the models), a credential-only switch was "model m, was m". An
  automatic model adoption does not set them. Additive: a host that does not
  read them prints the same text as before. Not tested: an older host (CLI
  or ACP plugin) against this core. By reading, it ignores the two fields.
- 2026-11-17: `./plugin-api/utils/target-control`, the shared part of the
  control channel that moves a RUNNING sub-agent to the new target of its
  lead: the signed line format (`signSwitchLine`, `readSwitchLines`,
  HMAC-SHA256 with a key for each worker, with known-answer test vectors).
  Pure, no file I/O and no state. Experimental. The file I/O is in the
  sub-agents plugin and in the CLI. `docs/hooks.md` now has the
  `target.didSwitch` plugin event.
- 2026-11-17: the live target can change at any time, and the change
  applies at once. A target is the credential, provider, model and effort.
  `AgentCore.switchTarget`, `setModel` and `setEffort` now run one path
  (`src/sdk/target-change.ts`):
  - A retry or quota wait in progress ends, and the next attempt goes to
    the new target. The turn is not aborted. Before, a session that hit a
    full quota slept until the reset, and a switch applied only after it.
  - BREAKING: the system prompt is built again for the new target before
    that attempt. Before, `switchTarget` kept the system prompt of the run.
  - BREAKING: thinking from before the change is discarded from the live
    history (`thinking` and `redacted_thinking` blocks). A thinking block
    belongs to the target that made it. This also applies to a change of
    only the model or only the effort. A request in flight keeps its
    target and its history. An automatic model adoption (provider
    preflight) does not discard.
  - New session record kind `target_switch` with the new target.
    `foldRecordsForModel` drops the thinking of each earlier assistant
    record, so a resume gets the history of the live session. The display
    fold keeps it. `lastTargetSwitch(records)` gives the newest one. Limit:
    a build older than this one ignores the record, so it keeps that
    thinking on a resume.
  - `AgentCore.onTargetChange(listener)` gives each change with the full
    `from` and `to`. `switchTarget(sel, { quiet: true })` sends no
    `model_adopted` notice.
  - `switchTarget` and `setModel` refuse a model with
    `structuredOutputs: false` while an output schema is set.
  - `ToolHandlerContext.queryTarget()` gives the live target to a plugin
    (`TargetSnapshot`). Only a host with one session for each process sets
    `PluginLoader.targetSource`. `wireModelInfoSource` does it, and the
    ModelInfo source now uses the live provider, not the boot provider.
  - `MediaResolveContext.modelId`: the media resolver gets the live model
    on each turn.
  - `SessionPersistence.appendTargetSwitch` (optional).
- 2026-11-15: hook seams for context and stop control. Chain results
  carry `additionalContext`. New channels `turn.willStop` and
  `session.willStart`, with `LifecyclePort.beforeTurnStop` and
  `LifecyclePort.sessionWillStart`. `AgentCore.addSessionContext` and
  `run`/`Session.run` `opts.additionalContext` add hook context to the
  first user message. `AgentCoreConfig` gets `maxStopHookHalts` and
  `sessionFacts`. New `TurnNotice` kind `stop_hook_capped`. Hook payloads
  get `isError`, `sid?` and `agentMode?`. `ChainEmitResult` gets `failed`.
  `ToolExecutor.execute` takes an optional context. `peekSessionId` reads
  the session id without minting one. See `docs/hooks.md`.
- 2026-11-12: `./host-kit/embedded-plugins`, plugins from a compiled
  binary. A compiled host calls `registerEmbeddedPlugins(table)` once at
  startup with its build-time table (text imports for `manifest.json`,
  `provider.json` and `PROMPT.md`, literal `() => import()` thunks for
  every entry module, `$bunfs` paths of run files). The table is the
  lowest-precedence plugin source: a project or user copy of the same id
  wins. Every loader stage, the catalog, the CLI command loader and
  provider discovery read plugin files through a new `PluginPackage`
  (`src/plugins/source.ts`). The disk implementation keeps the old
  behavior. `materializeEmbedded` extracts a file a plugin runs
  (`gather.sh`) to `<agentHome>/cache/embedded/<buildId>/<pkg>/` with
  mode 0755. The manifest gets an optional `scripts` map
  (`ManifestFile.scripts`), name to relative entry path, and
  `findEmbeddedScript("<manifest id>/<name>")` finds the module for a
  `__run` dispatcher.
- 2026-11-12: `./plugin-api/utils/self-spawn`, one way to start another
  minimal-agent from source and from a compiled binary. `selfSpawn()` gives
  `agent()` (`[execPath, <cli entry>]` from source, `[execPath]` compiled,
  `MINIMAL_AGENT_BIN` wins in both), `script(id, devPath)` (`[execPath,
  devPath]` from source, `[execPath, "__run", id]` compiled; the id is
  `<plugin-id>/<name>` and a bad one throws), and `childEnv(env?)`, a copy
  without `BUN_BE_BUN`. `isStandaloneExecutable` moved here, the host-core
  resolver re-exports it. The Bash tool, `buildHandlerEnv` (`ctx.env`), and
  the plugin tool, event and fragment subprocess spawns strip `BUN_BE_BUN`,
  so a user command never runs a compiled binary as plain `bun`.

- 2026-11-11: per-run output schema, strict, temperature and append prompt.
  `AgentCore.run` takes `outputSchema`, `temperature` and `outputStrict` for
  that run only. New one-shot setters `setNextRunOutputSchema`,
  `setNextRunTemperature` and `setNextRunOutputStrict`, and `setOutputStrict`
  for the session. A model that does not accept a temperature gets none, and
  the run emits one `agent.temperature-ignored` warn. Strict without a schema
  has no effect. A model with `structuredOutputs: false` gets one
  `llm.strict-unsupported` warn per run. `buildAgentCore` and
  `openAgentCoreSession` take `outputStrict` and `appendSystemPrompt`. The
  append text follows the instructions and is folded into `systemHash`.
  `./host/host-mode` adds `HostRunOptions` and `HostOpenSessionOptions`
  (`systemPrompt` with mode `append` or `override`).

- 2026-11-11: read-only request view on `message.willSend`. `SendSnapshot`
  gets `request` (a `SendRequestView` of `requestType`, `tools`, `maxTokens`,
  `thinking`, `outputConfig` and `temperature`) and `compact` (true on a
  compaction send). Changes to them are ignored. New export `requestView`.
  The plugin host `ModelsReadApi` gets `findForProvider(idOrAlias,
  providerId)`, with no cross-provider fallback.

- 2026-11-11: per-plugin prompt-text suppression. New public subpath
  `./host/plugin-prompt-resolution`. `PluginLoader.load` and `bootHost` take
  a `pluginPrompts` option. A suppressed plugin still loads and keeps its
  tools. Only its prompt text is dropped. New config key `plugins.prompts`
  (`false`, `true`, or `{ all, keep, suppress }`) and
  `loadPluginPromptsConfig()`. The plugin id `prompts` is reserved: a
  manifest with that id throws `ReservedPluginIdError` and the load fails.
  See `docs/plugin-prompt-architecture.md`.

- 2026-11-02: `AGENT_VERSION` (`./host/build-info`) comes from a static
  JSON import of `package.json`. Before, core read the file at module load.
  Bun inlines the import at build time, so a `bun build --compile` binary
  reports the same version as a run from source. A missing `package.json`
  is now a build error, not a `"0.0.0"` fallback. New export
  `manifestVersion(manifest)` returns the `version` field of a parsed
  manifest, or `"0.0.0"` when it is missing.

- 2026-11-02: core prompt files are embedded for compiled binaries.
  `src/prompts/embedded.ts` imports each core prompt `.md` file as text.
  `loadPromptText` serves core prompt paths from that map: a path in the
  source dir `src/prompts/`, or `/$bunfs/prompts/<key>` inside a
  `bun build --compile` binary. So a binary needs no `src/prompts/` on disk.
  Plugin prompt paths still read from disk. A new core prompt file needs an
  import and a map entry in `embedded.ts`. A test in `prompts.test.ts` fails
  when the map and the files differ.

- 2026-11-02: the host-core resolver serves each public subpath from
  `src/plugins/loader/host-core-modules.ts`. That file is a generated map
  with one static `require()` per `exports` entry. The resolver resolves no
  export by package name at run time. From source it resolves only the
  package root. So it also works inside a `bun build --compile` binary,
  where there is no `node_modules` and `import.meta.dir` is `/$bunfs/root`.
  The static requires make the bundler embed every public module for
  plugins on disk. New script `bun run gen:host-core-modules` writes the map
  (`--check` fails when it is stale). A test in `host-core-resolver.test.ts`
  fails when the map and the `exports` map differ. A change to `exports`
  regenerates the map in the same commit.

- 2026-11-02: new optional provider hook `ProviderPlugin.fetchAccountPlan(auth,
  ctx?)` (`./plugin-api/llm/provider-plugin`). It reads the plan, seat,
  role, and usage windows of one stored credential from the provider's
  account endpoints. It must not spend model quota, and it must honor
  `ctx.signal`. It resolves `null` when the provider cannot inspect that
  auth kind (for example an API key with no account endpoint). It can
  reject on a network or HTTP failure. Hosts use it for an account plan
  view, never on the request path. New contract types `AccountPlanInfo`
  (all fields optional, no secrets) and `AccountPlanContext`. Both are also
  re-exported from `./host/provider-plugin`.

- 2026-11-01: `./host-kit/host-boot`: one stored credential per session.
  `BootedHost.resolveAuth(modelId, providerId?, credentialName?)` takes an
  optional credential name and passes it to `resolveStartupAuth`. New
  `BootedHost.listCredentials()` lists the stored credentials by provider.
  A provider with two logins gives two entries. `CredentialedProvider` is
  re-exported from `./host-kit/host-boot`. The "no credentials" error and
  `storedProvidersHint` now name each provider once, with all its labels.

- 2026-11-01: `./host-kit/host-boot` (WP-09c). `BootedHost.toolExecutorFor(modelId,
  options?)` makes one tool executor for each session and its model. The model
  id sets the media (vision) context of the tools, and each executor has its
  own feedback tracker. `host.toolExecutor` stays: it is the executor for
  `defaultModelId`. New `HostBootOptions.statusPort` sends the `running_tool`
  status of each tool call to the host. `ToolExecutorForOptions.statusPort`
  replaces it for one executor. `resolveAuth(modelId, providerId?)` takes an
  optional provider id. With it, the boot uses the entry of that provider
  (`findModelForProvider`), not the last provider that registered the id.

- 2026-11-01: `runtime.resumeSession` takes `eventLogPath: null`
  (`ResumeSessionOptions`, S50). With `null`, the resumed session keeps
  its event log in memory only and writes no `<id>.events.jsonl` sidecar.
  The default does not change. The CLI `--resume` uses this, because the
  CLI writes no event sidecar for a new session either.
- 2026-11-01: new event kinds `block_started` and `block_stopped`
  (`./sdk/events`, S36). Each one has `itemType` (`text` or `thinking`)
  and `id`, the per-turn streaming id of the block's deltas. They are
  opt-in like the deltas: a run that sets `emitDeltas` emits them, and
  `Session.run` sets it by default. The json and stream-json routes do not
  pass them, so their output does not change. Hosts with an exhaustive
  `switch` over `AgentEvent` must add the two cases.
- 2026-10-31: plugin imports of `@minimal-agent/core` get the host copy.
  `PluginLoader.load` and provider discovery install a Bun runtime plugin
  (`src/plugins/loader/host-core-resolver.ts`) once per process. Each
  `exports` subpath is a virtual module served from the host's own module,
  even when a plugin has its own `node_modules/@minimal-agent/core`. A file
  in any other core copy refuses to load, so a subpath that core does not
  export stays unresolvable.
- 2026-10-31: hook subscriptions take a new `failClosed` flag
  (`ManifestHookSubscription.failClosed`, `ListenOpts.failClosed`). It
  marks a `chain` hook as an approval gate. When that hook throws,
  rejects, or times out, the chain halts and the action is denied (for
  `tool.willInvoke`: a tool error, the turn continues). Unflagged hooks
  keep the fail-open behavior. `LifecyclePortAdapter` also denies when the
  emit itself fails and a `failClosed` listener is on the channel.
- 2026-10-31: new public `TurnNotice` variant `model_adopt_failed`
  (`./sdk/turn-notice`), severity `warn`. A provider preflight can name a
  model id (`adoptModelId`) that the registry does not know. The core now
  first asks the provider plugin to register the id
  (`registerAdHocModel`). When the id is still unknown, the core keeps the
  current model and effort, emits this notice, and the turn goes on.
  Before, the turn failed. Hosts with an exhaustive `switch` over
  `TurnNotice` must add the new case.
- 2026-10-31: with `--output-format stream-json`, a failure after argv
  parse still ends stdout with machine-readable lines: an `error` line,
  then a `run_finished` line with outcome `failed`. This covers a failed
  session open, a failed `--resume`, a `turn.willStart` halt (code
  `turn.blocked`), and any other fatal error. When the model is known and
  no `session_started` line is on stdout yet, that line comes first. An
  abort gives only `run_finished` with outcome `aborted`. Argv and flag
  errors still go to stderr only. The stderr text, the exit codes, and the
  json and text routes do not change.

- 2026-10-31: `--output-format stream-json` has a new first line,
  `session_started`. Its keys, in order: `type`, `streamVersion` (1),
  `sessionId`, `resumedFrom`, `model`, `provider`, `effort`, `cwd`,
  `version`, `outputFormat`, then the `seq` (0) and `ts` envelope keys.
  Every key is always present: `resumedFrom`, `provider`, `effort`, and
  `version` are `null` when unknown. `resumedFrom` is the source session id
  of a forked `--resume`. Then `sessionId` is the new forked id. It is
  `null` for a fresh run and for `--resume-same-sid`. The CLI writes
  it before it opens the session, so it is on stdout even when the open
  fails. Event lines then start at `seq` 1. It is not an `AgentEvent` kind.
  `src/sdk/events.ts` exports its type as `SessionStartedLine`. Breaking
  for stream-json readers: a reader that expects line 1 to be
  `turn_started` must skip it. `--output-format json` does not change.

- 2026-10-31: `--output-format stream-json` lines gain `sessionId`, `seq`,
  and `ts` keys, after the event keys. `sessionId` is the CLI session id.
  `seq` counts stdout lines from 0, with no gaps. `ts` is epoch
  milliseconds (UTC). `src/sdk/events.ts` exports `serializeStreamJsonLine`,
  `StreamJsonEnvelope`, and `StreamJsonLine`. `--output-format json` does
  not change.

- 2026-10-31: `item_started` carries `input` on a `tool_use` item. It is
  the exact input the model sent. It is a copy, so a sink that changes it
  does not change the history. It has no size cap: a large Write or Edit
  payload appears in full. A persisted runtime session writes every event
  kind to `<sid>.events.jsonl`, so that file now stores each tool input
  three times per call: in the assistant record, in `tool_call`, and in
  `item_started`. Follow-up idea, not done: the core copies the input even
  when no sink takes `item_started` (`agent-core.ts` builds item events
  before the emit filter). A lazy build like `wantsToolOutput`
  (`event-filter.ts`) would skip that copy.

- 2026-10-31: `--output-format stream-json` ends with a `run_finished` line.
  `src/sdk/events.ts` exports `STREAM_JSON_EVENT_KINDS`: the legacy nine
  kinds plus `run_finished`. The line has the run outcome (`completed`,
  `failed`, `aborted`, `waiting`). It is on stdout before the process exits.
  Breaking for stream-json readers: the output has one more line at the end.
  A script that reads the last line as `turn_completed` or `error` must now
  skip `run_finished`. `--output-format json` does not change. It stays on
  `LEGACY_EVENT_KINDS`.

- 2026-10-31: No direct process writes in engine code (S25).
  `src/architecture/no-direct-writes.test.ts` fails on `console.*`,
  `process.stdout.write`, `process.stderr.write`, or `Bun.stdout` /
  `Bun.stderr` in any engine file. The 18 writes in 9 files became
  diagnostics: the `--debug` request dump (`transport.request-dump`), the
  DEBUG login trace (`auth.login`), the config parse error, and the
  preflight adapter failure are Debug severity; the net-dbg logger
  failure, the unknown `MINIMAL_AGENT_HTTP3` value, the unknown rewind
  target, and the deprecated `systemPromptAppend` mode field are warnings.
  The scan reuses the SDK boundary scanner's AST pass.
  Correction (2026-11-17): this entry also listed the cache anomaly
  (`cache.anomaly`) as a warning. Core never emitted it: the last caller of
  `CacheAnomalyDetector` went with the legacy Anthropic client (W2,
  2026-06-26), and S44 deleted `src/cache/cache.ts`. The warning now comes
  from the `cache` plugin (`ma-cache-plugin` in minimal-agent-plugins), not
  from core.

- 2026-10-31: Public closure ratchet (S32).
  `src/architecture/public-closure.test.ts` walks every edge from each
  `exports` entry and checks that no reached file is CLI-side, uses stdio,
  or holds an ANSI escape literal beyond a shrink-only baseline. Today the
  closure has 133 files and 5 baseline entries: four exported plugin-api
  TUI helpers (S33) and `src/input/input-capture-stack.ts` through the
  reflection Esc skip (S30).

- 2026-10-31: One loop with the v2 stop table (S15). `AgentCore.run` asks
  the pure `decideNext` (`src/sdk/stop-policy.ts`) what to do after each
  attempt: 13 rows in a fixed order, outcomes `completed`, `truncated`,
  `failed`, `aborted`, `waiting`. The turn result carries the `outcome`.
  `src/architecture/loop-inventory.test.ts` allows exactly one module that
  sends, runs tools, and repeats.

- 2026-10-31: Unbounded run with smart recovery (S16). Transient errors
  retry forever with exponential backoff, full jitter, and a 60 s ceiling;
  `Retry-After` wins. Each wait emits a `status` event (`retrying`,
  `waiting_for_quota`) and one `api.retry` diagnostic. Recoverable errors
  run one action first (refresh the credential, compact, or wait for the
  quota reset). A permanent error pauses the run: `error` with
  `recoverable: false`, then `status` `waiting_for_host`, and outcome
  `waiting`; the next run resumes the same session. The loop owns the
  retry: the default transport is now `canonicalAttemptFn` (one attempt),
  and `canonicalSendFn` keeps a retry for side calls. The clock is
  injectable (`AgentCoreConfig.retry`).

- 2026-10-31: Error classes as data (S49). `plugin-api/llm/errors` exports
  `ErrorClass` (`transient`, `recoverable`, `permanent`), `RecoveryAction`,
  `parseRetryAfterMs`, and `tagUpstreamError`. `classifyUpstreamError`
  returns the class, and `ProviderError` carries it. The loop decides from
  the class, never from provider strings.

- 2026-10-31: `src/architecture/migration-manifest.json` lists every file in
  the areas that leave or change in the core/CLI split (`src/host`, `src/ui`,
  `src/input`, `src/terminal`, `src/cli`, `src/modes`, `src/plugins/host`,
  `src/e2e`, the entry point, the abort bus, the stderr log sink, and
  safe-stdout). Each row says `core-engine`, `cli`, or `delete` and gives a
  target path. CLI rows list the core files they import.
  `migration-manifest.test.ts` fails on a file with no row, a row for a
  missing file, or stale imports.

- 2026-10-31: Core timer inventory. `src/architecture/timer-inventory.ts`
  lists every non-test core file that calls `setTimeout` or `setInterval`,
  with its call count, owner (`core` or `cli`), and reason. 26 files today:
  the HTTP/2 transport and the stream watchdog, plus 24 others.
  `timer-inventory.test.ts` is a ratchet: counts only go down.

- 2026-10-31: The package is `@minimal-agent/core` and has an `exports` map,
  the public contract for hosts and plugins. It exports `./sdk/events`,
  `./sdk/lifecycle`, `./sdk/ports`, `./sdk/agent-core`, and every former
  plugin-api subpath as `./plugin-api/*`. `plugin-api/` is now a folder inside
  the core package, not a `workspace:*` package, so `dependencies` is empty
  and a git install of core resolves. Core imports plugin-api through the
  same self-reference consumers use. `src/architecture/public-api.test.ts`
  freezes the export list. The plugin-api leaf scan now also flags a
  self-import of any core subpath outside plugin-api.

- 2026-09-15 (this session): `scripts/install.sh` one-liner installer. Clones
  (or reuses) source, links `minimal-agent` and `ma` onto
  `~/.minimal-agent/bin` plus `~/.local/bin`, never runs `bun install`.
  `bunx github:...` is documented as a dead end (`workspace:*` plus
  toolchain). Coverage in `src/e2e/install-sh.test.ts`. The `minimal-agent`
  wrapper now resolves PATH symlinks to the checkout.

- 2026-09-10 (this session): feat: multi-mode compact. `/compact` takes
  `[mode] [tail=N] [focus="..."]`. Modes are `remote|tail|local|fork`.
  Defaults are mode `local` and tail `6`. Manual compact blocks. Auto compact
  on context exceed tries remote first, else local. Local summaries use a
  fixed 7-heading template. README documents the syntax under Sessions.

- 2026-08-31 (this session): `AuthCredentialInfo` gains optional provider-owned
  `details` rows (`AuthCredentialDetail`: key/label/value). Host `auth-status`
  renders them verbatim after the built-in metadata lines so providers can
  surface display-safe identity/quota diagnostics without the host interpreting
  secret bags. Coverage in `auth-status.test.ts`.

### Changed

- 2026-11-01: S24 file moves (no behavior change). `executeToolRound` is now
  in `src/loops/tool-round.ts`. The tool executor adapter and the build step
  (`buildAgentCore`, `openAgentCoreSession`) are now one file,
  `src/loops/assemble.ts`. The output-preview tag and hint text are now
  markdown prompts in `src/prompts/runtime/output-preview*.tmpl.md`, loaded
  through `src/tools/PROMPTS.ts`. The subpaths `./host-kit/build-agent-core`
  and `./host-kit/tool-executor-adapter` keep their names and export names.

- 2026-11-01: the tool round is UI-free (S24, S29). Core emits plain tool
  view events to an optional `toolView` port (`ToolViewPort` from
  `./host-kit/tool-executor-adapter`) and builds no transcript rows. A host
  builds its own rows from the events. The CLI does this in its tool view.
  Core never reads the terminal size: the `ToolExecutorAdapter` has no
  `process.stdout` default any more. `ToolEnvValues` is now `{ env }`, so
  the host picks the env names (for example `COLUMNS` and `LINES`) and core
  keeps `TERM=dumb`. New `tool_result` session records carry no `display`,
  `displayHeader`, or `displayFooter`. Old records with them still restore,
  and core ignores the fields (`restore-legacy.test.ts`). The replay
  renderer result type is `unknown` to core. The model-facing bytes and the
  JSON-route bytes do not change (`tool-outcome-golden.test.ts`).

- 2026-11-01: breaking change on `./host-kit/modes`. `ModeManager`
  returns host-neutral style data, not SGR strings (rule 14).
  `resolved()`, `resolvedForId()`, and `statusStyle()` return the new
  `ModeStyle` / `ModeSurfaceStyle` types. A surface holds `fg` and `bg`
  as a `ModeColor` (`token`, `hex`, `ansi256`) or `null`, plus `bold` and
  `dim`. A token is a palette name (`blue`, `pink`, ...) or a semantic
  token (`accent`, `accent-soft`, `brand`, `danger`, `muted`). The host
  maps tokens to its output. The CLI maps them to SGR in its
  `terminal-kit/mode-style.ts`. The third constructor argument is now
  `theme?: ThemeKey` (it was `env?: StyleEnv`). `promptPrefix()` and
  `promptPrefixForId()` are removed from `ModeManager`, and
  `ModeProviderAdapter.promptPrefix()` is removed. The host builds the
  prompt prefix. `ModeProvider.promptPrefix` is deprecated. New exports:
  `resolveModeStyleTokens`, `styleFromLegacyColor`, `detectModeTheme`,
  `MODE_COLOR_NAMES`, `MODE_SEMANTIC_TOKENS`. The manifest `style` and
  `color` fields do not change. The internal bridge
  `src/internal/terminal-render/mode-style.ts` is deleted.
- 2026-10-31: Config and logging import no CLI or UI code (S26). The env
  and config key names for system-prompt overrides are core config data
  (`src/config/system-prompt-override-keys.ts`); the CLI flag names stay in
  `src/cli/system-prompt-override-flags.ts`. `SubmittedAtStyle` and
  `normalizeSubmittedAtStyle` moved from `src/ui/` into `src/config/config.ts`.
  The net-dbg logger reads neither env nor config: the network client
  resolves the level once and passes it to `createNetDebugObserver({ enabled })`.

- 2026-10-31: `--debug` (`DEBUG=1`) output is Debug-severity diagnostics, not
  stderr text. It lands in the session log file, and on stderr with
  `MINIMAL_AGENT_LOG_STDERR=1`. `MINIMAL_AGENT_PREFLIGHT_DEBUG` is gone: a
  preflight adapter failure is always a Debug diagnostic.

- 2026-10-31: `AgentCore` is the one agent loop. The legacy `Agent` class
  (`src/agent/agent.ts`), its re-exports, and the unused legacy-to-canonical
  bridge loop in `adapter-legacy.ts` are deleted. Engine tests build
  `AgentCore` through the production factory with `buildTestCore`
  (`src/test-utils/test-core.ts`).

- 2026-10-31: Docs and metadata match the tree. The package description
  says "agent engine", not "terminal agent harness". The provider standards
  use `ma-llm-<name>-plugin` paths in the plugins repo. The provider
  decoupling doc reports current ratchet counts (I2 and I3 baselines empty)
  and records the plugin move (Wave G) as done. README and AGENTS.md drop the
  removed legacy transport env var and the old in-core provider plugin layout.

### Removed

- 2026-11-21: **BREAKING: remove the tool-output-conventions system-prompt part.**
  Removed: the tool-output-conventions system-prompt part, its slot, the
  `--system-tool-output-conventions` / `-file` / `--no-` flags, the env vars
  and the config keys. Breaking: old flags now fail as unknown flags; the
  system prompt bytes change (one prompt cache miss).
  - The startup systemHash changes. The first resume of an old session shows
    the drift warning one time. After that, the hash does not depend on the
    blob-store setting.
  - A manifest that declares the slot `toolOutputConventions` now fails
    `systemPromptBase` validation, and the diagnostic names the slot. The
    `prompt.system_base_data_invalid` diagnostic now has the attrs
    `pluginId`, `field` (`systemPromptBase`, `identity` or `slots`) and
    `slot` (the first unknown or duplicate slot, when there is one).
  - An old `<sid>.profile.json` that has the `toolOutputConventions` part
    still loads. The parser ignores that part (`REMOVED_PART_NAMES`, as for
    `loopSafety`), and a rewrite drops it.
  - `SystemPromptSlot` is now only `"instructions"`. The
    `text.system.toolOutputConventions` contract is removed.
  - The `toolOutputConventions` override part is removed from
    `SystemPromptOverrides`, `StartupProfilePartName` and `SystemSlotId`.
  - The config keys `systemPrompt.toolOutputConventions(File)` and the env
    vars `MINIMAL_AGENT_SYSTEM_TOOL_OUTPUT_CONVENTIONS(_FILE)` are removed.
  - `blobStoreEnabled` is removed from `SystemPromptPartsContext`,
    `ToolExecutor`, `ComputeStartupHashesInput` and
    `InstructionsBlockOptions`. Only the removed part used it.
  - The harness behavior stays: blobs are still written, and the raw-output
    footer and the output-preview annotation still exist.

- 2026-11-20: **BREAKING: reflection checkpoints (loop safety).** Core
  no longer adds a reflection checkpoint every N tool rounds, waits no
  cooldown, and reads no `<ma::agent::reflection-ack>` tag. A plugin
  (disabled by default) can add the feature later with the generic hooks
  above. Removed with no alias:
  - the `loopSafety` system prompt slot. `SystemPromptSlot` is now
    `"instructions" | "toolOutputConventions"`. The
    `text.system.loopSafety` contract is gone.
  - `SystemPromptPartsContext.reflectionInterval` and
    `reflectionCooldownMs`, and the same options of the instructions
    block and of `resolveSystemPromptForModel`.
  - `AgentCoreConfig.reflectionInterval`, `reflectionCooldownMs` and
    `reflectionCheckpointRounds`, and `AgentCore.getReflectionCooldownMs()`.
  - the `reflectionGate` host port (`ReflectionGatePort`).
  - the synthetic kinds `runtime.reflection_checkpoint` and
    `runtime.reflection_ack_result`, the `reflection_ack` turn notice, and
    the `reflection-ack` pseudo-tool.
  - the config keys `loopSafety` and `loopSafetyFile`, and the env vars
    `MINIMAL_AGENT_SYSTEM_LOOP_SAFETY` and
    `MINIMAL_AGENT_SYSTEM_LOOP_SAFETY_FILE`.

- 2026-11-01: (S24, S29) `ToolTranscriptFormatter`, `PLAIN_TOOL_TRANSCRIPT`,
  `CodeHighlighter`, `CodeHighlightRequest`, `UnifiedDiffColors`,
  `UnifiedDiffHighlightRequest`, `ToolPresentation`, `ToolHeaderRowsOptions`,
  `ToolPreviewOptions`, and `StreamedTailOptions` from
  `./host-kit/tool-executor-adapter`. The `presentation`, `writeTranscript`,
  `transcriptFormatter`, `codeHighlighter`, and `toolTimeTracker` deps of
  `ToolExecutorAdapter` and `buildAgentCore`. `ToolRegistryAdapter.presentation()`.
  `ToolExecResult.display`. `plainDiffDisplay` from `./host/diff`.
  `DerivedDisplay` from `./host/session-replay-sidecar`. The `presentation`
  argument of `SessionStore.appendToolResult` and of the session
  persistence adapters.
- 2026-11-01: **BREAKING** (decision 39). The plan OAuth client left core.
  `./host/auth` keeps only the `AuthResult`, `TokenAuthResult`, and
  `ProviderNativeAuthResult` types and `legacyAuthToProviderAuth`. Removed:
  `ANTHROPIC_PLAN_OAUTH`, `getAuth`, `GetAuthDeps`, `readCredentials`,
  `writeCredentials`, `clearCredentials`, `refreshAccessToken`,
  `getOauthRefreshConfig`, `OAuthRefreshConfig`, `TokenRefreshResult`,
  `CredentialsData`, `credentialsToSecrets`, `secretsToCredentials`. The
  provider plugin owns login and refresh through `ProviderPlugin.oauthLogin`.
  It uses the same store key, so stored credentials load with no change. Use
  `resolveStartupAuth` (`./host/provider-auth`) to resolve auth, and
  `clearProviderCredentials` or `clearAllCredentials`
  (`./host/auth-strategies`) to log out. The `llm:complete` host capability
  now resolves the credential of the model's own provider. Before, it always
  read the plan OAuth entry. The provider-token baseline is empty.

- 2026-11-01: BREAKING (decision 38, S37). `ItemStartedEvent.label` is
  removed from the `AgentEvent` type. Read `toolName`. An in-process sink
  no longer gets `label`. The json and stream-json output keeps `label`
  byte-for-byte: `serializeEvent` and `serializeStreamJsonLine` add it back
  on a `tool_use` `item_started`, just before `toolName`.

- 2026-11-01: BREAKING (S37). The UI callbacks are removed from
  `AgentCore.run` and `Session.run`. Use events and ports instead:
  - `onThinkingChunk`: the `thinking_delta` event.
  - `onThinkingStart`, `onThinkingStop`, `onTextStop`: the new
    `block_started` and `block_stopped` events.
  - `onNotice`: the `notice` event. The core no longer writes a plain
    notice line to a transcript. A text host prints
    `formatTurnNoticePlain(event.notice)` itself.
  - `drainQueuedUserText`, `onQueueInject`: the `inputQueue` host port
    (`take`, `injected`), given when the session or core is built. The
    loop also emits a `user_message` event with `queued: true`.
  - `beforeReflectionCheckpoint`: the `reflectionGate` host port.
  `TranscriptSink`, `TranscriptLine`, and `AgentCoreConfig.transcriptSink`
  are removed. `RuntimeCoreDeps.transcriptSink` is removed. The per-run
  `askUser` option stays. On `SendOptions`, `onThinkingStart`,
  `onThinkingStop`, and `onTextStop` are replaced by one
  `onBlockEdge(edge)` hook that `AgentCore` sets itself. A host value for
  it is dropped. The internal `truncationNotice` prompt helper is renamed
  `truncatedOutputNotice`.
- 2026-11-01: The CLI moved to minimal-agent-cli. Core is a library. S34
  Phase 4 deleted the terminal host from core: `src/index.ts`, the
  `minimal-agent` wrapper, `package.json#bin`, the `start` script, and the
  `src/host`, `src/cli`, `src/ui`, `src/input`, `src/terminal`, and
  `src/e2e` folders. It also deleted the abort bus, the stderr log sink,
  safe-stdout, three of the four `src/internal/terminal-render` bridge
  files, `src/test-utils/fake-terminal.ts`, and `src/session/draft-store.ts`
  (no importer in core or the CLI). The migration manifest and its scan and
  test are gone too: nothing leaves core now. The core-to-host import
  ratchet is now 0 with no exception. The direct-write ratchet has no allow
  list, and the timer inventory has no `cli` entries.

- 2026-10-31: Round and retry caps. `maxToolRounds`, the tools-disabled
  wrap-up turn, the `tool_rounds_capped` notice, and the emergency-cap
  prompts are gone. The compact summary no longer stops after 3 transport
  retries. The deprecated terminal-less retry sentinels are deleted. The
  two D20 continuation guards stay; they end a turn `truncated`, not the
  run. `simple-send.ts` is gone (`AgentCore.send` sends one attempt itself),
  and the dead `terminalMetrics` port is removed.

- 2026-10-31: Dead UI seams and helpers: `src/sdk/ansi.ts` (no importers),
  the `TranscriptFormatter` and `ToolTranscriptParts` port types (no
  implementer), and `markErrorAsDiagEmitted` / `isErrorDiagEmitted` (never
  set, so the two REPL checks that read them were always false). Output does
  not change.

- 2026-10-14: Model-facing prose follows the writing-style rules. Prompts,
  tool descriptions, truncation notices, compact notes, and loader/error
  strings drop semicolons, em/en dashes, unicode arrows and ellipses, and
  filler words. The compact prompt drops shout-case. `truncationNotice` now
  reads `..., N/M lines, cut at byte ...` (comma, not semicolon). No behavior
  change. `src/prompts/prompt-audit.test.ts` now enforces no semicolons, no
  emoji, no sycophancy or signposting phrases, and no `---` before a heading.
  It masks code fences, inline code, and URLs first. Work by Edward
  (`dc78a09d`).

### Fixed

- If a Bun upgrade removes the running executable, source runs now look for a trusted Bun on `PATH` before starting child agents or scripts.

- 2026-11-27: **A tool_result image reaches an OpenAI Chat model.** New
  subpath `./plugin-api/llm/tool-result-media` with `hoistToolResultMedia`
  and `TOOL_RESULT_MEDIA_TEXT`. A text marker takes the place of each media
  block of a tool result, and the media move after the tool results. A run
  of `role:"tool"` messages gets ONE user message after the last one.
  `buildOpenAIChatBody` uses it, so the image goes as `image_url` in a user
  message after all the tool messages.

- 2026-11-27: **Side calls use the credential of the session.**
  `llm.request()` and `llm.complete()` (the title plugin) used the store
  default credential of the provider (the auto name with the lowest
  number), not the credential that the session pins. With 2 stored
  credentials of one provider, the API could refuse the title call with
  HTTP 403. The name now comes from the session scope target, else from
  the new `BuildHostOptions.target` (the loader passes its
  `targetSource`). A scope target wins, and a scope with no name does not
  read the host target. The name counts only for the provider of the
  model. Both calls also set `SendOptions.credentialName`, because the
  transport reads the store again. `LlmSideDeps.resolveAuth` gets an
  optional 3rd arg, and `LlmSideDeps.sessionCredentialName` is new. No
  target or no name: the provider default, as before.

- 2026-11-20: **Wave hooks: `tool.willInvoke` and `tool.didInvoke`.** In a
  wave, `tool.willInvoke` now runs for a call only when the call can start
  right after it: a wave call gets its run slot before its admission (new
  optional gate `ToolCallGates.beforeAdmission`). An abort while a call
  waits for a slot gives "tool aborted by user" with no hook. A slow human
  approval now holds one run slot. `tool.didInvoke` now runs only for a
  call whose result is saved: a loop failure just after the post-run
  section goes to a waiting call no longer runs its `tool.didInvoke` and
  blob write. Cap 1 and the serial path do not change. See
  [`changes/2026-11-20-wave-hook-fixes.md`](changes/2026-11-20-wave-hook-fixes.md).

- 2026-11-20: The tool outcome golden no longer depends on the temp dir
  length (it failed on Linux): the test moves `bodyEnd` and the annotation
  offsets to the `<ROOT>`-scrubbed text. Golden offsets updated.

- 2026-11-18: `bun.lock` is regenerated to match `package.json`. It was last
  written on 2026-11-07 and held the config pin `4448bfa` and the old tool
  versions (Biome 2.5.15, oxlint 1.88.0, `bun-types` 1.4.3), so
  `bun install --frozen-lockfile` failed in a standalone clone. Nothing found
  it, because an install inside the umbrella monorepo is the root workspace
  install and never reads this file. No dependency in `package.json` changes.
  The umbrella `bun run pins:check` now compares the two files.

- 2026-11-11: provider-correct structured output format. `CanonicalRequest`
  gets `purpose?: "title"`. The Anthropic builder treats a request as a title
  probe only by that marker. Before, every `json_schema` request with no
  tools counted as a title probe, so a user schema run lost the default
  effort. `output_config.format` is now exactly `{ type, schema }`, and a
  `strict` tool sends `strict: true`. OpenAI Chat sanitizes
  `json_schema.name` (default `"output"`) and sends `strict: true` only when
  the request asks for it and the model has `structuredOutputs`.

- 2026-11-01: BREAKING (decisions 11, 34). A session with no person never
  waits for an ask. `SessionOptions.askUserFallback` now defaults to
  `"none"`. With no `ports.askUser` and no per-run `askUser`, a preflight ask
  resolves at once. Core emits an `ask_denied` notice and a
  `preflight.ask-denied` diag event, and sends the request unchanged. Before,
  the default `"registry"` waited for `session.answer` with no deadline. A
  host that answers asks through `session.answer` must now pass
  `askUserFallback: "registry"` and the new `askDeadlineMs`. Without
  `askDeadlineMs`, `openSession` throws. On the deadline, the ask resolves
  with its `isDefault` option. With no default option it resolves `null` (a
  decline, which cancels that send). A `session.ask-deadline` diag event
  records it. `PendingAskRegistry` now takes a required
  `{ deadlineMs, onDeadline? }` options object.

- 2026-11-01: synthetic tool results are persisted (decision 31, WP-17c). A
  tool result that core makes itself, with no tool run (the note for a tool
  call a kill cut off, and the result of a call an abort skipped), now reaches
  the session log in hosts whose `appendToolResult` does nothing (the CLI).
  Before, the pair lived in memory only, so a second `--resume` dropped the
  cut-off `tool_use`. New optional port method
  `SessionPersistence.appendSyntheticToolResult`. `SessionPersistenceAdapter`
  implements it. Without it, core calls `appendToolResult`.
- 2026-11-01: loader diagnostics with many sessions (S20). With two sessions on
  one plugin loader (web does this), the diagnostics of a run reach the log of
  that run's session. Before, the last attached session got all of them.
  `Session.run` sets a run scope (`src/diagnostics/run-scope.ts`, with
  `AsyncLocalStorage`). Outside a run, the loader reports to the one attached
  session, or to its runtime-level handle when two or more are attached.

- 2026-11-01: net-dbg `warnLoggerErrorOnce` latched once for each process. So
  only the first session that had a logger failure got the warning. The latch
  is now per diagnostics handle. Each session handle gets one warning (WP-09c).

- 2026-10-31: host mode (`--host-mode <id>`) review fixes.
  `HostRuntime.getEffort` reads the live session after `setModel` resets
  the effort (before, it showed the stale boot value).
  `HostSession.run` applies the `turn.willStart` chain like the one-shot
  run. A halting hook stops the turn with the `turn.blocked` error.
  A second `SIGINT`/`SIGTERM`, or no end 5 s after the first, now ends
  the process, so a stuck entry cannot block shutdown. The `<id>` after
  `--host-mode`, and every later arg, is no longer read as a prompt.
- 2026-10-31: `AgentCore.setModel` accepts an id with a `[1m]` / `[2m]`
  suffix. It looks up the base id and stores the raw id. Before, it threw
  "unknown model", also on a re-select of the current `[1m]` model.
- 2026-10-31: stream-json exits through `process.exitCode`, so a slow pipe
  reader keeps the last lines. On a paused or failed run, the event-stream
  route called `process.exit(1)` right after the last line. With a slow
  reader, Bun dropped the queued tail, including `run_finished`: measured
  5 of 5 runs at 1 MB and at 4 MB, 0 of 5 at 70 KB. The route now sets the
  exit code and returns, and the process ends by itself with code 1. The
  json route uses the same path. The text route does not change.
  `main().catch` in `src/index.ts` still calls `process.exit(1)` after
  writing the failure lines. Those lines are small, but large output
  written before such a failure keeps the same risk. A follow-up covers it.

- 2026-10-31: a non-interactive `--resume` no longer prints the human
  resume header and history replay to stdout. The old check matched only
  the literal `--prompt` flag, so a positional prompt or `-` (stdin) still
  printed them before the first JSON line of a stream-json run. The check
  now reads the parsed prompt source, the same value that picks the REPL
  path. The interactive resume does not change.

- 2026-10-31: `bun test` runs the whole suite. `EditorController` quit paths
  called `process.exit(0)`, which ended `bun test` early with exit 0, so CI
  reported green on a partial run. Quit paths now call an injectable
  `exitFn`, and `bunfig.toml` preloads `src/test-utils/guard-process-exit.ts`,
  which makes a direct `process.exit` throw inside tests.

- 2026-10-04: Built-in tools accept Cursor-shaped `path` (Read/Write/Edit) and
  still reject missing or mistyped required fields before filesystem, locks,
  mode, or hooks run. Canonical `file_path` / `content` win over aliases.
  Invalid canonical values do not fall through. Write still keeps the
  `contents` alias and Glob still keeps `glob_pattern` / `target_directory`.
  Plugin and custom tools are not remapped. File-lock wiring moved to
  `src/tools/file-lock.ts` so `tools.ts` stays under the line cap. Coverage in
  `src/tools/tool-input.test.ts`. Work by George (`cb1ff578`).

- 2026-10-01: `/compact` no longer hangs on Anthropic OAuth (plan) auth.
  Found by Janice (`4dce3e26`), fixed by Debra (`ececd7f8`).
  - Root cause: local and remote compaction sent a bare summary system prompt.
    Plan auth needs the provider's billing and Claude Code identity preamble,
    so Anthropic answered a fake `rate_limit_error` 429. Compact retried tagged
    transport errors forever, so `/compact` hung on the slow backoff curve.
  - Fix: build the compact `system` through the active provider plugin's
    `resolveSystemPrompt`, the same path live turns use. Cap tagged transport
    retries in the local summary at 3, then fall back to the stub checkpoint.
  - Coverage in `src/agent/run-compact.test.ts`.

- 2026-09-15 (this session): system-prompt resolution is scoped to the
  selected provider. Bare model ids claimed by several providers (e.g.
  `claude-opus-5` by anthropic and opencode-zen) used the global
  last-write-wins entry, so the wrong plugin hook ran and the Anthropic
  billing preamble never shipped. OAuth then got a bare 429. Fix threads
  `providerId` through `resolveSystemPromptForModel` (agent, agent-core,
  startup hashes) with global fallback. Coverage in `system-prompt.test.ts`.

- 2026-09-02 (this session): Write accepts Cursor-shaped alias `contents` for
  `content` and rejects a missing or non-string body with a field error instead
  of `Bun.write(...): expects a Blob-y thing to write`. Empty `content` still
  creates an empty file. Replay diffs (`deriveWriteDisplay`) resolve through
  the same seam. Coverage in `write-input.test.ts`.

- 2026-08-21 (this session): Large multi-line pastes no longer stack ghost
  editor frames (`ASK ❯ ─── ^ N more lines` rows) into scrollback. Two
  defects compounded: the renderer wrapped content at `output.columns`
  while the compositor's erase walk-up re-measured at its own
  `effectiveColumns()` (which falls back to `$COLUMNS`), so PTY wrappers
  with broken WINSZ propagation (asciinema, script(1)) desynced erase
  geometry and each repaint committed the previous frame; and every stdin
  chunk of a paste burst painted a full frame synchronously. Fix: the
  controller pins its resolved cols on the compositor (`setDrawColumns`)
  as the single source of truth, and paste bursts coalesce to one trailing
  repaint. Regression coverage at unit level (FakeTerminal scrollback,
  env-fallback + cols-disagreement seams) and integration level (real
  `Bun.Terminal` PTY with disagreeing COLUMNS). Commit `ff34290`.

- 2026-08-18 (this session): Peer HTTP/2 `RST_STREAM` (`HTTP/2 stream aborted`)
  is tagged `network_error` and retried instead of stopping the turn. Cursor
  bidi keep-open streams hit Node's `aborted` event; that throw was untagged,
  so `withRetry` treated it as a bug. User `AbortError` still propagates.

- 2026-08-18 (this session): Glob accepts Cursor-shaped aliases (`glob_pattern`,
  `target_directory`) and rejects a missing or non-string pattern with a
  field error instead of `Glob.constructor: first argument is not a string`.

- 2026-08-17 (this session): `--effort --fast` no longer treats `"--fast"` as
  the effort level (`effort "--fast" is not supported`). `--effort` now
  requires `low|medium|high|xhigh`; a following flag errors with
  `Got "--fast"` and hints `--effort <level> --fast`. `--fast` stays an
  independent speed flag.

- 2026-08-13 (this session): Host-owned editor picker regression coverage now
  matches the Picker primitive's violet `▌` selection marker, keeping the new
  prompt/history overlay tests aligned with the shared queue-style rendering.

### Fix: Human-paced Escape gestures and queue-style pickers

---
id: "2026-08-10-escape-picker-interactions"
type: fix
status: landed
created-at: "2026-08-10T08:31:42-0400"
updated-at: "2026-12-25T10:29:21-0500"
---

Double Escape now permits a human-paced 500ms interval while preserving the
single-Escape abort route. Generic picker selections reuse the queue's dark
violet full-width bar, violet marker, and high-contrast text.

### Fix: mdstream fence bodies invisible on raw-mode TTYs

---
id: "2026-08-09-raw-mode-mdstream-fence-paint"
type: fix
status: landed
commits: ["7cf4357"]
created-at: "2026-08-09T17:01:24-0400"
updated-at: "2026-12-25T10:29:21-0500"
---

Raw-mode stdin clears `ONLCR`, so mdstream's bare `\n` left the cursor mid-row
after styled fence lines and painted the next border (or the next line) at the
wrong column: empty `── bash ──` boxes with the body seemingly missing.
`Compositor.writeStream` / `flushStream` now normalize LF → CRLF on TTY writes,
treat mdstream's `\r\x1b[K` erase as a redraw clear for `streamCol`, and the
REPL formatter sink keeps one structural trailing newline with the chunk body
(only extra blank separators stay held). Regression coverage in
`compositor-mdstream.test.ts` / `compositor.test.ts`. Observed on Judy
`64a910f8` (net-dbg and transcript still had the filled fence).

### Feat: Session dump artifact paths

---
id: "2026-08-09-session-dump-artifact-paths"
type: feat
status: landed
created-at: "2026-08-09T20:34:40-0400"
updated-at: "2026-12-25T10:29:21-0500"
---

`--dump-paths` reports the computed transcript, session sidecar, blob, index, and
network-debug paths for a saved session without changing the default transcript
format. Path resolution follows `MINIMAL_AGENT_HOME` and reports artifact status.

### Feat: MA-394837 agent loop SDK refactor enabling wave

---
id: "2026-08-07-ma-394837-sdk-refactor-enabling-wave"
type: feat
status: landed
commits: ["9596da8", "0bf68cc"]
created-at: "2026-08-07T13:45:26-0400"
updated-at: "2026-12-25T10:29:21-0500"
---

Repointed production imports off the legacy `agent.ts` barrel onto SDK owners
(`runRepl`, ANSI `c`, tool-lifecycle payloads), extracted
`src/sdk/conversation-history.ts` and `src/sdk/tool-lifecycle.ts`, added the
TypeScript-7 AST `sdk-port-boundaries` scanner (genuine-Node child with
NODE=bun rejection; exported-but-explicitly-unstable `typescript/unstable/*`
exact-pinned to 7.0.2), and characterized `InteractiveSession` reflection /
transcript seams. Core README reframed as presentation-free SDK; the terminal
client is being moved to `minimal-agent-cli` (transitional entrypoint until
Program 3B cutover). Follow-ups before merge (file-tracking lane): recordedAt-vs-file-order
replay, same-ms mtimeNs detection.

### Chore: Husky, Commitlint, and CI Action bumps

---
id: "2026-08-05-husky-commitlint-ci"
type: chore
status: landed
created-at: "2026-08-05T11:30:00-0400"
updated-at: "2026-12-25T10:29:21-0500"
---

Conventional Commits enforced locally via Husky `commit-msg` → Commitlint
(`commitlint.config.js`, `prepare` → `husky`) and in GitHub Actions via a
`commitlint` job (`bun run commitlint:last` on push; PR range lint). The same
hook runs agent-gated `scripts/check-agent-coauthor.sh` when
`MINIMAL_AGENT_SESSION_ID` is set (humans unaffected). Workflows use
`actions/checkout@v7` and `actions/upload-artifact@v7`; install steps set
`HUSKY=0`.

### Fix: Tool output mega-line / TUI flood caps

---
id: "2026-08-05-tool-output-mega-line-caps"
type: fix
status: landed
created-at: "2026-08-05T11:00:00-0400"
updated-at: "2026-12-25T10:29:21-0500"
---

Hardens buffer, model, blob, and TUI layers against single mega-lines
(minified bundles). Bash/Grep drain 512 KiB, universal per-line clamp
8,192 chars, `_raw` blob 256 KB, TUI preview width 200, streamed tail
never word-wraps raw mega-lines. Read image/`blocks` paths untouched.

### Fix: Resume credential pin scoped to session provider

---
id: "2026-08-01-resume-credential-pin-provider-scope"
type: fix
status: landed
created-at: "2026-08-01T15:25:00-0400"
updated-at: "2026-12-25T10:29:21-0500"
---

`--resume` no longer applies `meta.credentialName` when the effective
provider differs from the session's `meta.provider`. Credential names are
per-provider store keys; a grok pin on a cursor override previously fataled
with "no credentials for provider cursor" even when cursor was logged in.
Mismatch skips the pin via `diag.warn("auth.resume-pin", …)` (buffered
through the scrollback sink so the startup tree does not tear) and uses
the new provider default. Legacy sessions without `meta.provider` still
reuse the pin. Covered by `resolve-credential-name.test.ts` (pin gate) and
`provider-boot.test.ts` (diag emit, no mid-banner `console.error`).


### Feat: Lifecycle policy seams + InteractiveSession on AgentCore

---
id: "2026-08-01-lifecycle-policy-seams"
type: feat
status: landed
created-at: "2026-08-01T12:00:00-0400"
updated-at: "2026-12-25T10:29:21-0500"
detail: "docs/hooks.md"
---

Typed `PolicyDecision` / `LifecyclePort` (DIP); host `LifecyclePortAdapter`
maps HookBus chain/async channels. Wired emits: `tool.willInvoke` (after mode
gate), `message.willSend`, `tool.didBatch`, compact, session/cwd/instructions,
`subagent.willSpawn`. Production REPL/`--prompt` uses Tier-2
`InteractiveSession` over `AgentCore`. Headless `turn.willStart` parity.
Docs: `docs/hooks.md`. Reference plugin: `ma-policy-ref-plugin` (disabled).

### Fix: OpenAI Chat thinking_stop before first text (orphaned response prefixes)

---
id: "2026-07-30-openai-chat-thinking-stop-before-text"
type: fix
status: landed
created-at: "2026-07-30T18:11:00-0400"
updated-at: "2026-12-25T10:29:21-0500"
---

DeepSeek Chat Completions transition chunks carry both the first visible token
and `reasoning_content: null` (e.g. `content:"Pre"`). The translator emitted
`text_delta` before `thinking_stop`, so the REPL's `onThinkingStop` blank-line
separator landed mid-word — orphaned bright prefixes (`Pre` / `Plug` / `All`)
in scrollback while JSONL stayed correct (session `19b57514`).

Fix: handle reasoning before text; close any open thinking block before
`text_start` / tool-call deltas (same order as Ollama). Canonical
`plugin-api/src/llm/openai-chat.ts`; plugins vendored copies synced.
Regression tests in `openai-chat.test.ts` + fixture order assert.


### Fix: Grok false mid-stream `stream_idle` from billing / shared request ids

---
id: "2026-07-24-stream-idle-billing-isolation"
type: fix
status: shipped
created-at: "2026-07-24T02:50:00-0400"
updated-at: "2026-12-25T10:29:21-0500"
commits: ["ff4a1ab", "7c91bc7", "bf35061"]
---

Grok OAuth turns often logged mid-stream `stream_idle` ~30s after headers when a
concurrent `GET /v1/billing` shared the LLM stream's request id and lifecycle
hooks — billing JSON ended pre-stream and armed the wrong idle clock. Separate
from real upstream silence (e.g. mid tool-arg pauses), which still trips at 30s.

Fix: request-local lifecycle at the NetworkClient body tap; `bindPrimaryStreamRequest`
gives unique wire ids and attaches activity/watchdog only to the primary stream
(SSE/NDJSON/connect+ at headers, or `llm-stream` policy tag); denylist billing /
OAuth / quota labels; single-fire stall diagnostics; Notice-level retry recovery
so TUI warn slots clear. Mid-stream idle stays 30s (thinking-open 5 min).


### Fix: explicit `protocol: "h2"` NetworkClient routing (Cursor Connect)

---
id: "2026-07-24-explicit-h2-network-routing"
type: fix
status: shipped
created-at: "2026-07-24T02:30:00-0400"
updated-at: "2026-12-25T10:29:21-0500"
---

`NetworkClient.request({ protocol: "h2" })` always selects a registered
`Http2Transport`, even when `MINIMAL_AGENT_TRANSPORT=fetch` makes fetch the
process-wide primary. Without an always-registered h2 map entry, explicit pins
silently fell through to fetch — unusable for Cursor AgentService/Run
Connect/protobuf streaming (Bun fetch is malformed on that stream; host
Http2Transport is node:http2).

Also: `close()` tears down every distinct configured transport (including the
always-on h2 pool); protocol pins and `allowFetchFallback: false` never
fallback to fetch; request `transportHint` reflects the transport that will
actually serve the call (net-dbg accuracy). Focused tests cover pin-under-fetch
and exactly-once multi-transport close.


### Fix: scrub embedded `data:*;base64` URIs in tool text (token waste)

---
id: "2026-07-23-embedded-payload-scrub"
type: fix
status: shipped
created-at: "2026-07-23T16:41:00-0400"
updated-at: "2026-12-25T10:29:21-0500"
---

Whole-body binary-guard does not catch base64 **inside** otherwise-valid UTF-8
(e.g. Fetch markdown with inlined `data:image/png;base64,…`). New pure scrub:

- `src/tools/embedded-payload-scrub.ts` — continuous data-URI base64 above 256
  chars → `<ma::agent::redacted-asset …/>` + `<ma::agent::context-sanitizer …/>`.
- `tool-round` runs scrub **before** transcript paint; pre-scrub body kept for
  blob recovery (`rawForBlob`). Skips `binary: true` and multimodal blocks.
- `session-dump` re-scrubs so `ma sessions dump` no longer prints megabase64.
- Loader max-lines: `pluginToolDefinitionFromTrigger` moved into
  `loader/helpers.ts` (binary opt-in inject stays).

### Fix: withhold binary tool results from model context (opt-in `binary`)

Tools that return PDF/image/zip-like bodies (Fetch `format: original`,
`cat foo.pdf` via Bash, …) no longer dump UTF-8 mojibake into the model.
Core adds a defense-in-depth guard in `tool-round` plus a schema injection
path for tools that declare `mayReturnBinary`:

- `src/tools/binary-guard.ts` — classify bytes/text, format
  `<ma::agent::binary-result …/>`, inject `binary?: boolean` into
  input schemas, base64 opt-in under a 48 KiB raw cap.
- Plugin-api `ManifestTrigger.tool.mayReturnBinary`; loader injects the
  opt-in arg via `getExtraTools()`.
- `tool-round` rewrites binary string content **before** transcript paint
  and **after** blob capture so the annotation carries a real path; media
  `blocks` (Read images) and user-message document uploads are untouched.

### Feat: editor buffer style spans + `turn.willStart` model rewrite seam

---
id: "2026-07-15-editor-buffer-styles-turn-will-start"
type: feat
status: in-progress
created-at: "2026-07-15T01:45:31-0400"
updated-at: "2026-12-25T10:29:21-0500"
---

Host support for live input highlights and dual-representation user text
(e.g. intercom `@`-mentions):

- **`editor.buffer.styles` channel** (`broadcast-sync`): plugins emit
  `{spans: [{start, end, style}]}` with code-point offsets into
  `buf.toString()` (`\n` counts as 1). Host calls
  `EditorController.setBufferStyles`. Empty spans clear.
- **`EditorRenderer`**: optional `styles` / `setStyles` paint SGR around
  matching ranges without shifting cursor or wrap math. Styles bake into
  submit `commitLines` so scrollback keeps the highlight.
- **`turn.willStart` chain** (payload `{text}`): REPL queue-drain emits
  before `agent.run(text)`. Listeners may rewrite model-facing text or
  `{halt: true}` veto. Scrollback still uses original `commitLines`.

First consumer: `ma-intercom-plugin` peer `@`-mentions.

### Fix: never-give-up terminal-less recovery + thinking-aware stream idle (Grok / OpenAI Responses)

---
id: "2026-07-12-never-give-up-terminal-less-thinking-idle"
type: fix
status: shipped
created-at: "2026-07-12T13:34:39-0400"
updated-at: "2026-12-25T10:29:21-0500"
incidents: ["1a142f42", "37b74c04"]
commits: ["15c295c", "cbcf119", "dc020a2"]
research: "private/retry-fix/PROGRESS.md"
agents: ["a13e2942", "6faa19ac", "8f604191", "1ede4282", "8ea18cae", "4b74ea60"]
---

Grok high-effort reasoning streams that paused more than ~30s mid-think were
idle-aborted by the provider-neutral watchdog, then mis-tagged as
`stream_closed_without_terminal` when the aborted body drained without a
terminal SSE event. The post-`15c295c` / `cbcf119` policy then took **one**
near-zero pre-effect transport retry and **`failTurn`**, hard-stopping the
agent with `OpenAI Responses stream closed without a terminal event
(truncated)` (session `37b74c04`, ~33s elapsed, `saw-reasoning: true`,
`completedToolCalls: 0`). That violated the harness principle that multi-day
agentic runs must outlive transient transport EOF without a human re-prompt.

**Watchdog** (`src/llm/transport/watchdog.ts`):

- While a thinking/reasoning block is open, idle budget is **5 minutes**
  (`DEFAULT_THINKING_IDLE_TIMEOUT_MS`), not the ordinary 30s
  `streamIdleTimeoutMs`. After `thinking_stop`, the ordinary idle applies again.
- If the watchdog has already set an abort reason (`stream_idle` /
  `attempt_too_long`), it **throws that tagged error and does not yield** any
  further events — so a synthetic adapter `stream_closed_without_terminal` on
  quiet drain cannot replace a real idle classification. Idle stalls stay on
  the forever **fast** retry curve.

**Pre-effect terminal-less policy** (`attempt-progress.ts` + `retry.ts`):

- **No completed tools** (empty or mid-reasoning / mid-stream with no closed
  tool_use): retry **forever** with polite capped exponential backoff (max
  5 min). Empty closes use a short base; midstream (saw reasoning or text)
  uses a multi-second base with a **≥1s floor** so the first retry cannot
  collapse to `after 0.0s` thrash. Only the caller's AbortSignal (Esc) stops
  the loop — no `failTurn` budget.
- **≥1 completed tool**: still **never re-POST** the same request body
  (`continueTurn` / bridge salvage). That remains the side-effect safety
  boundary from `15c295c`.
- Partial-text salvage and one local agent continuation from `cbcf119` are
  unchanged (bridge returns `end_turn` with preserved text when `sawText`
  without throwing into `withRetry`).

Diag curves: `terminal-less-empty` and `terminal-less-midstream` (replacing
the old one-shot `terminal-less-bounded` + `api.retry-terminal-less-stop`
fail path for pre-effect closes).

**Commits:** `15c295c` (post-tool salvage), `cbcf119` (mid-text continuation),
`dc020a2` (this never-give-up + thinking-idle fix).
Research handoff: `private/retry-fix/PROGRESS.md`. Restart the running agent
process to pick up the binary.

### Feature: AGENTS.md auto-load (`agents-md` plugin + `--no-agents-md`)

First-party plugin `ma-agents-md-plugin` (extended plugins repo) now loads
[AGENTS.md](https://agents.md) into the system prompt at session start: global
from the resolved agent home (`MINIMAL_AGENT_HOME/AGENTS.md`), then project from
`<cwd>/AGENTS.md`. Injection uses the standard `promptFragments` path, so both
the legacy `Agent` loop and modern `AgentCore` (`PromptContributorAdapter`)
receive it. Core adds a convenience disable flag:

- `--no-agents-md` / `--no-agents` (aliases for `--disable-plugin agents-md`)
- `MINIMAL_AGENT_NO_AGENTS_MD=1`

Also documented in `--help`. Config: `plugins["agents-md"].enabled = false` or
per-source `global` / `project` / `maxBytes`.

### Feature: system-prompt overrides (`--system-*` flags, env, config)

Every model-facing part of the system prompt can now be replaced or omitted at
startup: the whole core prompt (`--system-prompt`), the neutral identity, the
base instructions, the loop-safety paragraph, the tool-output-conventions
paragraph, the session-context block (plugin prompts), and the provider preamble.
Each part has a `--system-<part>` (inline text), `--system-<part>-file` (path),
and `--no-system-<part>` (omit) form; an empty string also means omit. The same
parts are configurable via `systemPrompt.*` in `config.jsonc` (a `false`/`null`
value means omit, a string means replace, a `*File` key names a file) and via
`MINIMAL_AGENT_SYSTEM_*` env vars. Precedence is CLI > env > config > default.

The design is a single shared tri-state override model
(`src/llm/system-prompt-overrides.ts`: `default | replace | omit`) resolved once
at startup and threaded identically into the legacy `Agent`, the modern
`AgentCore`, and the resume-drift `computeStartupHashes` — applied in exactly one
place (`resolveSystemPromptForModel` + `buildInstructionsBlockText`), so both
runtimes and the hash stay byte-consistent. With no overrides, the output is
byte-identical to before (cache-key stable). Safety: the provider preamble is
server-validated on some plans (Anthropic OAuth), so replacing/omitting it is
refused unless `--unsafe-system-prompt-overrides` is passed; conflicting flags
and missing `--system-*-file` paths fail fast at startup with exit 2; and
`--system-prompt` replacing the whole body ignores the individual part overrides
(the provider preamble is unaffected). No model-facing prose is hardcoded in
TypeScript — only flag names, keys, and error strings.

### Feature: `--output-format {text,json,stream-json}` on the modern agent core

Non-interactive runs (`--prompt`, `-`, a bare positional) can now select an
output format explicitly. `text` (the default) is unchanged: human progress to
stderr, the final answer to stdout when piped. `json` and `stream-json` both
drive the port-injected `AgentCore` and emit its structured `AgentEvent` stream
as JSON Lines on stdout (`turn_started` → `item_started` → `item_completed` →
`turn_completed`, with `tool_result` carrying the `tool_result.id ===
item_started.id` join for tool turns). `json` is buffered; `stream-json` flushes
each event live and additionally emits token-level `text_delta` and
`thinking_delta` events as the model streams.

`--json` is now a documented alias for `--output-format json`. This changes its
wire output: it previously emitted a single synthetic final-answer line
(`item_completed` with id `"final"`); it now emits the full event stream, where
the answer is the real `item_completed` (itemType `text`) followed by
`turn_completed`. A consumer that read the last line for the answer should
instead take the `item_completed` text event (or the terminal `turn_completed`
for stop reason + usage). `--output-schema` enforcement is unchanged and stays
on the buffered validate-before-stdout path.

### Architecture: provider-decoupling ratchet + first cleanups

New fitness test (`src/architecture.provider-decoupling.test.ts`) enforces
the layering rule: provider-specific code (names, model ids, wire details)
lives in `plugins/<provider>/`, never `src/` core — comments may reference
providers, code may not. Violations must match a frozen, shrink-only
baseline, so new leaks fail CI immediately and cleanups must ratchet the
baseline down in the same commit. First cleanups shipped behind it:
Anthropic media limits moved behind the `ProviderAdapter.mediaLimits` hook
(core falls back to a neutral conservative floor), `--list-models` went
provider-neutral via the new `ProviderPlugin.listLiveModels` hook, the
beta-flag model gates unified into plugin-owned `beta-gates.ts` (both
transports now share one predicate — the drift class behind the fable-5
context-1m bug), and the tool-output redaction allowlist dropped its
vendor-specific header literal for a neutral session-id pattern.

### Feature: Claude Fable 5 in the model catalog

`claude-fable-5` (the public Mythos-class flagship launched 2026-06-09) is now
registered end-to-end: capabilities (Opus-4.8 twin, 1M context, 128K output,
adaptive thinking, effort up to `max`, no fast tier), flat $10 / $50 pricing,
`[1m]` alias, and the `context-1m-2025-08-07` beta on both transports. The
original symptom was a 429 on every OAuth request because the unregistered id
dropped the Claude Code preamble.

### Fix: fast-mode is capability-gated on the legacy transport

`speed:"fast"` (sticky `--fast` / `MINIMAL_AGENT_FAST=1`) used to reach the
wire for models with no fast tier (Fable 5, Sonnet, Haiku), which the server
rejects with 429 "Usage credits are required for fast mode". The legacy client
now consults the model registry's `speedFast` capability and drops both the
body field and the `fast-mode-2026-02-01` beta header (with a diagnostic
warning) when unsupported, matching the canonical transport. SessionInfo's
`fast` line now reflects the CLI flag too (the host mirrors the resolved state
into `MINIMAL_AGENT_FAST`) and cross-checks the capability so it never claims
a fast tier the model lacks.

### Build: scope the test gate to first-party source

`bun test` scanned from the repo root, so it descended into the gitignored,
vendored research clones under `private/` (a copy of `gemini-cli` and others)
that ship their own vitest suites and unresolvable dependencies. The gate
counted ~1300 of those as failures even though every first-party test passed.
New `bunfig.toml` sets `test.pathIgnorePatterns` to exclude `private/`,
`research/`, `work/`, `docs/internal/`, `.swarm/`, and `tmp/`, so the gate now
sees only `src/` and `plugins/` (4588 pass, 10 skip). `private/` is also added
explicitly to oxlint's `ignorePatterns`. No first-party code changed.

Also fixed a flaky assertion in `plugins/memory/cli.test.ts`: the `--limit`
test checked the raw list output with `not.toContain("e1")`, but bullet ids are
base36+hex, so `e1` could land inside a randomly generated id and fail the run
only under full-suite timing. The test now asserts on the body column.

### Feature: oversize images auto-fit instead of being rejected

A 4K screenshot used to bounce with a 400 (`image exceeds 5 MB`). Oversize
images are now downscaled and re-encoded to fit the wire budget before sending:
the long edge is capped at 1568px and a quality/scale ladder brings the encoded
bytes under the cap. New `src/media/transform.ts` (`fitImageToBudget`,
`canTransformImages`, `VISION_LONG_EDGE_PX`). `src/media/limits.ts` now measures
the base64-encoded size (`base64EncodedSize`), the real wire weight, for both
the per-item and per-request caps, and `src/media/resolve.ts` runs the fit pass
(`maybeFit`) and reports what it shrank.

### Feature: native clipboard paste (text and image) on Ctrl+V

`src/media/clipboard.ts` was rebuilt on Bun's native clipboard pipeline
(`Bun.Image.fromClipboard`, plus `clipboardText` / `clipboardImageSync` /
`hasClipboardImage`). The editor (`src/editor-controller.ts`) gained a Ctrl+V
handler that pulls system clipboard text, or a clipboard image routed through
the media interceptor into an `[Image #id]` token, even in terminals where
Cmd+V never reaches the process. When no handler is wired, Ctrl+V inserts no raw
control byte.

### Fix: macOS screenshot paths with Unicode spaces no longer shatter

Dropped or pasted screenshot paths like `Screenshot 2026-05-49.35␏PM.png` carry
a narrow no-break space (U+202F) or no-break space (U+00A0). The media
tokenizer and path detection (`src/media/detect.ts`, `ingest.ts`) now preserve
those code points instead of splitting on them. As a backstop, `src/tools.ts`
self-heals a path whose Unicode space was normalized to a plain space
(`resolveWhitespaceConfusablePath`): Read and Edit resolve the real file instead
of returning ENOENT, and Read notes that it resolved the path.

### Fix: connect-phase network failures retry instead of killing the turn

A failure before the first response byte (TCP connect timeout, ECONNRESET, DNS
EAI_AGAIN, HTTP/2 GOAWAY, "socket hang up") used to stop the agent. New
`src/network/transient-error.ts` classifies these as `network_error` and
`withRetry` (`src/llm/transport/retry.ts`) retries them on the fast curve. User
aborts (Ctrl-C) still propagate untouched. `src/client.ts` also now honors
`x-should-retry: false`, so a deterministic 400 (bad request, oversize image)
propagates at once instead of retry-storming.

### Feature: planning guidance in the system prompt

The `tasks` plugin injects a planning fragment (`prompts/planning.md`) that
tells the model to plan and work in phases with tasks and subtasks. It is
self-gated on `tools.userDefined`, so a model without tool support does not get
the guidance. New `plugins/tasks/handlers/planning_fragment.ts`, wired through a
`promptFragments` entry in the manifest.

### Feature: sub-agent result protocol via a tool, plus context-gated tools

A worker now finishes by calling `ReportResult({summary, artifacts?,
incomplete?})` as its final action. The handler (running in the worker process)
writes the result sentinel deterministically with an atomic temp-then-rename, so
the model never hand-rolls a path or JSON. The completion transport is layered,
best to worst: the `ReportResult` tool call, a manual sentinel write, a
distilled final message, then the `incomplete` floor, so a provider without tool
calling still works. When a worker reports findings but a contracted
`expectArtifacts` file is missing, the supervisor keeps the `incomplete` verdict
but salvages the summary onto the status, so `AgentResult` shows the findings
instead of forcing a transcript dive.

This rides a new general loader feature: a tool handler may export
`available(ctx)` to hide itself from the model's tool list for a turn (and drop
its system-prompt section when its whole tool surface is hidden). Dispatch is
not gated, a hidden tool's handler still runs if invoked, so availability
controls advertisement, not execution. `ReportResult` uses it to stay invisible
to the lead (which has no result path) while workers carry it. New
`plugins/sub-agents/lib/report.ts` + `handlers/report_result.ts`,
`available` plumbing in `src/plugins/loader.ts` and `types.ts`.

## 2026-06-04

### Fix: sub-agent workers inherit the lead's model (no silent downgrade)

Delegating to a built-in specialist silently ran the worker on a cheaper model:
`explorer` dropped to Haiku, `worker`/`planner`/`integrator` dropped to Sonnet,
even while the lead was on Opus. The model-precedence order in
`plugins/sub-agents/lib/service.ts` put the provider's per-role recommendation
(scout→Haiku, balanced→Sonnet, deep→Opus) AHEAD of the lead's own model, so the
"inherit the lead's model" path was dead for the specialists, which is most
spawns. The downgrade also made `incomplete · no deliverable` outcomes more
likely, since a weaker worker drowns on deep work.

Fix makes the role-recommendation rung opt-in. New `resolveAutoTier` reads
`MINIMAL_AGENT_SUBAGENT_AUTO_TIER`; `makeRecommendForRole` returns undefined
unless it is `1`, so workers now inherit the lead's model by default. Precedence
(default): per-spawn `model` → `MINIMAL_AGENT_SUBAGENT_MODEL` → lead's live model
→ omit `--model`. With `MINIMAL_AGENT_SUBAGENT_AUTO_TIER=1` the provider role
recommendation slots back in just below the env override. An explicit per-spawn
model and the env override always win.

Also corrected the model-facing docs that described the cheap default as
intended (`manifest.json` `model` param description, `PROMPT.md`, library/service
comments) and unwrapped the hard-wrapped worker result-protocol template to save
wire tokens. New tests in `runtime.test.ts` and `handler-deps.test.ts`.

## 2026-05-31

### Chore: clear the `bun run check` gate (lint, biome, refactor)

Drove the full gate back to green with zero warnings on the uncommitted feature
drop (sub-agents, schedule, config/usage/model-info plugins, prompt
markdownization, first-run onboarding, usage tracking).

- **oxlint** (1 error + 3 warnings → 0/0): removed an unnecessary template
  expression in `plugins/schedule/lib/box.ts`; replaced a spread-in-`map` with a
  conditional property assign in `PluginLoader.listCommandInfo`
  (`no-map-spread`); classified `src/plugins/loader.ts` into the existing
  `max-lines` override alongside the other large coordinator files.
- **agent.ts back under the line budget by extraction, not exemption.** The
  per-turn attachment / abort-marker / media-ingest / usage-persistence work
  pushed `src/agent.ts` from passing to 820 counted lines. Following the
  documented split pattern, moved `rollbackPendingTurn` and
  `repairOrphanedToolUse` into a new `src/agent/history-repair.ts` (pure
  functions; the `Agent` methods now delegate), with a focused
  `history-repair.test.ts`.
- **biome import-sort**: fixed the `import { abortBus, type AbortReason }`
  ordering in `src/agent/repl-live-area.ts`.
- Gate result: typecheck, lint (0/0), `format:check`, `biome:check`,
  `docs:check`, and `bun test` (4443 pass / 0 fail) all green.

### Fix: opus-4-8 tool-batch hallucination (gate interleaved-thinking off)

opus-4-8 under the `interleaved-thinking-2025-05-14` beta emitted huge parallel
tool batches whose interleaved thinking reasoned about same-turn tool results
that cannot exist yet (every tool in a turn runs after the turn ends), producing
a self-inflicted "results are stalling / batching" spiral and many duplicate
tool calls. Wire-proven against `.net-dbg` captures; absent on opus-4.7 under the
same beta, so it is a model-behavior change (4.7 -> 4.8), NOT the provider
refactor (the harness delivers every tool result correctly). Fix omits the
interleaved-thinking beta for opus-4-8 only (4.6/4.7 + sonnet keep it); escape
hatch `MINIMAL_AGENT_FORCE_INTERLEAVED_THINKING=1` (see TODOS.md `T-7c3f02`).

### First-run onboarding: `bunx`-runnable, plugin auto-clone, welcome card

Makes the agent usable on a clean device with no manual install.

- **`bin` field** so it runs through `bunx github:gastonmorixe/minimal-agent`
  (public repos) or `bun add -g "git+https://x-access-token:<TOKEN>@github.com/…"`
  (private). Bun runs the TypeScript source directly: no build step.
- **First-run plugin bootstrap** clones the extended first-party plugins
  (`Fetch`, `Skill`, slash-menu, …) into `~/.minimal-agent/plugins` once. The
  loader gained a fourth root, `user`, with precedence
  `project > home > user > embedded`.
- **Token-aware + safe:** resolves `MINIMAL_AGENT_GITHUB_TOKEN` →
  `GITHUB_TOKEN` → `GH_TOKEN` → `gh auth token`, injected via an inline git
  credential helper so the token never reaches argv, the clone URL, or the
  cloned `.git/config`. Best-effort: no git / offline / no token degrades to
  the embedded plugins, never crashes.
- **Welcome card** on a cold interactive start frames the one-time setup
  (sign in, fetch mdstream, fetch plugins).
- Controls: `MINIMAL_AGENT_NO_PLUGIN_SYNC=1`, `MINIMAL_AGENT_PLUGINS_REPO`,
  config `pluginSync` / `pluginsRepo`. Verified end-to-end in a clean
  `oven/bun:1.3-debian` container.


### Schedule plugin: TUI redesign + sub-minute intervals

- **New icons.** Replaced the `⏰` color-emoji (which ignored color) and the
  faint `◷` with monochrome, SGR-colorable glyphs: `⧗` (a point in time /
  one-shot) and `⟳` (a recurring loop). Tool-header icons now render bold so
  thin glyphs read at terminal size.
- **Colored boxed output.** `/loop` and `/schedule` confirmations, and the
  `Cron*` tool results, render in the same rounded `╭─ │ ╰─` box the host draws
  around tool calls (header glyph + cadence + timestamp, prompt in the body,
  id + expiry + cancel hint in the footer).
- **Width-aware live-bar footer.** Leads with the soonest task (`⧗` + short id +
  countdown), then lists the other task ids with a `+K` overflow marker;
  degrades to `⧗ next in 26s · N tasks`, then `⧗ N tasks`, then bare `⧗` as the
  terminal narrows. Glyph is gold normally, lime when the soonest task is due
  within a minute.
- **Sub-minute intervals fixed.** `/loop 10s` (and `CronCreate every:"10s"`) no
  longer round up to 1 minute. Cron is minute-granular, so sub-minute cadences
  now run on the dynamic pace with a new `CronEntry.intervalMs` that re-arms
  after each fire (floored at 1s). With the 1-second heartbeat a `10s` loop
  fires about every 10 seconds (a fire still waits for any in-flight turn).
- Model-facing tool-result `content` stays plain text; all color lives in the
  TUI-only surfaces.

## 2026-05-30

### Schedule plugin (`/loop`, `/schedule`, `Cron*` tools)

Run prompts on a schedule, ported from Claude Code's scheduled tasks.

- **Three tools** (`CronCreate`, `CronList`, `CronDelete`) the model drives from
  natural language ("remind me at 3pm", "every 5 minutes check the deploy").
- **Two commands** (`/loop`, `/schedule`) for direct user control.
- **1-second heartbeat** that injects due prompts between turns.
- Tasks persist at `~/.minimal-agent/sessions/<sid>.cron.json` and restore on
  `--resume` (unexpired tasks only).
- Disable with `MINIMAL_AGENT_DISABLE_CRON=1`.

See `docs/changes/2026-05-30-schedule-plugin.md`.

### Sub-agents plugin

Delegate work to background `minimal-agent` workers (`SpawnAgent` and friends),
watch them in a live fleet widget, and fold their distilled results back. Built
on generic seams; the core agent loop never learns the word "sub-agent". Disable
with `MINIMAL_AGENT_DISABLE_SUBAGENTS=1`.

See `docs/changes/2026-05-30-sub-agents.md`.

### Prompts as markdown

Plugin system-prompt fragments and tool descriptions move to markdown, composed
under role-typed `<ma::sys::*>` wrappers.

See `docs/changes/2026-05-30-prompts-as-markdown.md`.

### Tool routing + search directives

