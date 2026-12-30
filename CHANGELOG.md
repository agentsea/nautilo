# Changelog

User-visible changes and dated release records for Nautilo. Desktop, server,
CLI, Mobile, and Computer Use Host have independent release identities; there
is no single version number that proves all clients and deployments are current.
See [`RELEASE.md`](RELEASE.md) for publication and verification procedures.

## [Unreleased]

- `nautilo setup` and other configuration writes check an OpenAI-compatible
  gateway key against `GET <NAUTILO_GATEWAY_BASE_URL>/models` instead of
  rejecting it as an unknown provider. A gateway that serves its model list
  without authentication accepts any key. A base URL with a query or a
  fragment, or one that ends in `?` or `#`, is refused.

- Fix a failure after approving tools when a Room automatically chooses a
  Genie. Nautilo now rechecks room history and keeps completed tool results.
  If history cannot be verified, the error points to saved work.

- Keep approval and denial buttons visible while scrolling through video
  references in Rooms. Enter now respects the focused button or disclosure.

- Video now shares a single preview download across the Media Bin, timeline,
  and player, including during splits. Split explains where to place the
  playhead, and the playhead handle supports stepping one frame with arrow keys.

- Select a passage in the Workspace HTML editor and choose **Comment** to
  start a Room discussion. Reply, resolve, reopen or reattach comments without
  changing the HTML. Address a comment to yourself or choose a Genie in the
  Room. You can ask that Genie for a suggestion and review it before applying it.
  Comments require a plaintext Workspace document attached to the current Room.

- Fix the unresponsive Export MP4 button in Video. The editor now shows
  export progress, cancellation, and whether the file was saved.

- Genies keep the exact tool rejection when room history changes during a
  request, so they can explain or correct it without rerunning the tool.

- Update HTML parsing dependencies and track exact open Debian findings for server qualification.

- If room history changes while a Genie runs a tool, Nautilo refreshes the
  conversation before the next model call. If it cannot verify the history,
  it asks you to check saved results before continuing.

- Genies can request Seedance videos with Workspace references and see that
  both text and reference videos support 1080p, including at 4:3. Each paid
  clip still gets its own price and approval.

- Preserve ordinary links and superscript citations when pasting paragraphs into the HTML editor.

- Genies prepare long Room conversations faster by checking compacted Journal
  history in batches. They recheck access before each model attempt and
  withhold affected Journal entries while edited or deleted messages are rebuilt.

- Update the server's pinned headless Chrome runtime to stable 159.0.8154.112
  on Linux AMD64 and ARM64, preserving complete browser payloads and licenses.

- Reflection checks shared Journal history in dependency order and reuses verified evidence. Access changes hide affected memories while permissions are rechecked. Administrators can see how many jobs from the latest recovery finished and which are still waiting.

- Genie no longer offers the legacy script runner for Workspace artifacts.

- Stenographer can publish healthy Journal updates when an unrelated historical event is damaged. Administrators can see how many events were isolated. Reflection parks work that requires a disabled account and rechecks access before resuming.

- Update the vendored OpenMLS WASM to use patched JSON parsing and replace a yanked Rust dependency.

- Update the server’s process-spawning dependency to the patched 7.1.2 release.

- Find text in HTML and Markdown reading views. Use Find or ⌘/Ctrl+F to highlight matches and move between them.

- Administrators can separately retire verified live Journal windows for disabled source owners. Older Journal workers cannot claim extraction for an affected room, and current workers keep the retired messages out of model context.

- Recover all memory can close quarantined Reflection jobs for permanently retired records after verifying the original paid receipt and checking for unfinished publication and access work.

- Server operators can confirm eligible disabled-owner Memory retirements with a preview bound to their account, the source evidence, and current access. The preview expires. Retirement preserves sources and billing history, and older writers stage later messages in a fresh review generation.

- Recover all memory can retry one unfinished Reflection summary from a partly settled service batch. It reuses the current search projection and checks source access, the original charge, and the active worker lease before dispatch.

- Reflection preserves record retries when the embedding service refuses its route. After restoring service, Recover all memory can resume previously quarantined search projections. The dashboard shows the affected count.

- Stenographer accepts a model's numeric event sequence after checking the
  referenced event is visible and active. Extraction repair identifies the
  failed check. A newly approved Journal retry can run immediately when the
  rejected response was the cause of the delay.

- Memory review can resume an oversized turn when the configured service model gains enough capacity, and independent turns can proceed past a rejected proposal. Direct gateways with native tool calling can require an explicit review decision.

- Allow inline web search and webpage extraction in eligible ChatGPT
  subscription conversations using separately authorized Tavily credentials.
  Protected approval resumes keep inline Tavily disabled, and funded web search
  checks synthesis eligibility before contacting search providers.

- After joining approval, signing in to Workbench resumes unfinished profile and PIN setup, including in a fresh browser without the original invitation link.

- Reflection can rebuild missing access evidence for a replacement record before
  retrying the organizer that depends on it. Recovery checks the current audience
  before using the record.

- Stenographer pauses a Journal extraction when its previously accepted inputs
  no longer match. Recover can authorize one service-funded attempt for the
  current inputs after a source edit or a previously oversized extraction.
  Journal recovery rechecks access and approval before a provider fallback.
  A provider receipt that arrives after approval pauses the affected attempt
  before another call can be sent.

- Show single line breaks in messages people send on Desktop and in the browser,
  while keeping Markdown formatting.

- Update the server and Relay WebSocket client to ws 8.23.0 and keep nested
  production WebSocket dependencies on the same patched release.

- Reflection can verify an intact oversized Room message or Memory entry without
  sending its body to a model. Journal rebuilds can advance when older events
  fill the prompt. Stenographer shows when extraction is waiting for a disabled
  source owner and resumes eligible work when access returns.

- Find text in the visual HTML editor, including labels in inline charts. Use Select element and the trash button to remove a link, figure, or enclosing group, with Undo.

- Update process-spawning dependencies to the patched cross-spawn 7.1.0 release.

- Delete a heading with the HTML text editor’s trash button and restore it with Undo.

- Open Markdown containing numeric comparisons such as `<1%` in the rich-text
  editor. Opening a document preserves its saved source until an edit is made.

- Fix local Compose installation and retries that failed before owner setup
  with a private filesystem error.

- Recover when a Workspace document changes size while it is opening or syncing.
  Keep unsaved editor text in place when the connection resumes.

- Update the server's pinned headless Chrome runtime to stable 158.0.8127.88
  on both Linux architectures, preserving complete browser payloads and licenses.

- Memory recovery continues in other Rooms and on independent turns when one
  source is missing or a Room is busy. Reflection can resume large access checks
  after a restart. Server Admin shows the last recovery request alongside current
  progress and outstanding holds for each processor.

- Recover background Journal, Reflection, and Memory review work automatically
  when it is safe to retry. In Server Admin → Memory, **Recover all memory** lets
  an operator authorize fresh provider calls for stuck work across all Rooms and
  see what each processor queued or kept on hold. Assessment continues in
  batches after the tab closes or the server restarts. After a processor reports an
  unavailable result, another operator can start a fresh assessment. Retrying
  an unconfirmed click in the same browser tab preserves its authorization.
  If Journal compaction inputs change before dispatch, the Memory screen shows
  the hold. A fresh click can authorize the current inputs when they qualify for
  server funding. Editing or deleting a source message also prevents an approved
  Journal extraction from sending the old transcript to the provider.
  Memory review checks the revisions of all approved source messages immediately
  before dispatch and holds the review if any message was edited or deleted.

- Let Room Journal rebuilds continue after a rebuilt observation replaces
  an earlier one, so Reflection can retire work for the old Journal.

- Keep MindSwapper's request reference and recognized stream error reason
  when a response fails, so the failed attempt can be traced from Costs.

- Keep chat model lists responsive when Venice metadata is present by reusing
  the parsed provider catalog across lookups. File changes and model
  availability are checked on subsequent lookups.

- Show message backfill progress for servers on their initial plaintext policy.

- Honor OpenRouter's requested wait when temporary credit holds reject a request,
  then retry the same model within the existing retry policy. Preserve cancellation
  and spending checks, and distinguish temporary holds from insufficient credit.

- Recover OpenRouter credit refusals by retrying the same request with its
  reported affordable output allowance. Preserve spending limits and explain
  unresolved credit failures without exposing provider diagnostics.

- Let Enter split HTML paragraphs at the cursor and Shift+Enter insert line
  breaks. Keep new paragraphs and blank lines editable, with formatting,
  links, selection, and undo/redo preserved.

- Add superscript formatting and its keyboard shortcut to HTML text editing.
  Link selected text to a heading or paragraph in the same document, creating a
  destination anchor when needed. In-page links scroll within the HTML preview.

- Keep text pasted or typed after a superscript/subscript citation outside its
  formatting and link. Paste into an inline element at the current caret instead
  of moving the inserted text to the end of the element.

- Keep cleared HTML paragraphs editable after refocusing or reopening. Add a
  Delete paragraph toolbar action, and let Backspace/Delete remove an already
  empty paragraph, with undo/redo and cursor restoration.

- Validate and retain working legacy authentication credentials omitted from
  Logto secret readback, without selecting a different key or rotating one.

- Keep managed authentication reconciliation compatible with current Logto
  application-secret responses without rotating existing client credentials.

- Restore managed authentication planning and explicit backed-up reconciliation
  in the signed administrator CLI, allowing upgrades to resume after an earlier
  authentication baseline change without bypassing compatibility checks.

- Update the server’s pinned headless Chrome runtime to stable 158.0.8127.36
  on Linux AMD64 and ARM64, retaining archive integrity, executable integrity,
  bundled licenses, and native OfficeCLI browser qualification.

- Edit text directly in ordinary HTML pages, with a Text/Source switch,
  document-wide undo and redo, bold/italic/underline and link controls, and the
  existing autosave/conflict controls. Use Cmd/Ctrl+B, I, U, and K to format text
  and edit links without opening Source.
  Restore the cursor and scroll position across text regions and editing modes,
  preserve inline styling and surrounding markup, and refresh previews after
  external edits. Verify document size and revision before adopting refreshed
  content, preserving the current draft when a read is incomplete or inconsistent.
  Page scripts stay paused in text-editing mode.

- Let Genies read a Writer document, section, selection, or block range in one
  request when it fits their available context, with exact continuation for
  larger reads. Replace the five-block window with runtime-sized pages and
  track partial text coverage before declaring a document fully inspected.

- Use the selected MindSwapper connection’s live model capabilities for chat
  attachments. Distinguish billing review and spending limits from low credit.

- Keep Writer undo and redo near the current cursor instead of jumping to the
  start of the document. Clarify that Genies can batch edits across multiple
  blocks in one review proposal.

- Preserve clickable links in Writer HTML previews and exports, including older
  saved documents. Show link destinations with open, edit and remove controls,
  and support the link keyboard shortcut and host-routed link opening.
  Large Word exports pass conversion commands through a temporary file instead
  of exceeding the operating system's command-line argument limit, and retain
  table hyperlinks, document titles and subtitles.

- CLI runtime database acceptance resolves dependencies from the packaged
  server workspace, while retaining support for earlier image layouts and
  refusing automatic package downloads during probes.

- Full remote CLI upgrades refresh authentication, database and HTTPS proxy
  image selections after preserving a coherent recovery bundle. Recovery
  captures the actual prior images and authentication version, not merely
  their configured incoming replacements.

- Keep text chat working in connected external conversations while a document
  is open. Only regular chats receive automatic document context; explicit
  attachments and document references retain a clear text-only explanation.

- Configure MindSwapper for server or personal funding. Supported chat models
  appear after discovery and can be selected for Genie chat and native text Tasks
  according to their Chat Completions capabilities.

- Update the server image to the pinned Google Chrome for Testing 157.0.8103.78
  headless browser on both Linux architectures, with native rendering and
  explicit vendor-component vulnerability coverage. Retire obsolete Debian
  browser exceptions and track the exact remaining Kerberos fixes awaiting Debian packages.

- Refuse detected vulnerable Ubuntu TCP kernels during normal container startup
  and before Compose deployment or upgrade. Keep unsupported host kernels
  explicitly unverified, and require a patched running kernel for new Ubuntu
  security-test VM baselines. See [host kernel security](docs/host-kernel-security.md).

- Support Claude Fable 5.2 and Haiku 5.5 with their adaptive thinking controls
  and full streaming output allowance. Recognize GPT-6.1 Terra in the OpenAI
  transport adapter, preserving output limits and optional reasoning.

- Deep Research observes streamed model progress while assembling complete
  responses, preventing active long-running consolidation from being mistaken
  for a stalled provider. Cancellation and idle-request timeouts remain active.

- Deep Research uses each model's available output allowance for note summaries
  and consolidation, including reasoning tokens. Consolidation includes every
  collected note and falls back to the original findings if its output is cut
  off. Supervisors receive completed findings to assess coverage, and progress
  distinguishes consolidation from web searching.

- Restore local commands when Desktop connects to a differently named server.
  Command continuation, saved output, and Task project capture retain the selected
  Desktop identity while preserving execution ownership checks.

- Require the supported Chromium 156.0.8078.79 server packages and retire obsolete
  security exceptions. Refresh exact native audit decisions for packages without
  a supported fix, with a November 15 review deadline. Changed findings and
  newly available fixes remain blocking.

- Refresh digest-pinned deployment baselines to PostgreSQL 17.11/16.15, Caddy
  2.11.7, and the maintained Logto 1.45.0 runtime with Node 22.23.4. Refresh the
  server's PostgreSQL 16 maintenance clients and hosting image selections.

- Preserve exact authentication and database image selections in fresh remote
  recovery bundles. Keep authentication stopped until full database restoration
  completes, so rollback cannot mix an old schema with a new authentication image.
  Authentication, its database, and the server resume after host reboots while
  explicitly stopped maintenance services stay stopped.

- Run multiple independent mAgent Genie bindings on one server through a private
  operator manifest, with separate capabilities and sockets for each binding.

- Server security policy distinguishes Debian HarfBuzz builds without the affected
  WebAssembly backend from two unfixed Expat denial-of-service findings. Exact
  decisions expire November 14; scanner-reported fixes for High/Critical findings
  and changed tuples still fail.

- Refresh the shipped Zod (including seeded Writer and Video apps) and body-parser security patches, preserving identity
  password-policy defaults and image-processing compatibility.

- Server images require Debian's Brotli decoder security update on AMD64 and
  ARM64; vulnerable packages fail the build instead of receiving an exception.

- Mobile reconciles active chat jobs after reconnecting or returning to the
  foreground, clearing a stale Genie working indicator when a reply finished
  while the completion event was missed.

- Personal chat keeps its admitted provider and credential when marketplace
  availability changes. Already-admitted direct calls skip Surplus discovery,
  and protected Memory retains its approved marketplace embedding disclosure.

- Surplus model selection and requests now use its live catalogue for confirmed
  model names, capabilities, reasoning parameters, and token limits. Auto skips
  unconfirmed routes, and chat and Soul share the same marketplace budget.
  Responses with an adapted output ceiling are accepted when they finish
  naturally and reported output stays within the original request budget.

- Onboarding waits for an in-progress Soul before saving the final profile,
  and automatic foreground chat selection supports Surplus-only servers.

- Invite room pickers now list only public rooms and exclude external rooms.

- Web Genie customization now loads the default shell avatar correctly instead
  of showing a missing-image error and requiring a replacement.

- External agent connectors keep control requests and structured decisions out
  of human chats. Verified older control rows are archived while real replies
  and thread links are preserved. Approved connectors can also retrieve their
  bound Genie's avatar for display in the connected agent room.

- Surplus-only chat can use available sellers for eligible ordinary models,
  preserves streamed tool calls, and respects qualified marketplace output
  limits. Missing recovery keys retain the original marketplace failure;
  pre-routing error traces no longer become pending cost receipts.

- Embeddings can use Surplus with an explicit Venice text-embedding-3-large
  selection and Prefer Surplus enabled. Protected Memory shows and binds the
  processing route before saving or searching, and usage receipts track
  marketplace costs without replaying provider requests.

- Soul generation supports a server Surplus key without a direct provider key,
  including streamed customization previews and service cost tracking. Eligible
  Surplus-only requests let the marketplace choose an available seller and can
  recover from confirmed supply refusals through other eligible models.
- Update shipped MCP SDK dependencies to 1.32.0. MCP HTTP transports remain
  outbound clients; contributor MCP servers use stdio.

- Operators can connect a selected Genie to mAgent through a private Unix socket,
  with a fresh external-context Room and a fixed sponsor and sender identity.

- Server Docker builds require Chromium 156.0.8078.47 or later from Debian
  13 security updates on both AMD64 and ARM64, and no longer waive findings
  for the older Chromium packages.

- Update TOML parsing to reject malformed input without excessive processing.
- Preserve strict IP matching in network allowlists during hostname normalization.
- Genie can change access to encrypted Memory across Domains whose
  authorization histories have advanced independently.
- Bundled Bun and contributor tooling use Bun 1.4.4 with updated certificate
  trust. macOS Desktop downloads verify the official runtime archive checksums.

- Scheduled Tasks keep concurrent results on separate execution threads.
  Finished encrypted schedules show no future runs and retain result history.
- Encrypted Task creation, editing and repair use current Domain authority on
  Devices without legacy key caches. Task attention and avatar reads respect
  current content policy.
- Encrypted schedules with invalid content verification remain locked while
  other schedules stay visible.
- New encrypted Tasks can be read on their signing Device without previously
  imported signer history or legacy Namespace key caches. Concurrent encrypted
  Task reads no longer exhaust database connections while loading schedules or chats.

- Node.js development and CLI requirements now start at 24.22.1. CI uses
  patched Node.js releases, and the OpenConnector derivative uses Node.js
  24.22.1 with its maintained CA bundle to reject compromised intermediate keys.

- Desktop uses Electron 43.8.3, which rejects certificate chains containing
  compromised eMudhra intermediate keys in its Chromium and Node.js networking.
  Desktop requires macOS 13 (Ventura) or later; its package metadata now
  declares that minimum. Native rebuild tooling recognizes the selected Electron
  runtime. The bundled Google Workspace helper requires macOS 15 or later and
  remains unavailable on macOS 13 and 14 without blocking Desktop.

- Background Tasks can save Workspace files using their authorized namespace
  room while keeping their transcripts separate from the originating chat.

- Bolter messages explicitly mentioning only another agent no longer trigger
  the linked Genie. Direct and shared mentions still reach the linked Genie,
  and ordinary Human messages without agent mentions continue to work.

- Oversized OfficeCLI results stay in conversation history while Genie receives
  a compact receipt and can inspect, page through or search the retained output.
  Task reads and reopened conversations keep these results within the model
  request budget without discarding the original content.

- Long-running conversations retain the current run's recent exchanges ahead
  of surrounding Room activity, keep accepted Human replies in order, and
  reserve Journal and recalled Records independently of older-history settings.
- Explicitly selected assistants are guided to recognize already-delivered
  current-turn responses and successful tool actions, close completed requests
  briefly, and continue unfinished work or later Human input.

- Messages exceeding PostgreSQL's full-text index size limit now save intact
  and remain immediately searchable. These oversized messages use literal
  word/prefix/path matching without stemming; ordinary indexed search is unchanged.
  Session search summarizes a marked excerpt of an oversized match while retaining
  its full source in conversation history.

- OfficeCLI results containing emoji joiners or invisible layout controls
  are sanitized before instruction scanning instead of blocking the entire
  result. Original documents remain unchanged.

- Large Excel reads use indexed shared strings through OfficeCLI 1.0.157,
  pinned together for Desktop and Server. Stopping a server OfficeCLI call
  now cancels its child process before temporary files are cleaned up.

- The Bolter composer folds away without losing its draft or selected files.
  Review before sending is optional and remembered per Human and connection.
  Delivery status refreshes automatically without clearing a newer draft.
  Updated Desktop connections can share selected files through Bolter's
  chat-scoped file storage, with file links included in the outgoing message.

- Office files upload to Artifacts regardless of ZIP entry order. The Room
  paperclip and file drop also accept Word, Excel and PowerPoint as Workspace
  documents, with the same Room access checks as PDF attachments.

- `bun run dev-stack` reaches its ready state on Windows without a host
  PostgreSQL client or POSIX shell: runtime acceptance authenticates each
  database role in-process on the instance's published port, with the same
  credentialed and fail-closed checks.
- `server-start` waits for a slow first boot while the server process is
  alive, fails at once if it exits, and no longer leaves a booting server
  running after a timeout: it starts the server process itself and holds its
  PID from the start.
- On Windows, private file operations name the required PowerShell 7 location
  when `pwsh.exe` is not there, instead of failing with only "Private
  filesystem operation failed". A Microsoft Store installation is not at that
  location.
- Windows x64 source builds produce a Desktop installer with bundled Bun and
  the private Relay Host for connecting to a Nautilo server.
  ACP-backed local agents remain unavailable on Windows until process-tree
  containment is supported.
- Windows x64 Desktop bundles the same prebuilt LGPL FFmpeg 9.0.1 as the Mac,
  with its license texts and complete corresponding source, so video export,
  media inspection and waveforms work without a separately installed FFmpeg.
  Exports encode H.264 with Media Foundation's software encoder at the Mac's
  target bitrates. Unsigned builds accept user-replaced FFmpeg files, as LGPL
  requires.
- On Windows, saving state files no longer fails with "operation not
  permitted" when a virus scanner, the search indexer or a sync client briefly
  holds the file open: every atomic replacement in Desktop, CLI, server and
  tooling now waits and retries the rename for up to ten seconds.
- New first-owner claim files include a copyable claim URL while retaining the
  single-use code. Existing code-only files remain redeemable through the
  server's `/claim` page. Owner-claim setup resolves the native user home when
  the Unix `HOME` environment variable is absent.
- Desktop smoke commands read their app path from the environment on Windows,
  so contributor checks can exercise a packaged `.exe`. Connection smoke
  tests use a recognized private operator-state directory on Windows and POSIX.
- Windows source installs use Bun's isolated linker for first-party apps,
  allowing Writer and Video dependencies to install without elevation. Seeded
  app copies preserve resolved package versions and dependency cycles.
- Contributor scripts and tests convert file URLs to native filesystem paths,
  including Windows drive letters and encoded characters.
- Vendor archive extraction and Sharp staging use local archive names with Windows tar and
  Git Bash tar, avoiding remote-host interpretation of drive letters.
  Backup creation, restore, cloning, and archive verification use the same
  local-path handling.
- SQL migrations and shell scripts retain LF line endings in Windows checkouts,
  preserving migration hashes and native Git Bash execution.
- Contributor Git hooks execute their affected checks on Windows, and repository
  invariants compare portable paths without changing their ownership rules.
- The pinned Knip checker recognizes explicit Bun test files on Windows.
- Windows repository invariant files run in separate Bun processes to avoid
  a crash in the combined test run.
- Database role repair rolls back the complete SQL batch if any statement fails.
- First-party app seeding rebuilds isolated dependencies when seed metadata is
  invalid, while still reporting filesystem errors.
- First-party dependency snapshots skip empty package placeholders and resolve
  valid ancestor packages in reused installations.
- OpenConnector patches retain LF bytes in CRLF checkouts, preserving their
  pinned digest and patch syntax.
- Windows pre-push checks retain affected workspace selection. Hosted Windows
  checks also execute every repository invariant suite.
- The root typecheck command runs on Windows and retains package filters and
  the selected concurrency setting.
- Windows server startup explicitly defers direct Connected Website browser
  control until its private-directory containment is supported.
- Native path checks preserve protected directories, workspace boundaries,
  and mini-app build paths on Windows. Relay messages retain the originating
  Desktop's Windows, UNC, or POSIX path syntax independently of the server OS.
  Patch targets, file-grant selection, approval paths, focused documents, and
  the remote file browser use the same syntax.
- Media reads verify regular file entries and stable file identities on
  Windows before returning bytes.
- Current Folder leases, folder adoption, and shell authority retain exact
  64-bit filesystem identities. Large NTFS directory IDs no longer fail
  admission because of numeric rounding.
- Generated media staging and private atomic writes apply Windows ACLs before
  writing data.
- Workspace artifact readers and clone rebinding accept native Windows paths
  in the repository's physical storage pointers.
- Artifact recovery reports failed quarantine attempts instead of counting
  them as successful.
- Storage path validation recognizes both Windows separators, and migrated
  storage directories use directory junctions on Windows.
- Private Vault files, encrypted Artifact files, runtime metadata, security
  research records, operator secrets, configuration snapshots, local backups,
  CLI sessions, headless Relay pairing metadata, bootstrap tokens and profile
  bundles, deployment checkpoints,
  development operation records,
  and instance-allocation locks use
  Windows owner/ACL checks instead of Unix permission bits. New private files
  and lock directories receive their ACL at creation. Artifact and checkpoint
  publication handles Windows directory-sync limits while still rejecting file-sync and
  directory-access failures.
- Credential handoffs use Windows ACL checks and verify the reserved file
  identity before publication or cleanup.
- Desktop history files and rendered text frames receive private Windows ACLs
  before content is written. Encrypted execution history retains file flushes
  while handling Windows directory-flush limitations, and rejects linked or
  replaced archive files before decryption.
- Local document mutations synchronize staged bytes before atomic replacement.
- Deployment checkpoint storage rejects ancestor-directory links and keeps
  filesystem failures distinct from an empty state directory.
- Provider and recovery configuration readers apply native Windows
  file-ownership and ACL checks. Local release evidence uses the same checks.
- Local backup verification checks Windows ACLs and accepts CRLF output from
  the system tar reader. Backup creation preserves private local ACLs and
  uses Linux paths for remote staging and configuration files. Remote staging
  directories are created privately and reject existing directories.
- Owner recovery files and artifact-relocation plans use Windows ACLs and
  retain exclusive publication. Recovery reads verify the opened file identity.
- Standalone CLI dependency evidence uses native paths and distinguishes
  external packages from workspaces on Windows.
- Moderation audit retries can synchronize existing logs on Windows after a
  lost checkpoint.
- OfficeCLI discovery uses the native executable name and rejects directories
  on the search path.
- Windows tests retain an event-loop reference while each test runs, allowing
  unref timers and test timeouts to settle instead of leaving a busy test process.
- Packaged upgrades install Bolter lifecycle guards before withdrawing their
  temporary trigger permission. Existing migration files and final restricted
  database privileges remain unchanged.

- Image understanding has independent administrator and personal model choices
  beside media generation settings. Text-only chats can use a qualified vision
  helper through their admitted direct or Surplus credentials. Costs separates
  helper attempts from the main reply, including failures and uncertain charges;
  retained observations and accepted funding survive recovery without automatic
  regeneration of a previously dispatched helper call. Settings show which chat
  funding sources can run each helper and retain unavailable saved choices;
  independently shipped clients keep their compatible preference contract.

- Server images retire obsolete Chromium security decisions after installing
  the supported update. Remaining source-fixed but binary-unavailable findings
  require fresh authenticated package evidence and short-lived exact approvals.

- Server image builds include the shared Reflection payload sources required
  by Workbench, so clean container builds can resolve Lattice's type imports.

- The Room composer accepts PDFs from the paperclip or file drop through the
  same Room-scoped Workspace storage as existing document references. Text-only
  Genies can read PDF text locally, with page continuation and explicit visual
  limitations. Workspace PDFs can be converted locally to text, Markdown, or
  Word without generated scripts. Text conversion preserves neither layout nor
  annotations and refuses to silently produce an incomplete document.

- Add ChatGPT plan connection settings, encrypted account custody,
  account-specific model discovery and a separate subscription Responses adapter.
  Selecting a subscription prevents automatic API-key/server fallback. Plan usage
  appears separately from API spending, with comparison estimates clearly labeled.
  Desktop can connect a user-owned remote Server through the system browser.
  Unfinished sign-ins retain their registration for retry; restores require
  reconnect before using subscription tokens. Settings identify the active
  subscription and ask for confirmation before switching to API-key/server funding.

- Personal Memory review, reflection and summarization models can be selected
  independently. Memory processing uses a member's admitted funding only when
  current input evidence proves that member's exclusive authorship and audience;
  shared, mixed and uncertain work remains an explicit server service. Accepted
  work retains its model and funding across recovery, while embeddings keep the
  server-wide configuration. Costs records provider attempts and unresolved
  charges without replaying inference.

- Desktop acquires the latest Bolter CLI without waiting for a Desktop release.
  Failed CLI operations can upgrade and retry once when a newer build is
  available, preserving credentials and queued messages. Uncertain sends are
  never automatically replayed. Additional provider metadata no longer blocks
  otherwise valid messages.

- Bolter-linked rooms update their creator's live room subscriptions before
  receiving messages. They appear as External rooms under Groups, with permanent
  room-only Genie context and read-only visibility controls.

- Unknown Bolter events, including profile requests, are logged locally and
  ignored so later messages can reach their linked room. Profile support remains
  deferred; message and sender validation are unchanged.

- Personal model funding now follows the initiating member across permitted
  group Rooms, other members' Genies, Conductor routing and native nested,
  delegated and scheduled Tasks. Existing invocation and content permissions
  still apply. Each accepted operation retains its model, payer and credential
  binding; scheduled shortcuts keep their original Room for report-back.
  Interrupted direct-personal model attempts retain unknown costs after a
  process failure and are recovered without repeating inference.
- Personal key and capability readiness refresh safely after key changes,
  including concurrent saves and account metadata reloads. Mobile capability
  settings and personal Costs refresh when the app returns to the foreground.
- Full database restores prepare the restricted event-feed reader role before
  importing grants and policies, so backups can restore into fresh PostgreSQL
  volumes. Unsafe existing role privileges still block the restore.
- Local Compose restores and custody diagnostics verify personal credentials
  through the selected server container, preserving the existing localhost
  authorization boundary when Docker publishes the server port.
- Mobile Web preserves a safe Task destination while connecting to its current
  server or checking encryption policy after sign-in. It returns to that
  destination after admission without carrying it to another account or server.

- Generated media can use Surplus when its catalogue lists the exact selected
  model and the request is compatible. Missing or unsupported marketplace
  routes fall back to the same model's direct provider within the admitted
  funding source, without substituting model versions. Marketplace media
  approvals label current estimates and explain that final charges can differ.
  Active marketplace video/music cards offer cancellation while polling preserves
  the provider’s eventual result and charge.

- Personal provider keys can fund image generation and editing, video/music,
  ElevenLabs speech and transcription, and existing Groq transcription under
  the administrator's funding policy. Personal capability settings include
  image, video, music and speech models with inherited server defaults. Media
  jobs and voice streams retain their creating account, and Costs distinguishes
  estimates, actual charges and unresolved attempts. Voice funding errors link to
  the relevant key or model settings; previews accept up to 500 characters.

- Long Genie turns retain their newest progress across context refreshes without
  applying the older-history message count to the current run. Journal and
  recalled Records remain available, concurrent Room activity is labelled as
  surrounding history, and admitted replies keep their chronological position.

- Bolter connections use a Desktop-managed receiver and explicitly linked rooms.
  External senders retain their own attribution and restricted room context.
  Genie replies return to their source conversation; Human messages require
  Review & send. Incoming messages and receiver status update live; unrelated
  archived rooms no longer block external replies. Provider system notices no
  longer stall queued messages. Replies support provider text blocks while
  excluding reasoning content. Ordinary Genie text replies need no additional
  local approval; tools and private resources remain unavailable. Sign-in updates automatically, and interrupted
  or uncertain delivery remains visible. Initial support is text on macOS Desktop with
  plaintext server content mode; protected-content modes remain unavailable.
  Backups retain bridge history, but development restore rejects populated
  Bolter records before changing the target until safe authority reconciliation
  is supported.

- Existing Development profiles can open the updated scope review and PIN dialog
  after a Desktop upgrade. Activation still requires consent to the exact reviewed
  revision and rejects stale or changed profiles. The Agent access popup links
  directly to Workstation access and Ready to work settings.
  Ready to work preserves confirmed Voice and Auto-approve status while
  Development remains independently enabled.

- Separate Genie tool calls keep their own arguments, results, and history even
  when a model provider reuses call IDs. Approval resumes and repeated delivery
  continue to use the original invocation identity.

- Personal Browser Use and CloudConvert keys can fund website work and file
  conversion under the administrator's credential policy. Existing browser
  profiles and submitted conversions retain their creating account through
  recovery, cancellation and cleanup; replacing a key never silently switches
  their payer. Conversion recovery does not resubmit uncertain paid jobs.
  Browser and conversion attempts appear in the existing Costs views, including
  unresolved charges, estimated browser usage and measured conversion credits
  without invented dollar prices. Hosted connected-app actions independently
  check server-spending permission, including when the parent chat uses a
  personal model key. Active browser status, live view and Stop recover the
  creating account's key. Hosted steering leaves the current run unchanged
  while provisional provider costs prevent proving a safe replacement budget.
- Creating a background Task no longer invalidates unrelated foreground command
  grants. Tasks that can start managed commands also retain their output and
  cancellation tool, including existing command-only task whitelists.
- Development commands can use the user's HOME credentials, native authentication
  helpers and login-shell environment through ordinary `git`, `gh` and developer
  CLIs. User package installs and local listeners work within the active profile
  and administrator network policy. The broader authority requires consent to
  the revised shipped Developer profile; older and customized profiles retain
  their existing authority. Basic and Full Mac behavior is unchanged.
- Removed the separate typed Git/GitHub Agent tools and account-operation approval
  lane. GitHub Connections still provides native CLI sign-in and status. Foreground
  and delegated commands use the same Development environment and existing managed
  command permissions, output, cancellation and revocation.
- Security managers can set a separate local-computer network ceiling. It combines
  with each computer's execution profile; unsupported executors remain unavailable
  under a restricted ceiling.
- Local preview opens only after verifying a live listener owned by the selected
  execution. Legacy Agent shell and terminal execution is retired; new commands
  require the current Desktop/server contract. Saved results remain readable, and
  Human Terminal and structured SSH retain their separate interfaces.
- Chat managers can change personal 1:1 chats between Private, External, and
  Public. Returning an unchanged personal Human–Genie chat to Private restores
  its private-chat behavior without replacing the conversation.

- The sign-in screen offers Join when the server has an active selected public
  invitation and enrollment is open. Join follows the server's existing `/join`
  address; personal invitation links remain available through I have an invite.

- Desktop relays recover when the server expires their heartbeat registration
  while the connection remains open. A later heartbeat triggers authenticated
  reconnection so local tools can become available again; interrupted commands
  are not automatically replayed.

- Members can choose personal models for research and decisions independently
  of the server defaults. Personal Tavily and model keys fund supported research,
  native decisions, and ordinary tools under the administrator's funding policy.
  Queued work and approval resumes retain their admitted payer and recheck live
  authority before spending. Research service charges retain their personal
  funding attribution, including unsettled costs and later receipts.
  Unanswered Surplus chat, research and decision calls fall back within the same
  payer even when marketplace charges are unresolved. Each attempt keeps its
  own costs; cancellation and delivered text or tool calls stop fallback.
  Surplus streaming accepts usage-metering adjustments while preserving provider
  and inference-setting checks.
  Task cost totals include attributable paid-service calls. Costs distinguish
  decision and Deep Research workloads, provider actual charges and estimates,
  and service outcomes independently of unresolved charges; service estimates
  retain their pricing version and reported usage basis.

- Genies no longer discover or activate the legacy `run_shell` tool, including
  in background Tasks and on older clients. Managed command tools remain
  available where supported; existing command history remains readable.

- Long foreground agent turns refresh their context from Room history at settled
  tool boundaries while keeping the same running job. Oversized turns retain a
  recent excerpt alongside available Journal context; Stop and approvals keep
  their existing lifecycle.

- Immediate and scheduled background Tasks and nested subtasks can retain their initiating Human's
  Basic or Development access to the original paired Mac and project. Each
  command rechecks current Task, chat, account, and Desktop permissions;
  temporary Full Mac access is never inherited. Offline Tasks wait for their
  original Mac and resume the same run when it reconnects. Changing a Task
  definition clears its saved local authority and pauses it for repair.
  Delegated commands stop when their Desktop connection is lost; interrupted
  commands are not automatically replayed.

- Rooms can be marked External to keep public-room behavior while hiding them
  from discovery and automatic onboarding. Existing members and explicit
  invitations continue to work normally.

- Reloaded chat history associates parallel tool results with their exact
  command, including when an approval delays an earlier command. Older results
  without a saved call identity remain visible without guessed command details.

- Developer Workstation PIN activation shows its pending state and prevents
  duplicate submissions while checking and enabling access.

- Compatible Desktop clients support managed local commands through
  `exec_command` and `write_stdin` under existing contained Workstation access.
  Commands keep running after yielding, retain output and actual exit status,
  and provide explicit Stop and local preview actions. Compatible Desktops hide
  the legacy Genie command tools once the replacement capabilities are available;
  older clients must upgrade for new commands. Human Terminal remains available.
  Command cards update automatically as processes produce output or finish,
  including while collapsed, and preview links work in colored tool output.
  Stopping npm-launched commands confirms process-group cleanup on macOS
  without mistaking an already departed group for a cleanup failure.
  Desktop saves final command receipts and their retained output with OS
  encryption, so authorized chat history can recover them after a restart.
  Recovered records are read-only; uncertain cleanup stays uncertain.
  Shutdown cancels each execution once and preserves a confirmed final result
  when an earlier termination attempt was temporarily uncertain.
  Genies can recover saved final command results after a Desktop or server
  restart through read-only `write_stdin`, when the original result remains in
  the currently authorized conversation history. Recovery checks current
  membership and encryption access and never restores input or replay authority.
  Expired live receipts also recover their authorized saved final output without
  restarting the command.
  Compatible Desktop versions retain supported execution capabilities when
  reconnecting to an older server. Pure output reads retain actor permission
  checks without asking to reactivate Development access.
  Git runs through ordinary managed commands. Retained shell output can be
  paged or searched through `read_shell_output` without launching another
  shell command.
  Basic commands can use installed utilities inside the selected project without
  activating Development access. They use a private temporary home, isolated
  networking, and the existing chat, encryption, and approval checks. Continuing
  a command keeps its original project even when the selected folder changes.
  Remembered Development access is stored separately for each Human and server.
  Turning it off removes that saved proof; changed legacy state requires fresh
  confirmation, and interrupted saves remain visible as needing attention.
  Human Terminal handoff selects a Genie in the current chat and scopes consent
  to that Human, chat, Desktop, and existing terminal. Taking control revokes
  the handoff without killing the Human's job. Compatible Genies use a separate
  read/run/write tool; queued input cannot migrate to a new handoff, and input
  receipts acknowledge submission without claiming command completion.
  Routine capability refreshes preserve valid handoffs; interrupted handoffs
  return control with a visible explanation.
  Compatible Desktop clients show Basic and Development in one Agent access
  control, with saved choice separate from current readiness. Startup actions
  preserve that choice while managing other components. Temporary Full Mac
  activation remains explicit and is never remembered as a sandboxed choice.
  Eligible foreground Full Mac commands use the same managed pipe lifecycle,
  pinned to the activation selected before command approval. Revocation or
  connection loss stops those commands; later activation cannot resume an old
  approval. Full Mac does not enable agent-created PTYs or interactive input.
  Genies on compatible clients can search retained command output through
  read-only `write_stdin`, including saved results after restart. Search reports
  byte positions, continuation, missing retained output, and whether a quiet
  command may still produce a match. Searching does not consume ordinary output.
  Contained commands and filesystem grants protect the GitHub CLI account
  directory on macOS and Linux.

- Server native image checks recognize the patched Sharp and libvips packages.

- Update the MCP transport and image-processing libraries to their supported
  patched releases, and retire obsolete server security decisions.

- Mobile model search keeps its field and scrollable choices above the keyboard
  on compact screens; selecting a result works on the first tap.

- Mobile personal key and cost settings retain their header and Back action above
  the safe area.

- Reflection allows up to ten minutes per poll, preserves completed batch results
  when repair runs out of time, and gives other eligible records a turn after
  timed-out work yields.
- Reflection automatically reassesses older quarantined work after an upgrade,
  clears obsolete or already-covered work, rebuilds missing search projections,
  and repairs derived records from their surviving current evidence. Retry
  cooldowns survive restarts, older failures retain their place in the queue,
  and durable diagnostics distinguish waiting, failed, repaired, and retired work.
- Members can use personal Surplus keys for supported text chat and native text
  Tasks under the administrator's funding priority and Prefer Surplus setting.
  Personal key setup excludes custom OpenAI-compatible Gateway routes.
  Saving a key checks it without a paid request and reports receipt-read access
  separately. Workbench and Mobile show the selected payer and personal costs,
  including estimates, delayed receipts, and charges that remain unknown.
  Administrator and personal costs share the summary and dashboard layout. Key
  lists render immediately while saved status loads, and personal-key settings
  clearly explain disabled server policy without treating it as a key failure.
  When personal keys are disabled, members see only the warning if no keys are
  saved, or their saved keys with Delete controls. Cleanup remains available
  without permission to spend or access to the credential encryption key.
  Uncertain tool and job submissions stop automatic retries; transient accounting
  writes retry without repeating inference. Repaired personal Surplus keys can
  recover authenticated original receipts while retaining their original payer.
  Server key repair also resumes blocked receipts; interrupted Surplus
  Tasks retain known charges and expose unresolved recovery. Mobile key errors
  offer readable recovery guidance and refresh saved-key status after uncertain
  saves or stale validation. A safe personal Surplus refusal can continue through
  the configured model fallback chain when the same-model direct key is absent;
  exact-model Tasks retain their selected model.
  Mobile cost amounts use the same rounding and tiny-amount display as Workbench.

- Text-only chat models can use an available image-reading model automatically,
  while keeping the selected chat model. Selection uses the current model
  catalog, authorized credentials, privacy requirements and estimated cost.
  Answers identify the image-reading model; completed observations remain
  available for follow-up questions. When no supported image route is available,
  attachments show clear removal/model selection guidance. Queued images remain
  editable after a model switch, and earlier image history stays saved.
  Returning to the app keeps chat visible while access refreshes, and model
  changes avoid repeated full-catalog work and temporary raw provider IDs.
  On Mobile, tapping the image attachment button when no image route is available
  explains the restriction without opening the photo picker.
  Long Mobile drafts and attachment guidance remain scrollable on compact screens,
  with message actions kept above the software keyboard.

- Successful skips end the agent turn without another model call. Silence and
  hand-off control activity stays out of chat while rejected hand-offs remain
  recoverable and already-admitted sibling tools finish normally.

- The text editor serializes first saves of empty documents and preserves edits
  made while a save is in progress. Conflict recovery reports failed latest-version
  reads with a retry action, accepts empty latest content, and saves merged drafts
  against the displayed version.

- Add GPT-6.1 Sol and Claude Sonnet 5.5 across direct, OpenRouter, and Venice
  routes, plus Venice Claude Fable 5.1. Preserve supported reasoning effort,
  full model allowances, and provider-specific pricing through existing adapters.

- Administrators can enable Prefer Surplus for server-funded chat models on
  supported catalogue providers. Nautilo tries Surplus, then the configured
  original provider, then the configured model fallback chain. Costs retains
  each attempt’s actual or pending charge, and uncertain service fails without
  automatic replay. Turning the preference off restores direct routing.
- Personal provider keys can fund native background text Tasks, one-shot
  reminders, and recurring text schedules from your own Genie chat. Task runs
  retain their funding source through retries and Pause/Resume; changed keys
  require a fresh Task. Existing server-funded Tasks retain their behavior,
  and personal workers remain tool-free.
- The server multipart parser uses the patched Busboy 3.2.1 dependency in both
  the contributor lockfile and the shipped Docker runtime projection.

- New ordinary invitation links can be copied again from the server after a
  page reload or device change. Existing links continue to redeem, while older
  hash-only codes that were lost must be replaced. The invite browser cache is
  removed. Server admins can choose or clear the Community `/join` invitation
  in Settings. Existing members who open `/join` go straight into the app;
  visitors need an active selected invite to join.

- Admins can choose server or personal provider keys first for eligible chat.
  Members retain both permitted model catalogues; existing servers keep personal
  keys first unless an admin changes the preference.

- Members can manage personal provider keys in Settings, select a compatible
  chat model, and chat with their own Genie when personal keys are enabled by
  the server. Personal and server key controls share masked previews and
  individual replace, validate, and delete actions. Community is available for
  ordinary invitations; personal-only members can optionally personalize their
  own Genie through the server-funded Soul setup service.

- Approval replies retain the initiating Human and tool context when another
  message arrives during an interrupted turn. Checkpoint cleanup preserves the
  complete resumable snapshot, and approval prompts no longer describe a
  required review as already auto-approved.

- Voice auditions preserve their complete playable slate and sample text in live
  chat and reopened history, including voices with large language/model catalogs.

- Imported full-size Agent photos remain available in the owned photo library.
  An unindexed previous photo no longer blocks browsing or selecting a
  replacement; undo still requires an owned, available previous photo.
  Existing servers must complete the [photo protocol upgrade check](docs/agent-photo-library-upgrade.md)
  before adopting the new creation hash contract; existing media IDs stay unchanged.

- Document reads and authorization checks avoid resolving unrelated model
  metadata when checking decision-tool availability. Model credentials and
  document access are still checked against current state.

- Reopening a mini-app revalidates its runtime and reuses an unchanged response
  instead of downloading the full executable again. Authentication and host
  authority are checked on every request; session changes discard retained runtimes.
  Editors also share their initial document read when attaching to an already
  connected event stream, while actual reconnections still refresh canonical data.

- Mobile now opens notifications for the active server without restarting the
  encryption check. Notifications for another server still check that server
  before opening the conversation.

- Scheduled reminders now tell the background Genie that its final answer
  returns to the original conversation. A redundant request to message the
  requester without waiting for a reply receives corrective feedback before
  peer-message approval, so existing saved reminders can finish through their
  normal Task report-back route. Task dispatch retains the requesting Human
  through Job coalescing, and a Task wake no longer claims its synthetic input
  was a Human-authored turn when saving the reply. The scheduled run's internal
  answer stays out of live Room events and Room history, leaving one visible
  reminder from the normal wake.

- Floating Genie reuses the Room's Stop talking pill above the chat and compact
  prompt inputs. Streaming replies remain stoppable through buffering and
  sentence gaps, independently of Stop action. The floating composer now shows
  separate Mic and Sound toggles, synchronized with Desktop voice. Mic off
  finishes recording into a reviewable draft; the Send arrow stays separate.
  The voice bubble uses tap to record, then tap to send without expanding.
  Transcribing and sending show progress; pending panel drafts and attachments
  remain separate. Full and compact chat share the conversation and draft, with
  a latest-message preview when history is collapsed. The separate waveform
  mode and bubble audio strip are removed. Explicit sound preferences survive
  resizing and reactivation. Stop talking has a waveform-and-square icon distinct from Sound off. A labeled Float Genie button beside the portrait makes
  detaching discoverable and shows Floating while active.
  The floating chat now shares the Room-panel live message reducer: outgoing
  messages appear immediately, replies stream into the transcript, and history
  refreshes preserve live messages instead of replacing them.
- Keep the compact Genie and members rail visible beside document chat in group
  Rooms. Stop remains available while another job in the Room is still active,
  and document previews retain their last readable version during refresh.
- Group conversation rosters show Online, Idle, or Offline beside Humans on
  Workbench/Desktop and Mobile. Status uses authenticated chat connections and
  app activity; failed reads show unavailable. Multiple connected devices are
  combined, and Agent controls retain their existing behavior.
- Preserve complete conversation text instead of cutting message middles or
  dropping old turns at a fixed percentage of model context. Preparation and
  output allocation share the selected model's context budget; oversized input
  reports context exhaustion. Existing Task and research paging remain available.
- Let Deep Research planning, research and final synthesis use the selected
  model's available output allowance unless explicitly capped. Final synthesis
  no longer retries by cutting findings. Cutoff supervisor, compression and final
  report responses fail research instead of becoming accepted findings.

- Preserve reasoning for direct GPT-6 Astra, Sol, and Luna tool calls through
  the existing Responses integration, including research and memory helpers.
  Hidden reasoning output no longer disables effort or changes their transport.

- Add Claude Opus 5.5, GPT-6 Sol, and GPT-6 Luna to the model catalog for
  Anthropic/OpenAI, OpenRouter, and Venice, with per-route capabilities,
  context/output limits, selection metadata, and cost estimates.
  Expose supported reasoning levels through the existing model controls, and
  preserve selected effort independently of reasoning visibility.
- Keep Opus 5.5 requests compatible with mandatory thinking and full output
  budgets. Main-chat responses that reach a provider output limit retain the
  partial reply and show an explicit incomplete-task error before tool execution.
- Retire the Fireworks DeepSeek V4 Flash 0731, DeepSeek V4 Pro 0813, and GLM 5.2
  catalog routes; the Fireworks replacements already in the catalog remain
  available. New Deep Research defaults use Fireworks GLM 5.3.

- Add `@everyone` to Room mention pickers and typed mentions on web, Desktop, and
  Mobile for users with the `manage_rooms` permission. It addresses current Human
  members through their existing notification preferences, supports encrypted
  messages, and leaves Genies quiet unless explicitly addressed.

- Desktop now presents the official Nautilo Community as an explicit first-run,
  Add Server, and Switch Server destination while keeping private servers and
  manual connection available. New members use a stable, revocable community
  enrollment entry. Existing Guest capability enforcement lets public members
  chat without gaining Genie invocation.
- Add direct TypeSafe and Venice Jev decision routes, alongside OpenRouter. Genies can discover text classifiers and evaluate named Choice, yes/no probability, and rubric-scoring questions in one request. TypeSafe credentials use the existing Server Controls provider setup; decision models remain separate from chat and speech.

- Server Controls → Models now selects the speech model for all Genies from the model catalog. Conversational is the catalog default; Genie voices remain independent, and changes apply to the next reply. The panel keeps Save changes visible and marks unsaved speech selections separately from the active model.
- Voice replies now stream to native iOS and Android players as audio arrives. Stop, Room changes, reconnection, and backgrounding discard stale playback; Genie voice assignments remain unchanged.

Changes on `main` after the source used for Desktop 0.14.44, plus the maintenance
changes recorded here. Inclusion does not assert a server deployment, Mobile
store update, or Desktop/Host installation.

### Added

- Server Admin → Moderation provides partial name/handle search, persistent
  member selection, and bulk kick/ban with individual results. A searchable,
  bounded joining inbox reviews each account's required joining message;
  reusing an Invite does not bypass approval. Grant-aware chat message menus
  also offer kick/ban. Ban removes the author's existing community/group Room
  messages and thread replies, preserving private conversations and other
  people's replies. Interrupted removal is retryable from the saved action.

- Local internal QA servers can use a separately configured Nautilo Gateway
  credential for signed OpenRouter chat, background, and embedding routes. The
  administrator can save the Gateway API URL beside its masked key in Server
  Admin, existing embedding identity is preserved,
  media routes still require their direct credentials, and failed Gateway
  requests are not replayed through retries or paid fallback chains.

- Desktop Float Genie pins a Genie and Room to a dockable orb, waveform, prompt
  or chat window. It hides while the Workbench is active, appears when working
  elsewhere without taking focus, and sends text through the existing Room.
  Activation starts compact, with a visible expand button and a draggable
  avatar/name header. Chat reuses Room history, transcript rendering and the
  wrapping Lexical composer. A quiet detach icon beside the Genie portrait
  replaces the large composer button. Tap-to-record hosted voice, separate
  Stop talking and Stop task controls, and native-picker attachments reuse
  the existing runtime owners. Capture starts off; automatic listening remains
  separate follow-on work.
  The configured Genie avatar appears in every view; the bubble adds a state
  ring and offers an abstract-orb alternative.
  Returning to the main Workbench hides the floating surface even when macOS
  reports stale visibility during a window or desktop Space transition.
  Native Space-change notifications also reapply visibility on repeated swipes.
  Visibility also checks the exact native main window when the panel
  retains keyboard focus. A visible × attaches Genie again in one click.
  While recording, compact views keep the active microphone visible for
  finish-and-send; Escape and the controls menu discard the recording.
  Stop action stays in a fixed position in every view, enabled throughout
  unfinished work and grayed out when idle. The bubble matches the portrait frame, activity ring,
  and separate corner controls used by its compact design.
  Its corner controls leave transparent space at the window edge so the
  circular borders render completely.
  The expanded header stays draggable without a dotted grip beside the avatar.

- Contributor-only floating Genie shell lab with four compact views, screen-edge
  docking and a Nautilo/Persona visual comparison. Voice states are simulations;
  microphone access and external runtime requests are disabled in this first lab.

- Routine Jev delegation for connected websites already under direct Genie
  control through Browser Use. It reuses the browser decision loop, verifies
  fresh observations against the exact operation and control epoch, and returns
  uncertain effects to the Genie without replay. Hosted and ordinary control
  remain available when no eligible decision model is runnable.

- Automatic Jev browser decisions through OpenRouter. Genies can delegate routine
  clicks, exact text, keyboard input and other existing browser controls using
  fresh observations, with normal permissions and usage accounting. Larger
  candidate sets use parallel screening before the final choice. Uncertainty or
  repeated lack of progress returns control to the Genie, which verifies the
  outcome. Delegation appears when an eligible model and activated credentials are available;
  ordinary browser control remains available without Jev.
- Catalog support for decision workloads and optional visual-grounding metadata,
  keeping decision models separate from chat-model selection.
- Read-only admin model catalog with providers, capabilities, and current server
  availability, including decision models without adding them to chat selectors.

- Quiet Events per Human: snooze for an hour, until tomorrow, until a chosen
  time, or until manually resumed. A crossed-out bell replaces the bell and its numbered
  badge disappears while quiet. Event history and unread state remain available;
  the preference follows your sessions on the same server without changing
  anyone else's settings or chat notifications.

### Fixed

- Screenshot messages now render inline in ordinary Room, thread, and Genie chats as
  they arrive and after reload, with authenticated downloads and full-size
  viewing. Accepted image previews replace temporary upload filename labels.
  Mixed uploads preserve rejection feedback when live delivery arrives first,
  and attachment lookup failures no longer suppress saved peer messages.
- Authenticated Guests can attach files to messages in their selected Room,
  while unresolved and blocked conversations continue to reject uploads.
- Desktop users can open Servers and connect another server even when their
  current server does not allow Genie invocation, including Guest accounts.
- Floating Genie distinguishes Sending from running work, with visible send
  progress. Speaker × stops talking; the separate square Stop action control
  remains available while the Genie speaks and works at the same time.

- Room and floating Genie messages summarize recognized legacy attachment
  envelopes as filenames after history reload. Ambiguous envelopes remain intact.
- Moderation recovery now cancels the excluded person's local queued and active
  work through the existing Job and Task lifecycle, preserving other members'
  work. Execution rechecks current access after persistence and before delayed
  starts; exact Task-run checks protect newer runs. Complete cross-process
  enforcement remains under qualification and is reported as pending.
- Artifact downloads recheck current access before and during streaming; ZIP
  export rechecks before returning the archive. Genie invocation, Task dispatch
  and approval resume now reject withdrawn access even when the Human retains
  an invocation grant.

- Relay registration now rechecks and holds current admission through connection
  publication, preventing a pending reconnect from surviving moderation removal.
  Room resumes, listings and rebuilt Namespace envelopes also reject withdrawn
  access despite retained membership.

- Committed moderation decisions now recover audit delivery on server restart,
  deduplicating the existing security log after a lost checkpoint. Recovery
  reconciles current access without repeating a removal; incomplete enforcement
  remains visibly pending.

- Moderation withdrawal now advances existing Namespace authority and excludes
  removed Humans from encrypted recipient plans while preserving Room history.
  Existing WebSocket admission rechecks also honor Server withdrawal, Relay
  credentials cannot reconnect a withdrawn Human, and live Room removal clears
  stale typing subscriptions.

- Room joins, direct member additions and Invite landing now honor persisted
  moderation bans, including parent and subthread scope. Parent membership
  repair preserves child bans, and simultaneous joins cannot survive a
  committed Room ban.

- Server Admin places the Nautilo Gateway URL and key together at the end of
  API Keys, following the separate OpenAI-compatible gateway.

- OpenRouter-compatible streaming no longer counts a provider usage receipt
  twice when the final choice frame also carries cost or cache-write metadata.

- Browser shared-room history verifies retained Human signer evidence for other
  participants. Cancelled protected turns and graceful shutdown close unpublished
  reservations and prevent late publication. Pending sends show progress, and
  authenticated Guests can reach the workspace with their existing permissions.

- Protected history remains compatible with open Browser tabs across server
  upgrades. Sequential protected tool calls no longer reuse a previously
  published stream reservation. Capabilityless tools retain their explicitly
  required PIN approval instead of falling back to ordinary confirmation.

- Speech uses Jessica when no usable voice is configured, preserving explicitly
  assigned Genie voices.

- Browser decision screening splits text-heavy candidate batches when the provider
  reports context overflow. It preserves all candidates and reports irreducible
  capacity errors without implying that a browser action was executed.

- Routine browser decisions use the owning native dropdown to select observed
  options and preserve completed delegation evidence through later verification.
  Recovery guidance returns remaining routine work to delegation after repair.

- Browser decisions distinguish different supplied text values for the same
  field, allowing repeated-entry tasks to stay in one routine delegation.

- Routine browser delegation now preserves complete goals and exact error evidence,
  distinguishes completion and visual handoffs, and detects repeated action cycles
  without treating different actions on unchanged text as automatic failures.
  The shared behavior applies to embedded and connected direct browser control.

- Desktop shell commands honor replacement folder grants without being blocked by
  superseded revocation history. Narrower restrictions and protected paths remain
  enforced. Folder changes reach outgoing messages immediately, and delayed
  startup reads no longer restore an older folder selection.

- Sol, Terra and Luna cost estimates use current standard API rates and whole-request
  long-context pricing, including cache reads and writes. Non-streaming OpenAI
  Responses preserve provider usage details for cache-write accounting.
- GPT-5.6 conversation caching keeps the stable instruction breakpoint while
  enabling reuse of conversation and tool-result prefixes. Prompt time references
  remain stable within each turn instead of invalidating caching at every step.
  Direct OpenAI preserves later runtime instructions in their conversation position,
  preventing browser handoffs from invalidating earlier cached context; fallback
  providers retain their required system-message format.
- Browser prompts retain current and previous observations while older snapshots
  remain retrievable from retained conversation history. Routine handoffs attach
  their exact reason to provider-only tool evidence where possible, preserving
  the stable prompt prefix and original receipts. Both delegated and ordinary
  browser loops benefit from the smaller history. Uncertain actions return the
  underlying browser error and require fresh observation before recovery.

- Embedded browser key and pointer actions select their guest before forwarding
  CDP input, preventing the Workbench composer from retaining keyboard focus
  during browser automation. Controlled browser surfaces keep rendering in the
  background, and viewport screenshots use Electron's native capture path
  without activating the window. Input and capture errors reach the caller.

- Fresh database installations permit legitimate content-access receipt cleanup
  when associated users or content are deleted, while retaining protection
  against direct receipt mutation.

- Video references use one optional **Extra instructions** field; existing role
  guidance remains visible and editable alongside saved instructions.

- Video generation references can apply to all scenes or selected scenes, with
  previews and scope controls beside the scene list. Scene assignments and prompt
  mentions persist across saves and scene reordering; review uses each scene's
  own image, video, and audio references.

- Video generation accepts MP3/WAV audio references from Artifacts, the Media Bin,
  and computer uploads. Audio references retain waveform/playback previews and
  prompt mentions, appear in paid review, and reach Seedance with validated
  source bytes and duration. Audio donors require an image or video reference.

- Routine workspace checks and same-account credential renewal preserve valid
  in-flight saves and editor access. Expiry, revocation and actual access
  changes still invalidate protected requests.

- Human-only chats correctly report no pending Agent approvals. Background
  approval recovery no longer interrupts conversations with a retry banner;
  actual approval requests remain available through their existing prompts.

- Mini-app editors release their live sessions across reloads and recover failed
  cleanup before subsequent agent edits. Read-only previews now tell Genie to
  use saved-document tools, and write guards no longer misidentify every editor
  as Writer. Context updates preserve editor close guards and ongoing media
  operations. Cleanup recovery also covers ordinary navigation without
  cancelling editors in other live tabs. Native Video edits can rename the
  project title durably.

- Desktop content follows window resizing after server switching or changed-identity recovery.

- Desktop can accept a changed server identity from a fresh development profile,
  and recovery-screen actions remain available when its URL includes recovery state.

- Video generation can use references from all currently readable Workspace
  contexts, rechecks access before submission, and shows specific preparation errors.

- Video generation status follows the saved project’s authorized room instead
  of an unrelated open chat. Saved takes remain usable when status is unavailable.

- Audio-only MP4 artifacts show audio waveforms and import as audio even when
  their stored MIME label says video. Stream inspection determines media kind.

- Confirmed Video generations open a dedicated progress pane with animation,
  timing, scene status, recovery, and the saved result. Returning to scene design
  keeps a progress shortcut and does not cancel or resubmit the generation.

- Video uses one searchable media browser for Artifacts, the Media Bin, and
  computer uploads, including batch selection and generation references.
  Cancel closes quietly; actionable media messages can be dismissed. Image
  assets show thumbnails in the editor’s Media Bin as well as the picker.
  Audio cards show their actual waveform with playback and seeking controls,
  including waveform thumbnails and audio previews in the Add media picker.

- Browser Use can carry out requested website work, including creating and
  editing content, on public or connected sites. A task does not require a
  second approval or per-click confirmations. Genies pause for dangerous,
  irreversible, ambiguous or out-of-scope actions and retain Watch live/Stop.

- Open Boards recheck the saved document after a successful Genie edit, so a
  missed document notification no longer requires closing and reopening the
  canvas. Unsaved human edits retain their existing conflict protection.
- Protected website sign-in buttons use the theme's contrasting foreground,
  keeping Done and the related controls readable in light and dark mode.

- CLI release-metadata requests allow up to 60 seconds each, preventing slow
  but valid signed stable releases from failing after ten seconds.

- New Railway template deployments automatically select the latest signed
  stable Nautilo runtime during CLI adoption. Interrupted deployments retain
  their verified release so they can resume after the stable channel advances.

- Enabled Workstation access survives Relay Host replacement without resetting
  its capability revision. Readiness checks validate the live relay binding,
  and shell failures identify revision rollback instead of asking repeatedly
  for approval of the same command.

### Changed

- Browser navigation returns fresh controls when available; routine delegation
  reuses exact named inputs, reports missing arguments, and can gather element
  text. During an active turn, older full-page reads remain exactly retrievable
  while their contents are omitted from subsequent model prompts.

- Provider model choices refresh after credentials are saved without discarding
  unsaved settings. Deep Research now honors configured role output budgets,
  propagates cancellation to model calls, and reports exhausted supervisor
  retries as failures rather than producing an unsourced success report.

- Automatic model selection on Venice and OpenRouter now prefers MiniMax M3 for
  chat, image reading, web summaries, and background roles, and Kimi K3 for Deep
  Research. Explicit model selections retain precedence.
- Automatic embeddings on Venice and OpenRouter now use Qwen3 Embedding 8B at
  1,536 dimensions. OpenAI text-embedding-3-small remains an explicit choice
  through both providers and the automatic choice with only an OpenAI key.
  Existing explicit embedding settings are preserved; existing vectors are not
  migrated or relabelled when the selected model changes.

### Added

- Server release consumers admit the fresh `nautilo-runtime-v2` and `nautilo-bootstrap-runtime-v2` public image namespaces while preserving immutable legacy release and recovery records during the transition.

- Durable named local instances now retain deletion protection across root
  recreation through local deployment-profile authority. Existing local
  Compose profiles fail safe as durable, while disposable fixtures stay
  explicit.

- Administrator CLI artifact relocation can repair restored file and document-history
  references against a verified original backup, with an exact atomic plan and
  byte-verified rollback. Source CLI version 0.1.30 requires separate publication.

- Active video, image, and music generation share flowing ribbon animation with distinct media shapes, saturated light/dark palettes, and a static reduced-motion presentation. Animation pauses offscreen or in hidden windows and leaves real job status, timing, and paid-generation controls unchanged.

- Video now shows the chat generation animation with elapsed and typical timing in both generation modes. Completed HEVC videos pass native inspection and can enter the Media Bin automatically. Import media offers existing Workspace files alongside computer uploads in a bounded, scrollable picker with image thumbnails, video stills, recognizable project names and a visible close button. Picker previews load as their rows become visible and release when closed or scrolled away. Verified identical media copies share one readable picker entry with expandable originals; every Workspace file is preserved. Preview connections are ready before the embedded editor opens and support video seeking without stalling at time zero. Timeline clips have a Delete clip context action that preserves their Media Bin source and supports Undo; generation approval and busy buttons retain readable theme colors.

- Simple generation displays and edits the actual first-scene duration so an old scene override cannot silently replace the entered seconds in paid review. Video has matching spacious Simple and Advanced writing panes, reference thumbnails and multiple-image selection. Native previews use the active server session, and saving while the image picker is open preserves the import. Generate scene acts on the selected scene; Generate sequence appears beside the scene list when there are multiple scenes. Exact-cost approval accepts reference fingerprints correctly, and feedback distinguishes preparation failures from uncertain submissions.

- The compact Apps panel now has search at the top, including matches inside
  collapsed groups. Removed the unavailable install button from both Apps views.

- Protected Reflection can combine supported Records and authored Memories from
  different Rooms using one complete device grant per question. The result is
  restricted to the audience shared by all model inputs, including uncited inputs.
  Independent questions retain shared model batching.

- Browser Use can research public interactive websites without a website login or saved connection. Ask for Browser Use directly, or let your Genie select it when navigation, filters, or dynamic content require it. Ordinary research continues to prefer Tavily. Public jobs include progress, Watch, Stop, and source results. Browser cards distinguish unavailable status and pending settlement from active work, and support status retry.
- Board brings notes, text formatting, shapes, attached connectors, images and
  undo to an infinite canvas under Nautilo Office. Humans and Genies can create,
  edit and reopen canonical Boards in Workspace and granted Current Folder, with
  strict save conflicts and draft recovery. Server images include Board enabled
  by default while preserving explicit disable preferences; the Apps listing has
  a distinct Office icon and an actual editor screenshot.

- Same-Room Reflection can organize protected Records with device-authorized
  inputs and outputs. Questions obtain authority independently while preserving
  shared model batching; plaintext processing remains grant-free. Journal context
  can read Records after their encrypted access binding is reconciled.

### Fixed

- Video timeline snapping preserves exact neighboring clip edges, including media durations between frame boundaries, so adjoining clips meet without a gap or a rejected overlap. The snapped position survives saving and reopening.

- Artifact relocation's backup reader now supports the Node CLI entrypoint as
  well as the signed executable. This is an unreleased source portability fix;
  the published signed CLI 0.1.30 already supports artifact repair.

- Upgrade and full-bundle restore reconcile restricted Memory coordinator grants
  against the installed database schema, so older schemas can be repaired before
  migrations without granting access to immutable or unrelated columns.

- Remote CLI deploy and restore synchronization preserves the target SSH
  operator's ownership instead of copying a workstation user's numeric owner
  and group into the deployment root.

- Sheets documents now include a safe static Reader preview, and Sheets can
  import `.xlsx` workbooks into editable native copies and export saved native
  spreadsheets back to `.xlsx` with explicit fidelity warnings.
- New server images include the native Slides app and its owned Core, Docs and
  Slides engine by default. Fresh installs enable Slides; upgrades and restarts
  preserve a Human's explicit disabled preference.
- Slides creates the saved document before enabling editing on a generic Launch.
  Protected Desktop drafts can reopen through the original editor when a local
  file is moved or deleted, with Save Copy and fresh-version checks preventing
  accidental recreation or overwrite of the original.
- Genies can create native Writer documents, populate them with Writer tools,
  and return the saved document path for opening. Tool discovery includes
  creation and closed-document tools alongside the live review tools.

- Persistent personal Events feed in the web and Desktop Workbench, with live
  unread counts, explicit read controls, Room membership events, and Artifact
  added/shared events. Artifact links check current access when opened; read
  state remains an explicit choice.
- API key coverage summaries in Admin and the server setup guide, showing which
  configured providers support each functionality and linking to key setup.
- Server defaults for image, music, and video generation, with catalogue-backed
  choices. Automatic image selection prefers Venice, OpenRouter, OpenAI, then
  Google; explicit requests and approved media jobs retain their chosen model.
- Broader native Computer Use: existing editable controls, observed accessibility
  roles, pointer buttons and modifiers, flexible drags, foreground input, typing
  pacing, and real pointer movement through the independently updated Host.

- Public rooms now support protected messages and automatic history repair through
  the existing device-assisted workflow. Membership changes resume key catch-up;
  Strict mode waits for authorized key access without falling back to plaintext.

- Venice embeddings and server model selection.
- Live audit review percentages in tool cards.

### Changed

- Move official Railway template source preparation and Marketplace publication instructions to private release custody; customer Railway deployment and adoption remain available.

- Shared Slides/Board selection repaint preserves the focused text input, so
  typing continues at the caret instead of restarting at the beginning.

- Writer builds from Nautilo-owned Docs source, replacing the stale published
  package, generated-path imports, and compatibility shim. Existing documents
  retain the Nautilo save and review lifecycle.
- Desktop source packaging defaults to ad-hoc builds without release credentials.
  Official signing and publication are maintained outside this source tree;
  contributor builds retain native helper identity and artifact checks.

- Mac Desktop replaces the old FFmpeg binaries with prebuilt LGPL FFmpeg 9.0.1,
  uses VideoToolbox for video proxies/exports, and includes complete source and
  license records in every download. Export quality presets now use target
  bitrates; saved settings and H.264/AAC MP4 output remain supported.

- New chat defaults prefer GPT 5.6 Terra; auxiliary model roles prefer GPT 5.6
  Luna when a configured provider offers them. Existing explicit choices remain.

- Provider key fields follow onboarding order, with custom gateways last;
  provider descriptions and key-creation links are clearer and up to date.
- Compose owner setup defaults to manual browser claim; protected-file owner
  creation must be selected explicitly. First-owner configuration now uses a
  permanent password and no longer accepts the unsupported
  `forcePasswordChangeOnFirstSignIn` option.
- Mobile Files now opens directly to its normal list without the All files / Shared with me tabs.
- Clearer Admin encryption-mode controls and diagnostics.
- Desktop and Server now pin OfficeCLI 1.0.148 together. Shared artifact hashes,
  version stamps, and upstream checksum records are checked for parity. The
  third-party inventory includes Cua Driver and separately downloaded security
  scanners.
- Reconciled release, architecture, contributor/agent, Mobile, and changelog
  documentation with source-owned workflows and current product boundaries.

### Removed

- Spreadsheet Lite and its FortuneSheet dependency have been retired. Default
  new server images and fresh app roots include the Wafflebase-based Sheets app
  as Nautilo's native spreadsheet editor; existing Lite documents and
  persisted app copies are not migrated or removed automatically.

### Fixed

- Server upgrades can apply the content-access receipt trigger migration through
  the restricted application database role while preserving the final trigger
  privilege revocation and immutable receipt guard.

- Server restore and automatic rollback pass database credential reconciliation
  SQL through private process input and keep it out of command logs, process
  arguments and operator error diagnostics.

- Failed Board image imports leave saved bytes and revisions untouched; pending
  images remain protected by save/close guards and crash-recovery checkpoints.
- First-party app tool retries keep a stable invocation identity, preventing
  changed arguments from being treated as a new mutation during replay.
- Board keeps note text and range-selection highlights visible while editing
  anywhere on the infinite canvas, including negative coordinates. Text undo
  and redo preserve the note instead of changing the outer board history.
- Stenographer continues processing other rooms when one room’s operation throws,
  so unavailable historical data does not block fresh journal and Reflection work.
- Writer background Tasks retain the requesting Human's live document session
  when the Genie is already busy and the new request runs on a foreground fork.
- Writer documents remain readable in Reader after an accepted review saves
  canonical data without a static HTML preview.

- Markdown editing no longer adds a gap above the workspace, checklist boxes
  align with their text, and completed checklist items are struck through in
  preview without marking unchecked nested items as complete.
- First-run setup invites Genie personalization, preserves explicit completion,
  and exposes Desktop connection details to every signed-in user. Desktop
  downloads open separately from setup.
- Venice chat and Soul generation handle provider-compatible tool schemas and
  response modes. Search no longer requires a Fireworks chat model; Deep Research
  runs in the background with configured chat providers and requires Tavily.
  Failed report synthesis is reported as a failed task.
- Music and video tools refresh after credential changes and distinguish normal
  paid generation from reference preparation while retaining exact-price approval.
- Writer includes its standalone parsing dependency, source startup reports
  missing Sheets preparation, and document creation cards open their results.
- Video projects renew saved-project access and use canonical filenames; browser
  users see Desktop requirements before unsupported editor generation.
- Claimed local Compose instances use container-loopback operator access for
  upgrades instead of retired bootstrap credentials.

- Background processor claims and execution timers honor the recipient’s
  remaining validity, including time spent loading accepted grant material.

- Background Stenographer authorization preserves another server's active
  recipient until expiry, resumes when missing Domain keys arrive, and includes
  current V2 processor work in protection health counts.

- A rejected local patch destination is reported as a path error, with guidance
  for saving Workspace reports, instead of a misleading runtime-unavailable error.
- Security audits finish their documented review plan without turning every
  unassigned inventory file into another review task. Report corrections stay
  focused, sealed reports can be delivered with disclosed sampling, and cards
  distinguish review-plan progress from report review and export.

- Desktop security Tasks retain verified authorization when a Human sends a
  message while the Genie is busy, instead of incorrectly asking for a fresh
  authorized message. Automatic wakes still cannot create local scan Tasks.
- Security audit finalization now returns the exact unfinished file request and
  continuation cursor, preventing repeated searches to guess which page remains.

- Desktop's macOS “Restart & Update” now closes the window after saving open
  work, instead of hiding it and leaving installation waiting for a manual quit.

- Native file content and filename searches now receive the shared sandbox
  configuration required by release Desktop. Missing-configuration errors explain
  recovery without internal planning references.

- Admitted Computer Use no longer inherits Relay's generic 60-second execution
  cutoff. Turn cancellation and explicit deadlines remain effective, and the
  bundled Relay Host preserves the executor's final receipt after cancellation
  instead of replacing it with a generic callback error.

- Computer Use pixel and desktop typing now return Cua's actual zero-delivery
  chunk-size guidance instead of an internal Host error when paced synthesis
  exceeds the driver's per-call budget. No product-wide text limit is added.

- Native Computer Use retains exact-window observation after settled actions and
  offers visual recovery when an inline editor cannot establish window ownership.
  Catalogue guidance distinguishes an edited filename draft from a committed rename.

- Mobile file viewer Save and Edit actions now share consistent button styling and height.
- Conversation history reconciliation from admitted Browser/Desktop devices and
  a stuck **Return to latest** after reopening a chat.
- Mobile streaming, Markdown rendering, message editing, and keyboard-open
  editing behavior. The September 9 Mobile 0.2.0 tester refresh includes
  these fixes.
- Hue bridge rediscovery and pairing recovery.

- Surplus-only servers can select supported chat, helper and generation models
  without direct-provider keys. Key settings highlight qualified capabilities
  and link to the Surplus policy. Unanswered server Surplus calls can recover
  through the initiating user's permitted personal direct key when no direct
  server route exists, with separate cost records for each attempt. Accepted
  media jobs retain their creating account.

- Ordinary Surplus chat and Decision routes can retry the exact model with
  another seller after a confirmed no-seller refusal. Server-first calls may
  then try the initiating user's personal keys after server routes are exhausted;
  personal-first calls stay personal. Privacy-constrained routes keep their
  provider pin, and every attempt retains separate costs and serving-provider evidence.

- Completing Genie customization for the first time opens the user's existing
  Personal chat. If that chat cannot be opened, the wizard offers a retry;
  canceling and later customization still return to the starting page.
  Accounts without server-funding permission receive an explanation and a
  personal-key setup link when they cannot fund chat.

- Administrators can select any active, shareable server invitation for `/join`,
  including Contributor and higher-role invitations. Normal invite limits,
  destination validity and enrollment controls still apply.

## Component release records verified 2026-09-09

These are dated publication/ledger records, not claims about every user's
installed version or the present public CDN pointers.

| Component | Recorded release | Evidence and scope |
| --- | --- | --- |
| Desktop | 0.14.44, published 2026-09-08 | [GitHub Release](https://github.com/agentsea/nautilo/releases/tag/desktop-v0.14.44); source `76b274c79`. Later main changes are listed above. |
| Administrator CLI | 0.1.24, published 2026-09-08 | [GitHub Release](https://github.com/agentsea/nautilo/releases/tag/cli-v0.1.24); independent of the Desktop version. |
| Server | `server-image-34280039643-1`, published 2026-09-08 | [Signed internal handoff](https://github.com/agentsea/nautilo/releases/tag/server-image-34280039643-1) for source `233d391d4`; public stable promotion and target deployment are separate. |
| Mobile | 0.2.0 tester refresh, recorded 2026-09-09 | [Release note](apps/mobile/releases/0.2.0.md) and [ledger](apps/mobile/releases/ledger.json): iOS build 34 / Android code 39 from `a56fc1fbe`, available to TestFlight/Play internal testers; not public store rollout. |
| Computer Use Host | 0.1.19, published 2026-09-09 | [GitHub Release](https://github.com/agentsea/nautilo/releases/tag/computer-use-host-v0.1.19); managed Host publication is separate from the Desktop-bundled seed and client adoption. |

## Source history catch-up — May through September 2026

The previous changelog stopped at May 2. This is a curated reconstruction of
major merged changes since then.
It is not an invented sequence of product releases or an exhaustive commit log.
Individual component releases may contain different subsets.

### September: connected work, Office, recovery, and Mobile

- Added protected Connected Websites with supervised hosted runs, direct browser
  control, steering, reuse, recovery, and voice completion.
- Added complete connected-app packs and Canva results, followed by Airtable and
  Dropbox workflows.
- Moved Desktop Relay transport into a private Host; improved signed Computer
  Use contracts, native controls, coordinated reads, and browser recovery.
- Added Nautilo Office Sheets using owned Wafflebase-derived Core/Sheets source,
  with save/reopen and recovery behavior. Completed Design editing and artwork
  delivery and updated Video editing/generation workflows and reference-path
  recovery.
- Added Workspace file sharing and message timestamps, followed by Mobile
  document/media viewing and save-original actions. Recorded 0.1.2 and 0.2.0
  tester builds in the Mobile ledger.
- Made security research evidence completion, scanner failure recovery, full
  reports, and long-running audit recovery explicit and observable.
- Expanded protected conversation/Memory workflows, device admission, encryption
  coverage diagnostics, and convergence repair. These are scoped implementation
  changes, not a claim that every client supports every encryption mode.
- Improved Reflection, Memory review, Stenographer convergence, and live Writer
  background delegation. Added provider/tool cost tracking and reorganized
  Settings/Admin.
- Defaulted local deployment to the signed stable server channel, repaired
  Railway release selection, and aligned runtime build prerequisites.

### August: Mobile, hosted deployment, native automation, and data protection

- Added the Mobile Web client, paired-phone workstation access, native document
  editing/viewing, push notifications, delegated Task surfaces, and store/tester
  release records.
- Added Railway BYOC deployment, resumable owner setup/day-two operations, and
  signed standalone administrator CLI distribution with authenticated
  administration.
- Added the vendored Cua baseline and independently releasable Computer Use
  contracts/Host, plus protected signed Desktop branch qualification.
- Added authenticated Hermes/OpenCode task harnesses, improved Codex onboarding
  and recovery, and added structured SSH delegation.
- Added Silurus document previews, Design editing, durable media generation,
  and semantic Genie UI guidance.
- Introduced staged protected data/device workflows, later device-wrapped
  Namespace authority and Browser message protection; added explicit blocking,
  content reporting, and account deletion recovery.
- Retired the TUI product surface. The administrator CLI remains.

### May–July: multi-user collaboration and application foundations

- Expanded multi-user Room UX, presence, addressing, floor control, and natural
  routing; added durable asynchronous Tasks and transcript-driven context.
- Replaced bootstrap/default identity fallbacks with request identity, expanded
  capability-driven administration, and added standing approvals.
- Added Memory Library and sharing controls, mini-app runtime, and Writer-first
  Nautilo Office with inline document review.
- Added voice discovery/audition, per-Genie voices, Mobile voice, usage/cost
  dashboards, and scheduled Task management.
- Added signed macOS distribution, signed runtime model catalogues, progressive
  tool activation, and server release/remote deployment recovery.
- Consolidated Workbench into the server's single-origin build-and-serve path;
  the separate Vite dev-server path was retired.

## Historical entries

The original entries below are preserved as records of their time. Their
old unified-version and Desktop version-file instructions are superseded by
[`RELEASE.md`](RELEASE.md).

## [0.3.8] - 2026-05-02

### Added

- Workbench Rooms: room tab strip, searchable Rooms popdown, renameable Rooms, new-chat creation, pinned/restored tab state, drag-and-drop tab ordering, and per-Room composer draft isolation.
- Room history scrollback: room-scoped cursor API and Workbench scroll-up hydration so older persisted messages can be loaded beyond the initial history tail.
- Workbench **Settings → Model**: searchable default-model browser (provider groups, priority / cost / enabled badges, server-default row) replacing the native `<select>`.

### Changed

- Desktop and UI product version bumped to **0.3.8**.
- Legacy sessions are promoted into Room-backed history so historical chats appear as distinct Rooms with title, participant context, message count, and latest activity.

### Fixed

- Room isolation hardening: missing/stale Room routes no longer leave a live composer that can silently fall back into the default Room.
- Tool activity routing now carries lane provenance on `tool.start` / `tool.end` events, preventing tool cards from appearing in the wrong Room.
- Identity-verification resume now rehydrates room-scoped history instead of global latest history.
- Server session route tests now exercise actual route/query behavior instead of source-string checks.

## [0.3.7] - 2026-04-30

### Added

- `CHANGELOG.md` (this file).
- Canonical app semver `NAUTILO_APP_VERSION` (`packages/config/src/app-version.ts`, export `@nautilo/config/app-version`).
- Workbench Settings → Security: **Set / change approval PIN** (enroll vs change via `GET /api/auth/pin-enrollment` + `POST /api/auth/pin` through `apiClient`).
- `@nautilo/api-client`: `getPinEnrollment`, `changePin({ newPin, currentPin? })` (omit `currentPin` for first-time PIN enrollment).
- Server: `GET /api/auth/pin-enrollment` — returns `{ enrolled: boolean }` for the authenticated session user.

### Changed

- Workbench Settings → Security: clearer sub-sections (**Runtime security**, **Account & password**, **Approval PIN**), **Server posture** instead of ambiguous “Details”, inline network summary, collapsible Logto password change.
- Workbench Settings → About: shows **Nautilo product version** (not Electron’s `app.getVersion`), platform, and Electron runtime on desktop; browser build shows `(web)`.
- Desktop `app:getVersion` IPC returns product semver; `electron/preload` exposes `electronVersion` for About.
- `apps/desktop/package.json` `version` set to **0.3.7** to match product semver.

### Fixed

- Logto **account recovery codes**: “Copy all” shows success feedback, uses a clipboard fallback when `navigator.clipboard` fails, and clearer button press affordance on settings buttons.
