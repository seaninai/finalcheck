# Release Notes

This file is the English release notes for FinalCheck. Each entry mirrors the corresponding Chinese entry in CHANGELOG.md.
Format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and version numbers follow [SemVer](https://semver.org/).

Each version uses three sections: ### Added / ### Fixed / ### Improved. A section with no content is omitted rather than left as an empty heading.
Keep each item to one sentence, describe what users actually notice, and avoid internal jargon.

## [0.45.12] - 2027-01-03

### Improved

- Upgraded built-in browser compatibility for Google and Gemini sign-in flows: switches to a desktop Firefox User-Agent and strips `Sec-CH-UA*` headers on Google auth domains, aligns main-world `navigator` signals via a zero-IPC sandboxed preload script (removing conflicting `userAgentData` and `window.chrome`), disables incomplete `FedCm`, and avoids mutating User-Agent inside `will-redirect`; automatically restores Edge identity and AI controls upon returning to normal pages such as `gemini.google.com/app`.

## [0.45.11] - 2027-01-03

### Fixed

- Fixed the composer `tok/s` badge disappearing while waiting for the first token of a new turn: the previous turn's final speed now stays visible in muted style as a placeholder and seamlessly transitions to the new turn's independent cumulative average once output starts streaming.
- Fixed false `ERR_ABORTED (-3)` red status-bar errors (and accidental tab closure on initial redirect) during normal OAuth and Gemini sign-in redirects in the built-in browser.

### Improved

- Switched the built-in browser to on-demand debugger attachment with automatic detach on sign-in pages (Google, Microsoft, and Apple auth domains), keeping manual browsing and login free of debugger attachment while restoring full CDP control when the AI operates normal tabs; also sanitized `Electron/` and `FinalCheck/` from the fallback User-Agent and aligned `Sec-CH-UA` Client Hints across main frames and subframes.

## [0.45.10] - 2027-01-03

### Fixed

- Fixed clicking the pencil ("edit and restart from here") button below historical user messages doing nothing by passing `input` into `useQueueAndRewind`, and aligned edit rewind indices when model-switch dividers are present.
- Silenced internal gateway-recovery notices (such as control-character / lone-surrogate sanitization, orphaned tool-call repair, `tool_choice` fallback, and automatic tool-argument repair) from appearing in the chat stream while preserving them in logs.

### Improved

- Upgraded the composer `tok/s` indicator from per-request spikes to **whole-turn cumulative average speed** (total output tokens divided by total model request time across the turn, preventing gateway burst distortion) with total output, model time, request count, and TTFT on hover.

## [0.45.9] - 2027-01-02

### Added

- Added real-time and final token generation speed (`tok/s`) alongside context usage percentage in the composer footer bar: streams live estimates after first output token, calibrates against gateway completion usage at stream end, shows tokens/elapsed/TTFT on hover, isolates state per session, and auto-hides in narrow widths.
- Added a subtle one-click copy button with brief checkmark feedback below finished assistant replies.

### Improved

- Narrowed and centered the chat reading column, composer, empty state, status banners, and first-run card to a balanced `800px` measure (falling back to `100%` width in the compact Computer Use mini-window), paired with refined composer/bubble glass styling, lighter header framing, and sleek 6px scrollbars.

### Fixed

- Fixed async race conditions on rapid session switching and prevented queue restoration notices, `/compact`, and Steer completion callbacks from leaking into a newly selected session.
- Fixed permission and context popovers not closing on outside clicks, hardened Chinese IME composition guards (`keyCode 229`), preserved composer drafts when canceling historical message edits, and corrected the concurrent chat-running error message.
- Fixed Markdown screen-reader status container positioning and added unmount cleanup for sync debounce timers and auto-scroll animation frames.

## [0.45.8] - 2027-01-02

### Fixed

- Fixed desktop Computer Use falsely rejecting clicks on same-process popups and dropdowns (such as WeChat search results and app context menus) by allowing same-process popup windows in the native point check.
- Fixed `focus` failing to restore minimized windows (such as tray-minimized WeChat) and fixed full-screen clicks on Windows taskbar icons being blocked as occluded by `explorer` in unrestricted mode.
- Removed the redundant "Use my own Edge / built-in browser" confirmation prompt: the built-in browser remains the silent default, and explicitly requested real Edge connections proceed directly without interrupting.

### Improved

- Automatically excluded the FinalCheck CU mini-window from screen captures during desktop automation (`setContentProtection(true)` while active, restored on exit) so it stays visible to you while remaining invisible to AI screenshots.
- Removed the redundant `First entries / Earlier entries` pagination bar from the auto-collapsing process timeline so all entries flow directly into grouped phases and the capped live viewport.
- Propagated frame sequence numbers (`#seq`), action-relative timestamps (`t=+Xms`), and output-scaled `changedRect` deltas from the live frame ring across `computer_screenshot`, `computer_action`, and `computer_sequence`.

## [0.45.7] - 2027-01-02

### Improved

- Upgraded the process timeline to an adaptive auto-collapsing experience: live runs stay inside a fade-masked max-height scrolling viewport (210px normal / 136px in CU mini-window, with a one-click collapse header) instead of growing indefinitely, and completed turns auto-collapse into a single summary bar that expands into grouped activity phases before individual steps and raw tool details.
- Refined thought rows and AI action summaries: active thinking streams inside a compact 4–5 line viewport and collapses automatically to a clean single-line duration badge once finished (removing noisy collapsed previews), while clean AI-written action summaries are displayed directly without being discarded or suffixed with mismatched step counts.

## [0.45.6] - 2027-01-02

### Fixed

- Fixed the chat view staying mid-scroll instead of pinned to the bottom when shrinking into desktop Computer Use mini-window mode, and made the mini stop bar single-line with proper top clearance so it never wraps over chat messages.
- Eliminated mixed Chinese/English text across the process timeline and Computer Use overlay so every label strictly follows the selected interface language (including Thought/Worked-for headers, AI action summaries, overlay banners, stop bar, and golden cursor micro-badges).

### Improved

- Redesigned tool-call rows into a clean sans-serif human-readable activity stream (showing clear actions like file reads with line ranges, grouped desktop step summaries, and command intents instead of raw UUIDs or shell noise) while keeping raw database logs untouched and full raw details expandable on click.

## [0.45.5] - 2027-01-02

### Added

- Added a golden AI cursor UI and action effects during desktop Computer Use: a luminous gold pointer with subtle `FC` badge tracks at 60fps, clicks emit double golden ripples, drags trace glowing dashed paths, and key/scroll actions show compact micro-badges while staying excluded from AI screen captures.

### Improved

- Redesigned the Model settings page: removed intrusive red delete buttons from the provider list and the duplicate header button, upgraded to spacious two-line provider cards and centered Connection/Models cards, and added an API key visibility toggle plus default model badge and one-click promotion.
- Preserved intra-turn `reasoning_content` across tool-call loops for reasoning models such as DeepSeek (with automatic 400/422 downgrade for strict gateways and clean reset on new turns), and unified prefix-cache hit token accounting across DeepSeek, OpenAI, and Anthropic usage payloads.

## [0.45.4] - 2027-01-02

### Added

- Automatically attached Windows UI Automation interactive element snapshots (`#1`, `#2`, `#3`...) to desktop screenshots so `computer_action` and `computer_sequence` can click buttons by `ref` name/number instead of guessing pixel coordinates (zero overhead on non-UIA apps like WeChat).
- Added human mouse-takeover auto-pause during desktop automation: moving your physical mouse immediately pauses automation and releases the overlay without needing to press `ESC`.

### Improved

- Routed `region` zoom screenshots through the persistent fast-capture path (~40–120 ms instead of ~1.15 s) and added localized Chinese/English window title alias matching (e.g. matching Calculator, Paint, Notepad, and WeChat across locales).
- Exempted window probe quota checks in unrestricted desktop mode so launching apps via shell commands is never falsely blocked.

## [0.45.3] - 2027-01-02

### Added

- Added a native pixel coordinate grid overlay option (`grid: true` / `grid_step`) to desktop screenshots, rendering crisp coordinate rulers in milliseconds for dense toolbars and canvas drawing.

### Improved

- Enabled `drag` actions inside `computer_sequence` and increased the sequence cap to 12 steps so multi-stroke drawing and drag workflows finish in 1–2 turns instead of dozens.

### Fixed

- Fixed post-action auto-observations jumping from 1:1 foreground window captures back to scaled full-screen captures, preserving consistent window coordinates and grid settings across steps.
- Blocked terminal Python (`PIL` / `numpy` / `scipy`) scripts from reading temporary desktop screenshots to measure pixel coordinates, cutting real MS Paint drawing from 19 minutes / 136 tool calls down to 85 seconds / 3 tool calls.

## [0.45.2] - 2027-01-02

### Improved

- Enabled unrestricted desktop automation by default in the desktop app, removing app permission popups, read/click tier blocks, strict keyword intent denials (such as retry prompts), and screenshot quota caps.
- Routed foreground window screenshots through the persistent 1:1 native-resolution fast capture path (~40 ms instead of ~1.5 s cold window capture) for crisper UI targets and faster turns.

### Fixed

- Fixed AI-sent `Escape` keypresses (for dismissing popups or snipping overlays) being intercepted by FinalCheck's global Escape stop shortcut; manual user `ESC` still stops automation immediately.

## [0.45.1] - 2027-01-02

### Fixed

- Fixed switching focus from FinalCheck to a background desktop app (such as WeChat) being blocked by the Windows foreground lock or unnecessarily asking to authorize FinalCheck itself.
- Fixed window screenshots omitting the target window handle so the agent can now focus background windows directly without extra process lookup commands and immediately activate the live vision stream.
- Fixed localized app grants (such as Chinese app names or `.exe` suffixes) failing to match the underlying Windows process name during desktop automation.

## [0.45.0] - 2027-01-02

### Added

- Upgraded desktop automation to a live continuous vision stream: once desktop control starts, frames are captured continuously in the background and every click, type, or focus action automatically waits for the UI to settle and returns the fresh screen with change-region feedback instead of spending extra screenshot turns.
- Added a persistent high-speed Windows desktop capture path that cuts full-screen capture latency from ~1 second down to ~70 ms and speeds up multi-step desktop tasks by over 3x end-to-end.

### Improved

- Completed a full-repository modular refactor breaking all 9 core files over 1,500 lines into focused submodules with full behavior parity for cleaner maintenance and faster iteration.
- Exempted live post-action observation frames from the standalone full-screen screenshot cap so multi-step desktop workflows run smoothly without mid-task quota interruptions.

## [0.44.0] - 2026-12-28

### Added

- Enhanced Super-Agent scheduling controls: alongside safe default queuing, Super-Agent can now steer running sessions mid-turn, open fresh sessions in any workspace for parallel work (with live sidebar refresh), and stop stuck sessions after explicit user approval so queued tasks take over automatically.
- Dedicated Super-Agent right rail and centered top avatar header: click the avatar to rename or swap the portrait, view live tool and thinking activity directly beneath the avatar, and use context usage stats, `/compact`, approval bars, and real queue steering.
- Automatic web security playbook loading: normal sessions running pentests, target ranges, or CTF challenges automatically receive the full 01–40 web vulnerability playbook catalog and methodology guidance without triggering repository audit tiers.

### Fixed

- Fixed prompts containing technical read-only terms or read-playbook-then-test instructions from falsely locking sessions into read-only mode, and allowed read-only playbook lookup tools during read-only turns.
- Fixed switching away from Super-Agent and back dropping queued messages, input drafts, and right-rail tabs, and ensured background runs automatically pump queued messages once settled cleanly.
- Fixed the built-in browser view floating over Super-Agent on page switches, along with multiple stream abort, scheduled wakeup, durable queue, and concurrent batch race conditions.

### Improved

- Improved streaming and background dashboard rendering performance with frame-batched token updates, lighter off-page polling, and smart auto-scroll for smoother typing and session switching.
- Cleaned up conflicting system instructions, clarified tool selection boundaries, and added actionable recovery hints to frequent tool error responses.

## [0.43.2] - 2026-12-26

### Fixed

- HTML artifacts now open in the right-rail built-in browser again instead of jumping to the system browser; styles, scripts and images from the same folder and subfolders still load correctly, and opening in the system browser remains available manually.

### Improved

- Interface motion and feedback polished across the right rail, message list, sidebar, composer, settings and dialogs for a smoother, more consistent feel.
- Internal refactoring split several oversized files so future maintenance and fixes are faster, with no behavior changes.

## [0.43.1] - 2026-12-26

### Improved

- HTML artifacts opened from the right panel now open in the system default browser by default instead of rendering inside the panel, with styles, scripts and images from the same folder and subfolders loading correctly.

## [0.43.0] - 2026-12-26

### Added

- Split view: pull another session next to the current chat — hover a session row in the left sidebar and click "⫴" (or drag "⫴" into the chat area, or right-click and choose "Open side by side") to open a full second conversation pane on the right with its own history, composer, and model picker; replies stay in their own pane, "⇄" swaps the two sides, and "×" closes it.
- The Super-Agent "Recently completed" list can now be collapsed and cleared: it starts collapsed instead of piling up, each card has a "×" to hide it, and "Clear completed" removes them all; hidden items are remembered on this machine across restarts and reappear if the task runs again.
- Every session now carries its own right panel: the main chat and the split pane each have a column, visible at the same time, with artifacts, web pages, files and background tasks kept inside their own session's column instead of leaking into someone else's. The two columns share the available width (they collapse to thin strips when space is short, or only the column you are working in stays expanded). The live web page is shown in one column at a time — the other offers "Move the web page to this pane" to switch it over.

### Fixed

- Fixed session titles staying on your first message instead of the AI-generated name: the title request now streams and gets enough budget so reasoning models can produce it, and the new title is typed out character by character in the sidebar.
- Fixed Super-Agent squeezing the chat into a narrow column on the mobile web page: the chat is now full screen, "Task progress" in the header opens the board over the whole page, and "←" returns to the chat.

### Improved

- Removed the box around Super-Agent's "Hide steps / N steps" toggle, leaving only the text and chevron.

## [0.42.3] - 2026-12-25

### Fixed

- Fixed Super-Agent file-writing subtasks falsely landing in "Needs approval" and looping forever on "Approve & continue": full-tool orchestrator subtasks are no longer checked against restricted-mode write checkpoints; split true approvals (permission prompts and session questions) from "Needs review" items, which now offer clear "Mark done" and "Retry" actions.
- Fixed Super-Agent hiding live result-checking activity after subtasks finish and the right-hand task board failing to refresh or leaking live status onto old steps: background wake-ups now stream live "Reviewing task results…" progress and keep Super-Agent's summary reply in chat (while still hiding raw system wake prompts), every task/plan state change immediately notifies the board, settled steps no longer inherit live tool status from newer turns, and finished plans move immediately to "Recently completed".
- Fixed messages sent to Super-Agent disappearing with "This session is still running" when a background report was being processed: active-run detection now reads the real `runId` and the main process returns a language-independent `SESSION_RUNNING` code, so messages queue seamlessly and send as soon as the background turn settles.

### Improved

- Upgraded Super-Agent's live activity and step timeline to match regular chats: while running, live replies stream cleanly above a subtle breathing-dots status bar with human-readable actions and a compact step toggle that expands into the full ProcessTimeline rail (all orchestrator tools have localized labels and summaries, plus a new `resolve_task` tool); completed turns collapse into a quiet single line, and Super-Agent now gives a brief natural acknowledgment before multi-step tool calls.
- Removed the stale pinned "Auto report" rows above the Super-Agent composer for a clean chat layout; "Recently completed" cards in the right panel now expand on click to inspect steps or jump to the session.
- Added complete English translations for the entire Super-Agent UI (sidebar entry, dedicated page, task progress board, relative times, durations, and live tool statuses) with live language switching.

## [0.42.2] - 2026-12-25

### Fixed

- Fixed messages in Super-Agent showing "Thinking…" and then disappearing, or stalling when a background report arrived mid-turn: active streaming turns are no longer overwritten by periodic reloads, and messages sent while busy or during background wake-ups queue automatically and send once the turn settles.
- Fixed image attachments in Super-Agent rendering as raw file paths instead of thumbnails: attachments now use thumbnail previews and the lightbox viewer like regular chats, including image-only sends.
- Fixed clicking a running session in the sidebar from the Super-Agent page getting stuck on the Super-Agent view: clicking an active running session now switches back to chat immediately, and opening a task session switches to its workspace automatically.
- Fixed the right-side "Task progress" board missing manually started running sessions, counting cancelled steps in the denominator (stuck at 0/2), and hiding live activity: the board now reads in-memory live sessions and pending approvals/questions with real-time tool activity and excludes cancelled steps from progress totals.
- Fixed Super-Agent avatar cropping zooming into a tiny center square, chat bubbles ignoring custom avatars, and whole-page scrolling: avatars now crop to the largest centered square with MIME detection, bubbles follow the custom avatar, and the composer matches regular sessions.

### Improved

- Added a single-line collapsible live status bar above Super-Agent replies that updates on each tool call and expands to show full steps; automatic report rows expand on click, and opening the page clears read report badges.
- Improved dashboard performance and maintainability by removing full-session polling, caching avatars and session titles in memory, and splitting the Super-Agent page into dedicated board and bubble components.

## [0.42.1] - 2026-12-24

### Added

- Super-Agent (master controller): a row at the top of the left sidebar (avatar + name + switch). Clicking it opens a dedicated Super-Agent page — chat on the left, "Task progress" on the right showing only dispatched tasks (waiting for approval / running / recently done), no session list mixed in. It never appears in any workspace's session list.
- "Approve to continue" on a task card: the main process re-dispatches the plan's needs-review tasks back to their original sessions; "Open session" jumps to that session.
- Main-process approvals, dispatch and wake-ups for Super-Agent: it can see every workspace session's state, read any session's recent messages, dispatch tasks to other sessions, and relay your answers and approvals. Small completions are only noted internally; it wakes only when a whole plan reaches its end states or someone is waiting on an approval/answer.
- The approval bar now shows "From session: {name}" so you know which session is waiting for you.

### Fixed

- Fixed every command of a Super-Agent-dispatched task asking for approval (even in full-access mode): such tasks now use a dedicated task kind and follow the session's own permission mode, no longer forced per-command approval as a restricted turn.
- Fixed every approval in ordinary sessions waking Super-Agent: only approvals/questions from a dispatched, still-running task session wake it; consecutive approvals in one session wake it at most once (60s cooldown) and count against the plan's wake limit.
- Fixed the Super-Agent session showing up in a project's session list: it is removed from the sidebar lists and from auto-open on project switch.
- Fixed Super-Agent wake-up messages and its automatic replies flooding the chat: the whole wake turn is hidden and shown only as right-side task cards / collapsed report rows; the chat shows only your normal conversation with it.
- Fixed the Super-Agent board living inside a right-rail tab: the rail is back to its original 6 kinds; the board lives only on the dedicated page.
- Fixed the approval bar showing "session unknown": approval events now carry sessionId.

## [0.41.3] - 2026-12-24

### Fixed

- Fixed Send doing nothing when the composer only had attached images and no typed text: the gate only counted text, pasted blocks and comments, so an attachments-only message never went out. The send and queue buttons now count attachments too, and an attachments-only message sends normally (no empty bubble is drawn when there is no text).
- Fixed comment screenshots never reaching the attachment block: the code read a field that doesn't exist (it should read the previews array), so a comment claimed the shot was attached while the request never carried it.
- Fixed the PDF page resetting to page 1 when you switch sessions or tabs: the page number is now stored on the right-rail tab and restored when you come back.
- Fixed the context-usage indicator lagging after switching sessions and showing the previous session's numbers in the meantime: stats are now cached per session so a session you've viewed shows its value immediately, switching no longer waits for the 500ms debounce, and a late response is written back to the session it was requested for.

### Improved

- The send gate, the per-session context-stats cache and the PDF page normaliser are separate pure modules (`lib/send-gate.mjs`, `lib/ctx-stats-cache.mjs`, `lib/pdf-page.mjs`) with regression tests.

## [0.41.2] - 2026-12-24

### Fixed

- Actually fixed the window turning black after quickly releasing a selection box while commenting on a PDF or image in the right rail (0.41.1 only replaced the black screen with an error card): the popover position was computed in a layout effect that called setState with a fresh object every time; once the effect retriggered it nested more than 50 updates (React #185) and unmounted the whole interface. The popover position is now computed during render (no setState), box updates are skipped when unchanged, and the PDF pager width / mobile panel position got the same equality guards.

## [0.41.1] - 2026-12-24

### Fixed

- Fixed the window turning completely black with no message after releasing a selection box quickly while commenting in the right rail: a render error used to unmount the whole interface and leave only the flat dark background. It now shows the error and a Reload button, and logs the stack plus renderer-process crashes so the root cause can be found next time.

## [0.41.0] - 2026-12-23

### Fixed

- Fixed the whole window turning black when you drag a selection box while commenting on a PDF or image in the right rail: the shadow used to dim the area outside the selection expanded into a huge layer tens of thousands of pixels wide, which crushed the GPU on large windows and blanked the window. The selection is now highlighted with four translucent masks (the same change applies to commenting on web page elements).
- Fixed the right rail not showing up at all when the AI opens a page in the built-in browser: the “page opened” notification used to add a tab to the rail without expanding it when it was collapsed, and the “shown in rail” result was hard-coded, so the AI thought the page was visible. The rail now expands automatically and the result reports whether the page was actually shown.
- Fixed only the first 4 attached images being sent to the AI, and images over 10 MB being skipped (attachments over 20 MB could not be saved either). There is no per-message image or size limit now — whatever your gateway accepts is sent.
- Fixed the subagent panel going stale after a background subagent was redirected mid-run: the subagent used to mark its progress as finished when the first round ended, so the panel stopped updating even though the redirected round was still running and it looked frozen. Progress now keeps refreshing during the new round and is only marked done when the work really finishes.
- Fixed losing the previous round's changes when a background subagent running in an isolated workspace (git worktree) was redirected mid-run: every new round used to start from a fresh workspace, so edits and commits from the earlier round vanished. All rounds of the same task now share one workspace, so changes accumulate.

### Improved

- The model-switch notice now stays in the conversation: it used to disappear as soon as you sent the next message. It remains until the model changes again and no longer duplicates the divider line of the next round.
- The provider picker in the model panel opens on hover and lists all providers (including disabled ones). Clicking a provider now just shows its model list instead of switching to it immediately.
- The delete button for a provider in Model settings is now a visible red button on every row instead of only appearing on hover, and the delete confirmation uses the app's own dialog instead of a Windows system prompt.
- Split pure stateless logic out of four files that were over 1,000 lines long into small standalone modules (workflow budget/deadlines, workflow script constants and parsing, tool-argument JSON repair, tool authorization and output helpers, model form helpers for settings), keeping public interfaces and existing behavior unchanged.

## [0.40.7] - 2026-12-22

### Added

- When a background subagent goes off track or you have new requirements, the main agent can redirect it mid-run with `background_task` `steer`: it interrupts the subagent's current round and starts a fresh round carrying the original task, a progress summary from the interrupted round and the new instruction (finished work is not lost, and there is no need to stop and respawn).

## [0.40.6] - 2026-12-19

### Fixed

- Fixed coding requests being wrongly locked into read-only mode so the AI could not run any command: phrases like "don't only look" or scoped limits such as "fix this bug, don't commit / don't change the API" used to mark the whole turn read-only and block even read-only commands like `git status`. Read-only mode now triggers only when you explicitly ask to inspect without editing, allows safe read-only commands while quoting the matched phrase on blocked writes, and unlocks from follow-ups only on an explicit go-ahead.
- Fixed usage stats losing older days after heavy use and "longest session" showing hundreds of hours: the usage ledger used to cap at 5,000 raw records and drop the oldest ones; it now keeps full per-request details for the last 14 days, rolls older days into daily totals kept for 3 years, and splits the longest-session metric whenever there is more than a 30-minute gap between requests.

## [0.40.5] - 2026-12-18

### Fixed

- Fixed scheduled wake-ups saying "no browser tools this turn" and doing nothing: turns started by a scheduled wake-up or a background-task alert used to get read-only tools only, and couldn't even schedule the next wake-up. They now get the same tools as a normal message (built-in browser, file edits, scheduling, …) under your usual permission mode. They never drive your real mouse and keyboard (you may be using the PC), a step that needs your confirmation flags the taskbar, and if nobody answers the reply says what was left undone. Listener events, which carry outside content, stay read-only.
- Fixed one chat failing forever with "gateway connection failed: HTTP 400" while new chats work: the gateway's actual reason used to be dropped and you were told to check your network and proxy; the real reason is now shown. Before every request, broken tool-call history is repaired and characters gateways reject (control characters, half-cut emoji) are cleaned; when the gateway says the context is too long, the history is compacted and the request resent once.
- Fixed UTF-16 files reading as garbage (a null between every character): they are now detected and decoded, and edits write them back in the same encoding. GBK and other encodings still open, with a note that the text may be garbled.

## [0.40.4] - 2026-12-17

### Fixed

- Fixed Cloudflare bot checks in the built-in browser looping forever even after you tick the box (x.com and others): the check widget is a cross-site frame running in its own process, and the browser disguise only covered the main page — the page said "Edge" while the widget exposed "Electron", so Cloudflare flagged it as automation. Every cross-site frame and worker now gets the same Edge identity (user agent, brands, languages) before it starts.
- Fixed the browser disguise sometimes not applying on a fresh tab: the first disguise command hangs until a page loads, and the old code skipped the remaining steps after that timeout.

## [0.40.3] - 2026-12-17

### Fixed

- Fixed bot checks (Cloudflare "verifying you are human") possibly spinning forever: 0.40.2 stopped loading 8 seconds after the page body appeared, which could cut off a challenge script still downloading. Loading is now stopped only when the page is truly stuck (its scripts don't run); challenges and lazy content keep loading in the background.
- Fixed the AI telling you the built-in browser was in private mode and logins would not be kept, when the tab was actually long-term: the navigate result now states the real storage mode (long-term / private).

## [0.40.2] - 2026-12-17

### Fixed

- Fixed "opening a page hung for 19 minutes on Calling browser_navigate": navigation used to wait for every resource with no limit, so a site that cannot be reached directly (such as x.com) or a single resource that never returns kept the whole turn waiting. Now it waits at most 8 seconds after the page body arrives (the stuck resources are dropped and the AI continues with what is there), and at most 30 seconds when there is no response at all, then stops loading and tells the AI the site is probably unreachable instead of retrying.
- Fixed "the session stays named New session after I send a message until I click another session": the sidebar now names the session from your first message the moment you send it, and the AI title is requested right away instead of after the whole reply finishes (measured: a name after 0.4 s and the AI title after 0.6 s; previously only when the reply ended).

## [0.40.1] - 2026-12-17

### Fixed

- Fixed "the AI drove my real mouse and keyboard with a script to click the built-in browser": key and mouse calls hidden in script files (`python humouse.py`, `import hid`) were not scanned, and anything was allowed once desktop control had been granted (e.g. for WeChat); scripts and the local modules they import are now checked, and when FinalCheck itself is in the foreground the script is refused even with a grant, pointing the AI to the browser tools.
- Fixed "the search box on Xianyu / Taobao keeps saying the reference is stale": the placeholder rotates through trending keywords every few seconds and each change was treated as a different control; placeholders no longer count toward an element's identity, so the AI can type straight into the box.
- Fixed "scripted divs and spans cannot be clicked": elements that show a pointer cursor (sort menus like "Price ▾", product cards) now get a ref in the snapshot.

### Added

- New browser_hover for menus that only open on hover (sort by price, filters): hover first, then click the menu item.
- Click, type and hover also accept a CSS selector (e.g. #sort) instead of a ref.

### Improved

- The AI no longer falls back to browser_evaluate to click or type (that hides the AI cursor in the right rail and many sites ignore it); browser_evaluate is now for reading and calculating only.
- Mock Xianyu (rotating search placeholder, hover-only price sort, product cards re-rendered every 2 s), real model, 3 runs each: 0.40.0 → 0.40.1
  - All answers correct: 3/3 → 3/3
  - Search typed for real: 0/3 → 3/3; sort clicked for real: 1/3 → 3/3
  - "Stale reference" errors: 6 → 0; browser_evaluate calls: 20 → 7; actions shown with the AI cursor: 6 → 13
  - Median time: 69 s → 56 s; median tool calls: 14 → 10

## [0.40.0] - 2026-12-17

A major update to the built-in browser: the AI now uses web pages like a person — it clicks through, follows the page you opened instead of building URLs by hand, and you can see where it is clicking.

### Added

- A gold AI cursor in the right-rail browser: every click, type and scroll moves it there with a label saying what the step does (e.g. "open Chapter 2 homework"), clicks show a ripple, and it hides itself before the AI takes a screenshot.
- New human-like actions for the AI: read the full page text (long questions and articles in one go, paginated), real mouse-wheel scrolling, key presses (Enter to submit, Esc to close a dialog, arrows for dropdowns), going back, and listing or switching the right-rail tabs.

### Fixed

- Fixed "I already opened the page in the right rail but the AI insists on starting over": the AI now takes over the tab you are looking at, and follows you if you switch tabs.
- Fixed "clicking an item opens a new tab but the AI stays on the old page": tabs opened by a click are followed automatically and their text comes back with the click; clicking the next item in the list switches back to the list page by itself.
- Fixed "the AI opened half a URL, got 'invalid parameter', then said you were not signed in": links in the page used to be cut at 80 characters, which broke signed URLs on sites like Xuexitong; they are now given in full (very long ones are clearly marked as truncated, click instead), the AI is told to click through rather than build URLs, and an error page after a hand-built URL prompts it to go back and click instead of concluding you are signed out.

### Improved

- Same task (a mock Xuexitong site: open each of 6 unfinished assignments and read question 1), real model, 3 runs each: 0.38.5 → 0.40.0
  - All answers correct: 3/3 → 3/3
  - URLs built by hand: 9 total → 0; "invalid parameter" pages: 6 → 0
  - Median time: 109 s → 59 s; median tool calls: 17 → 9

## [0.38.5] - 2026-12-17

### Fixed

- Fixed "the AI can see the page I opened in the built-in browser but keeps saying it cannot": once FinalCheck's isolated Edge had been connected in any session, that connection stayed alive in the background and took over the browser tools (viewing and clicking) of every later session. The page you were signed in to in the right-hand built-in browser was never looked at; the AI only saw the isolated Edge's QR login page. Now the isolated Edge is used only when you explicitly agree to "Use my own Edge" in the current session; everything else uses the built-in browser, even if that Edge is still running in the background.

## [0.38.4] - 2026-12-17

### Improved

- Web automation no longer asks which browser to use: it uses the built-in browser by default and keeps you signed in (cookies stay on this computer). Sign in once in the right-hand browser for sites that need it (Chaoxing, Xiaohongshu, etc.) and it keeps working, even after restarting FinalCheck. On a shared computer, switch to "One-shot (private)" under Settings → Browser; the sign-in data can be cleared there too.
- "Use my own Edge (real sign-in)" is now only used when you explicitly ask for it; it is never recommended or connected by default.

### Fixed

- Fixed the same question popping up repeatedly: after you declined the real Edge once, the model could ask again on its next attempt. The session now remembers the refusal, uses the built-in browser, and does not show the card again.

## [0.38.3] - 2026-12-17

### Improved

- More parallelism by default: script workflows now fan out to 10 parallel review nodes instead of 4 (the cap stays at 14; you can still tune 1–14 on the run card), the suggested batching of sub-agents in the main chat rises from 2–5 to 2–10, and the default tool concurrency goes from 8 to 10. Measured locally on 16 cores / 31GB: ten sub-agents at once add about 45MB of peak memory and negligible CPU; the real bottleneck is the model gateway's rate limit — lower the number when the gateway is tight.

### Fixed

- Fixed the embedded browser painting only the top half the first time it opens, until you resized the whole app: while hidden, the view kept a 1280×800 viewport; on first show the page fell back to window-sized layout although the rail is only half as wide, leaving the bottom blank. The viewport is now set to the rail view's real size the moment it shows, with a relayout 80ms later, and the renderer adds two forced reports after first paint plus one when the rail's width animation ends.

## [0.38.2] - 2026-12-15

### Added

- Artifact previews now support comments: on Word/PPT (shown as converted PDF), PDF and images, click "Comment" in the toolbar, drag a box around the spot to change, and type the request in the box that appears next to it. Clicking "Add to chat" turns the comment into a chip above the main input; you can comment on several spots, remove individual chips, add more text, and send everything together from the main input. The AI receives each comment's file, page number, region coordinates, screenshot of that region (as an attachment) and request, so it changes only that spot without re-reading the whole document.
- Embedded web pages can be commented on too: click "Comment" in the browser toolbar, then click an element on the page (hovering highlights it); the page freezes as a screenshot with the element boxed, and a composer appears at the bottom. "Add to chat" turns it into a chip above the main input, sent together with the typed text and other comments. The message carries the page URL, CSS selector, element text and element screenshot, so the AI changes only that element's code.
- The artifact toolbar and the image right-click menu gained "Show in folder": locate the file in the file manager instead of opening it with the default app.

### Improved

- The comment box supports Esc to cancel and Ctrl+Enter to send; boxes smaller than 6px are ignored; screenshots are capped at 1600px on the long side so the whole page is not pushed into the context.

## [0.38.1] - 2026-12-13

### Improved

- Video frames now come straight from ffmpeg when it is installed: extracting six frames and tiling a contact sheet takes about 1.7 seconds, a single frame about 0.5 seconds, versus roughly 20 seconds per frame through the hidden-window renderer. On the same real video task (6-second clip, six timestamps), 0.38.0 took 132 seconds and 8 round trips; 0.38.1 takes 92 seconds and 3–4 round trips, with all six timestamps still answered correctly. Machines without ffmpeg fall back to the original capture path automatically.

### Added

- `capture_screenshot` accepts `times`: up to nine timestamps are combined into one contact sheet with time labels, useful for checking pacing and composition at a glance. Single frames remain available for reading text or fine detail (in testing the model uses the contact sheet first and returns to single frames when needed).
- The same image (identical pixels) is sent only once per turn: viewing it again adds no information, so the reply says the file has not changed. A genuinely re-rendered version is attached as usual; pass `force:true` to see an unchanged image again.
- One tool result attaches at most eight images, and one turn views at most 24, so dozens of images cannot flood the context and request body at once.
- Video frames are captured as JPEG, roughly a quarter of the previous PNG size.

### Fixed

- Fixed "video/PDF screenshots in the installed app always failed with 'snapshot channel not initialized'": the packaged main process inlined one copy of the snapshot module while the tools loaded another at runtime, each keeping its own state, and the inlined assignment was tree-shaken away. The state is now shared globally, so video-frame and PDF-page screenshots (including the new contact sheet) actually work in installed builds. Measured on 0.38.0: all four video screenshot attempts failed, and the model had to fall back to ffmpeg frame extraction plus one-by-one image viewing.
- Snapshot pages now time out after 30 seconds: a stuck hidden window used to wait forever (the probe waited 90 seconds without returning); it now fails with an explanation.

## [0.38.0] - 2026-12-13

### Improved

- Editing code is faster: one call can now change several files and several places at once. Changing five files used to take five round trips; a single batch request now covers them. Nothing is written unless every part validates, so a mismatch anywhere leaves all files untouched.
- Different files can be edited in parallel (edits to the same file still queue, so they cannot overwrite each other).
- Scripted file edits (`node -e` / `python -c` doing read → replace → write) are now intercepted and pointed at that batch tool — that pattern bypassed "roll back a bad edit" and "list the real changed lines in the report".

## [0.37.7] - 2026-12-13

### Fixed

- Inspection commands in scheduled wake-ups were being rejected as unsafe: `cd <dir> && ffprobe …`, `ls <dir> | wc -l`, and commands ending with `2>/dev/null` or `|| echo` were all refused, so the AI could not read the video's duration and could only say "I cannot do it". Those common forms now run, while genuinely dangerous ones (`ls & program`, `ls | sort -o file`, `node --version -r script`, command substitution) are still rejected.
- The AI had no way to do a bulk rename, so it tried `sed -i`, got blocked, and was told to "use grep_code" — an answer to a different question, leaving the task stuck. `edit_file` now supports `replace_all:true` to change every match at once, and the block message points to it.

## [0.37.6] - 2026-12-13

### Fixed

- "Automatic turns" (scheduled wake-ups, background-task notifications) used to expose only five read-only tools, so the AI could not verify or hand over its own output: on a real machine the video finished rendering, the AI tried three commands in the wake-up turn, got "unknown tool" each time, and ended with "I cannot run ffprobe on this file" while the right panel stayed empty. These turns can now run read-only inspection commands (ffprobe, ffmpeg -i, ls, stat, file, sha256sum and similar; commands that write, delete or use the network are still rejected), view images, and register artifacts.
- After the AI registers an artifact (present_artifact) the right panel opens and shows it automatically (videos play, images display) instead of leaving only a file name at the bottom of the message. Something you are already viewing is not replaced, and background sessions never take over the right panel of the session you are in.
- Read-only inspection commands in automatic turns no longer raise an approval prompt that nobody can answer and that auto-rejects after 120 seconds — that prompt was the direct cause of the "I cannot do it" message above.
- When the AI calls a tool that does not exist, the reply now says which tool is missing, which one it probably meant, and what is available in this turn, instead of only "unknown tool" and retrying.
- When a file previewed in the right panel has been moved or deleted, you now get "Reload / Close this tab" and a line on what to do, instead of a bare red error.

## [0.37.5] - 2026-12-08

### Added

- Images in the right-side artifact preview can be copied from a context menu: right-click the image for "Copy image" / "Copy image path". "Copy image" places the picture on the system clipboard, so pasting into WeChat, Word or Paint yields a bitmap (gif / webp / bmp / svg work as well).

## [0.37.4] - 2026-12-07

### Fixed

- `/compact` now uses the provider and model of the **current session** (previously the global default provider): when a session had been switched to another provider, compaction sent its request with the global default key — on a real machine chat kept working while compaction reported "balance or plan quota insufficient (HTTP 402)", even though the exhausted key was the other provider. Compaction and chat now share the same provider, and the provider name in error messages matches the session.

## [0.37.3] - 2026-12-07

### Fixed

- Compaction failures no longer show just `HTTP 402`, and the message is no longer clipped to one line: it now names the provider / model and says whether it is "balance or plan quota insufficient (HTTP 402)", an invalid key, rate limiting, or the provider being temporarily unavailable, with the next step (top up or switch to a usable model); long text wraps to show the whole message. Compaction needs a model call to write the summary; a 402 is the gateway's billing problem, not a FinalCheck failure, and the original conversation is untouched.
- Compacting a very large session no longer puts "the whole history plus output" into one request that may exceed the model window: when the prefix plus output does not fit, it switches to the bounded transcript (the full process is still on disk in the transcript file); when it fits, the summary output cap is narrowed and the conversation prefix cache is reused as before. The transcript budget for compaction requests is capped at 100k tokens so a single request of several hundred thousand tokens cannot be rejected by metered gateways.

## [0.37.2] - 2026-12-07

### Fixed

- When a turn tries to wrap up while the checklist is not finished, the AI is now called back to finish the work first instead of stopping and only then appending a "report rejected" note: in a real case the checklist was 2/7 done with one item marked skipped, yet the reply ended on "… needs to be exported". The checklist gate now runs before wrap-up — it asks the AI to finish the remaining items, or to name the impossible / skipped ones under `## Not covered`; only if one nudge does not fix it does the turn end as "checklist unfinished", stating which items are missing.
- The "report rejected (checklist gate)" reasons are no longer pasted twice: if the reply already states the unfinished checklist, the end-of-turn gate does not append the same paragraph again.

## [0.37.1] - 2026-12-07

### Fixed

- Fixed "browser acceptance run stuck": when a script the AI runs in the page triggers a page reload/navigation (for example `location.reload()`), the page context is destroyed but the wait never ends — it used to stay stuck on "running page script" (observed for 2h13m); it now fails within 30 seconds and tells the AI to perform the navigation through a click or typed input instead.
- Fixed "the built-in browser in the right panel and the image lightbox appearing on screen at the same time": opening the image lightbox, renaming a session, the confirmation dialog or the restore-files dialog now hides the built-in browser first and restores it to its previous state when the dialog closes. These full-window overlays could not cover the built-in browser — it is a native window drawn above the whole UI.
- The same cause behind "the browser in the right panel stays bright while a dialog is open and the layout looks off" is gone as well: everything is dimmed evenly while the overlay is open.

## [0.37.0] - 2026-12-06

### Added

- New "listeners": have it watch an external source and wake the AI only when something new appears. `/watch issues owner/repo` watches a repository's new issues (add `10m` to change the check interval, or `bug,ui` to keep only issues with those labels); `/watch run 10m -- command` watches the output of your own script; you can also just say "keep an eye on this repository's issues" and the AI sets it up. The first check only records a baseline (existing content does not count as new), and afterwards the AI reads the new content and reports in the session what it says, whether it relates to the current project, and how it suggests handling it.
- The right panel's Background tasks tab now has a listeners block: name, check interval, last check time, how many items the last check found, with pause / resume / delete. `/watch list` shows this session's listeners and `/watch stop <id|all>` stops them.
- Content delivered by a listener is marked as a system message in the session and is collapsed by default — click "Show full text" to read it; the taskbar badge lights up when the AI has reported.
- Mobile access cannot create a listener or resume a paused one (command listeners run commands on the computer on a schedule); pause and delete are done from the Background tasks tab on the desktop.
- Without `GITHUB_TOKEN`, all issue listeners together make at most 50 requests per hour and wait for the quota to reset instead of failing; with a token the normal account quota applies (5000 requests per hour).

### Fixed

- Command listeners go through the same guards as run_command when created and before every run (dangerous commands, or commands that simulate the keyboard/mouse or change window state, are rejected), so rewriting the script they reference after creation is caught too; when the AI creates a command listener on your behalf an approval bar appears that says "runs in the background every N minutes" (in full-access mode it does not prompt, just like running a command).
- When a single check finds a lot of new content (for example a command that suddenly prints dozens of lines), at most 8 items are expanded at once and the rest are delivered by the next check rather than dropped.
- `@file` / `@session` references inside external content are no longer expanded: previously a single issue containing `@session:…` could pull another session's full transcript into an unattended turn.
- Listener failures are handled by kind: a missing repository or missing permission disables the listener right away with a reason; network errors, timeouts and non-zero exit codes back off and retry, and only many consecutive failures disable it; an exhausted GitHub quota waits for the reset instead of stopping the listener.

## [0.36.5] - 2026-12-06

### Fixed

- After typing several lines in a session's input box without sending, switching to another session, sending a message there and switching back now keeps the input box at the height it had while you typed, instead of collapsing to one line that you have to scroll through.
- Unsent drafts (text and attachments) are no longer lost when switching between sessions in different project folders.
- When "Edit and restart from here" puts a multi-line message back into the input box, or a queued message is taken back into it, the input box now grows to fit the content; the same applies when returning from the settings page with a draft in place.
- When the window gets narrower with a multi-line draft in the input box (for example when the right panel opens) and the text wraps onto more lines, the input box grows with it instead of hiding the text; a draft longer than the height limit is left scrolled to the end of the draft when you switch back to the session.

## [0.36.4] - 2026-12-05

### Added

- When FinalCheck changes a web page or front end (buttons, dialogs, forms, tabs and so on), it now clicks through the affected flows in the built-in browser like a user before handing over, checks the console for errors and fixes what it finds; testing its own local pages no longer asks you to pick a browser mode first. Across 16 page-editing test tasks, the share where it actually clicked through went from 9 to 16, and the control page was never broken.

### Fixed

- Running page scripts in the built-in browser with the `() => {...}` function style no longer fails with "An object could not be cloned" and retries over and over; returning page elements or element lists directly now gives readable results too.
- During development tasks, a reply that ends on the next planned step ("…now adding the parameter to the unit test." / "Before committing, first confirm …") now carries on instead of stopping to wait for you to say "continue" (calibrated by replaying 464 turns across 12 real projects: caught cases went from 2 to 5 with no false positives).

## [0.36.3] - 2026-12-05

### Fixed

- When the AI, midway through a development task, replies with only its next step (such as "Pushed. Now installing the deps and taking a look at the settings page:"), it now carries on and does that step instead of stopping until you say "continue".
- Text typed but not sent in one session no longer follows you into another session's input box; switching back restores the unsent text and attachments.

## [0.36.2] - 2026-12-04

### Fixed

- The update button in the bottom-left corner ("Update v…", "Downloading …%", "Restart to install") is no longer cut off at the sidebar edge: while an update is shown, Settings collapses to its gear icon to make room.

## [0.36.1] - 2026-12-04

### Fixed

- Asking FinalCheck to "check this feature / PR / branch and fix anything wrong" now tests it against the requirements, adds edge cases and fixes what it finds, instead of first asking for an L1/L2/L3 tier and producing an unrelated security audit report; asking to audit a project or run a security check works as before.
- Editing an earlier message (including one with images) while a task is still running now stops the task and restarts from that message with your edit; previously the edit was appended at the end as a new message and the old conversation stayed.
- Sending a message with an image no longer shows a "cross-project access: 1 folder …attachments…" notice every time.

### Improved

- Your computer no longer goes to sleep while a task is running (only sleep is blocked; the screen can still turn off and lock), and normal sleep returns as soon as all tasks finish; set keepAwakeWhileRunning: false in the config to turn this off.

## [0.36.0] - 2026-12-04

### Fixed

- When a project lives in a git repository, FinalCheck's session history, memory and local database no longer show up in git status or get committed by `git add -A`.
- The built-in browser now reads text that sits in plain page blocks (such as a result that appears after a click, a price, or a hint), so it no longer has to read it off a screenshot and misread it.

### Improved

- Reordering sessions and workspaces in the sidebar feels immediate: with a mouse, just press and drag, with no hold-still wait first, and a slow click no longer gets swallowed as a drag. On touch you still press briefly before dragging, and the wait is shorter.

## [0.35.9] - 2026-12-03

### Fixed

- Development tasks continue when the model ends a turn with only a statement of its next action. If work stays incomplete, FinalCheck says so.

## [0.35.8] - 2026-12-03

### Added

- Press and hold a workspace or a session in the sidebar to reorder it. FinalCheck saves the new order when you release it.

## [0.35.7] - 2026-12-03

### Fixed

- Project rules survive concurrent saves. Nested AGENTS.md rules apply to their directories, and truncation is disclosed.
- Durable runs record operation checkpoints and flag empty, partial, and unverified outcomes for review.
- Tool availability follows the latest user request, including read-only requests and explicit desktop authorization.
- Shortened tool descriptions and aligned command guidance with runtime behavior.

## [0.35.6] - 2026-12-02

### Fixed

- Taskbar alerts appear when the AI finishes a reply or asks you a question.

### Added

- Copy standalone link blocks and code blocks from their top-right corner in chat.


## [0.35.5] - 2026-12-01

### Fixed

- Completed tasks show a smaller yellow dot at the top right of the existing Windows taskbar icon, which clears on any click inside the FinalCheck window.

### Improved

- Model Vision (image input) is enabled by default and respects existing opt-outs.


## [0.35.4] - 2026-12-01

This release makes FC lighter: about 120MB less on disk after install, and it no longer keeps growing with use.

### Fixed

- **URLs are no longer treated as "cross-project folders"**: a message containing a URL such as `http://127.0.0.1:8080/` triggered "Cross-project access to 1 folder: p:\127.0.0.1:8080", misreading the URL as a path on drive P; only real drive paths are recognised now, and full-width punctuation right after a path is no longer counted as part of it.

### Improved

- **The installer ships only what the app needs at runtime**: development tools such as TypeScript and ESLint (over 100MB) were being installed on your machine; now only the packages the engine actually uses are included, and the bundled Git documentation (24MB) is no longer packaged.
- **Old files are cleaned up automatically**: long-output archives, tool screenshots, background-task logs and pre-edit snapshots used to pile up forever; one minute after startup, files older than 30 days are removed in the background, without slowing startup or touching chats and settings.
- **The built-in browser cache has a cap**: it used to grow without limit, reaching hundreds of MB in a month; it now evicts the oldest entries once it passes 200MB.


## [0.35.3] - 2026-11-30

### Fixed

- **The side-panel browser stays in place after zooming the UI**: after Ctrl + zoomed the interface, the embedded browser was drawn smaller and shifted up-left over the chat; it is now positioned using the current zoom factor and fits the panel at any zoom level. Workaround on older versions: Ctrl + 0 to reset the zoom.


## [0.35.2] - 2026-11-30

This release makes scheduled work actually dependable: long tasks run in the background, survive a restart, and re-deliver instead of silently vanishing.

### Added

- **`/long` hands a long task to the background**: `/long <goal>` to queue it, `/long list` for progress, `/long cancel <id>` to stop it, `/long resume <id>` to review completed steps and continue. Tasks are written to disk, so they are still there after a restart, and an interrupted one is marked for review instead of reported as finished.
- **`/long` now appears in the slash menu**: previously it was only recognised by an inline pattern in the composer, so typing `/` never showed it.

### Fixed

- **A scheduled wake-up is no longer lost when the window is not listening**: delivery used to advance the timer before notifying, so if the window was busy or minimised the occurrence was gone for good; the timer now advances only after delivery succeeds, and a failed attempt is retried on the next cycle.
- **Long tasks cannot touch things when nobody is watching**: unattended turns always behave as "ask every time", reusing no earlier approval and ignoring full-access mode, so a real prompt is required; pressing stop rejects immediately instead of leaving it hanging.
- **Every finished answer raises the yellow taskbar dot and a bubble pop**, including background task completion and `[ALERT]` lines; a pending question is never overwritten with "done".
- **Normal multi-step work is no longer misread as idling**: when several turns in a row use a single tool, any successful write, command or sub-agent counts as progress, so the "just take the next action" nudge stops firing during an ordinary read sequence.


## [0.35.1] - 2026-11-29

This release makes the AI keep its word: when it says "I'll check back in a few minutes" it really does, and a long task that goes wrong can wake it up right away.

### Added

- **The AI can schedule its own check-ins**: when it says "I'll look at the training every few minutes", it now sets a real timed wake-up (with a repeat count, cancelled by the AI when no longer needed; a "wake-up triggered" notice appears in the chat) and comes back on time to read the log and report; before, it only promised and never woke up on its own.
- **Background tasks can wake the AI immediately**: a line starting with `[ALERT]` in a background command's output (for example a monitor script spotting full VRAM, a sudden slowdown or a NaN loss) reaches the AI at once while the task keeps running, instead of waiting for it to finish.
- **Every command says what it is for**: the timeline, background task panel and completion notices show a one-line purpose such as "check the training process is still alive" instead of a long raw command; expanding still shows the full command. Browser and desktop clicks and typing each carry a short note too.

### Fixed

- **Scrolling near the bottom of the message list no longer stutters**: each scroll step near the bottom used to redraw the whole interface (one measured scroll had 8 long tasks and 1.4 s of jank); now only the "jump to bottom" button updates.

### Improved

- **System prompt rewritten**: restructured after Claude Code into sections of short, actionable principles, without historical patches, specific app names or incident stories; browser and desktop rules moved into those tools' descriptions so they only take context when used. The dev-mode prompt went from about 8,000 to about 5,200 characters.
- **A short reminder after each message**: for tasks it reminds the AI to size the job and split independent work; for questions it reminds it to label untested claims as guesses; after you say "hold on" it keeps answering only until you say "go". The reminders are identical every turn, so prompt caching is not broken.
- **Hard rules for long training runs**: measure peak VRAM on the longest sample first; write logs to a file unfiltered; on Windows / WSL, VRAM sitting at the limit is treated as a fault (it silently spills to shared memory and runs dozens of times slower).

## [0.35.0] - 2026-11-29

This release makes the AI work more like a senior engineer leading the job: opinionated, well-judged, and brief.

### Improved

- **Recommendations commit to one answer**: asked "which database / framework", it recommends one and says why, with at most one line on the alternative, instead of "pick A or B".
- **Effort matches the request**: "write a small tool" now gets one working script plus one run proving it works, not a full test suite and undo log; the same task went from 3m22s and 34 tool calls to 56s and 8.
- **No more blind visual testing for websites**: when the model can't see images, it checks that pages load without errors and key sections are present, then hands them to you, instead of writing pixel-analysis and contrast scripts; a three-page site went from 7.5 min / 88 tool calls to 4.5 min / 44, still a Vite + React + TypeScript project.
- **Reports lead with the result**: the first sentence says what was done or what the conclusion is; small jobs are reported in a few lines, without pages of headings and feature lists.
- **Numbers are read with their meaning first**: when judging memory it separates "actually used by processes" from "cache that still occupies physical RAM"; when you push back it re-checks the facts — holds its ground with evidence if it was right, corrects itself once if it was wrong, no flip-flopping.
- **New projects stay inside the project**: scaffolding goes into the current project folder (a subfolder if it isn't empty), never outside it.

## [0.34.9] - 2026-11-29

This release fixes something invisible: when the AI loaded a methodology skill, the timeline row had no name at all.

### Fixed

- **Skill rows show which category was loaded**: every `read_playbook` used to render as the same hard-coded "Skill" row, so four different categories looked identical; rows now show the category that was actually loaded, the companion file name, and the handbook's character count.
- **Expanding a skill row no longer shows "undefined chars"**: when the result was large, the summary stripped the locator fields along with the body, so the detail panel read no category and no count and rendered `undefined chars` above an empty block; the category, file name and character count now survive, and if the body is missing the panel says plainly that the conversation and the model's copy are unaffected.

## [0.34.8] - 2026-11-28

This release makes the AI align with industry practice before starting work, adds three guardrails against risky moves, and merges codex's mobile stability fixes.

### Added

- **Tech choices follow industry practice**: new projects start on the mainstream stack — websites get a Vite + React + TypeScript project instead of bare HTML; fine-tuning follows the HuggingFace + PEFT/LoRA pipeline; scraping uses Playwright; existing projects keep their own stack.
- **Three guardrails**: estimation questions are answered with estimates only (no more loading an 18GB model into VRAM to answer "how much VRAM"); long-running background tasks are user assets — stopping them requires confirming checkpoints and your approval; unverified conclusions are labeled as speculation and key numbers are re-computed.
- **Taskbar notification for finished tasks**: when a task finishes or is interrupted, the Windows taskbar icon shows a yellow dot and FinalCheck plays a short bubble pop (native WinMM audio with a bundled sound file — no PowerShell).

### Fixed

- The compaction scenario is more tolerant of system-prompt growth (test window and fixtures rebalanced).
- **Files selected on a phone reach the composer even when uploading takes time** (previously dropped silently after 1.5 seconds).
- **A phone can retrieve a long-running task's result for ten minutes after completion.**
- **Background commands that produce a burst of output retain the final lines in the output panel and completion notice.**

### Improved

- **Compressing large mobile responses no longer blocks the desktop main thread**, and expired task results are released automatically.
- **Reopening an active session avoids redundant snapshots and overlapping status requests on slow connections.**

## [0.34.7] - 2026-11-28

This release makes the AI better at doing things at the same time: independent commands run together, and it knows what GPU you have. Switching sessions on the phone is faster too.

### Added

- **Independent commands run at the same time**: several unrelated commands the AI sends in one reply (e.g. three independent scripts) now run concurrently instead of one after another; a three-script task went from 69s to 53s.
- **Wait on several background tasks at once**: after sending several long jobs to the background, the AI can wait for all of them together and then continue.
- **The AI knows your GPU**: the runtime environment now states your GPU model and memory (or that there is no NVIDIA GPU), so local OCR / LLM work defaults to the GPU build.

### Fixed

- **Waiting on one background task no longer swallows others' completion notices**: previously, notices for other tasks that finished at the same time were consumed too.

### Improved

- **Work requests remind the AI to split the work**: tasks that need action now remind the AI to run independent parts as parallel sub-agents, send long jobs to the background, and do inherently sequential work itself; it gets one more reminder after 8 solo steps. Small tasks and plain questions are handled directly as before. (Note: the "AI parallelizes on its own" item in 0.34.6 was not reliable in testing; the current model still usually doesn't spawn sub-agents by itself, and this is still being worked on.)
- **Faster session switching on the phone**: tool output and reasoning are trimmed before sending (message text untouched; the largest session transfers about a quarter of the data), only the latest 30 messages render first with earlier ones a tap away, desktop-side compression no longer stalls, and a progress bar shows while loading.

## [0.34.6] - 2026-11-28

This release makes finding history and waiting on results faster: Edit jumps straight back to the message, and typing in long sessions no longer lags.

### Added

- **Edit jumps back to the message**: clicking the pencil on an earlier message scrolls the view to it with a gold highlight and refills the composer — no more scrolling up by hand.
- **Abandoned checklists dismiss themselves**: when the AI answers a full turn without updating the pinned checklist, the panel folds back into the message history; a new checklist lights it up again.
- **Background commands state their purpose**: backgrounded commands carry a plain-language label (e.g. "download model weights", "switch pip mirror") shown in the task panel and completion notices, instead of a raw command.

### Fixed

- **Context compaction no longer fires twice**: the once-per-turn compaction at long-conversation turn starts could re-summarize the boundary it had just written (an extra request and an extra boundary); now it compacts at most once per turn.

### Improved

- **The AI now parallelizes and uses the background proactively**: medium-or-larger tasks get split into 2-5 independent subtasks dispatched as multiple subagents in one reply; long-running work goes straight to the background (per-session concurrency cap raised from 6 to 10) and reports back automatically.
- **Local model tasks prefer the GPU**: before running local OCR / speech / transcoding it checks the GPU and picks the CUDA / nvenc build when an NVIDIA card is present.
- **Typing in long sessions no longer lags**: input echo dropped from ~20 ms to ~2.5 ms per keystroke and no longer slows down as the session grows (typing no longer re-renders the whole message tree).

## [0.34.5] - 2026-11-27

This release teaches the AI to tell a question from a task, and background tasks no longer report false failures.

### Fixed

- **Background commands no longer show "failed" when they succeeded**: a background command such as a download could finish fine yet show "failed · exit code 2 · no output"; now the exit code and output are shown as they really are.
- **Background research reports no longer go missing**: after FinalCheck restarts, it no longer sends a "background task finished" message that carries no result.
- **Normal development is no longer blocked by the window-probe limit**: checking processes or running your own scripts is no longer blocked; repeated window lookups are limited only while operating the desktop.

### Improved

- **Questions get answers, not actions**: when you ask for an opinion, an explanation or a plan, the AI answers or lists steps instead of installing environments, writing scripts and running long chains of commands; it starts work when you say so.
- **Answer length fits the question**: "just answer me" gets a few lines, not headings and tables everywhere.
- **Heavy work is announced first**: before installing dependencies, downloading large files or keeping the GPU busy for long, the AI says what it will do and roughly how long it takes.
- **Knows today's date**: the AI now knows the date, weekday and system environment without running a command.

## [0.34.4] - 2026-11-27

This release stops phone access from dropping now and then, and makes it faster.

### Fixed

- **Phone no longer disconnects for no reason**: before, a slow reply from the public URL made FinalCheck rebuild the whole tunnel, cutting off everything in progress on the phone; now it rebuilds only when the server really cannot reach this computer, and a slow network only shows a notice.
- **Reconnects no longer wait longer and longer**: after a tunnel rebuild, the old connection exiting is no longer counted as another drop, so the reconnect wait no longer doubles for nothing.

### Improved

- **Faster on the phone**: the phone no longer uploads the whole conversation to the computer at every step to count context usage; the computer counts it from the saved session, at most once every 3 seconds, and opening a session sends its lookups at the same time, saving a round trip.
- **Brief network hiccups no longer show errors**: viewing and refreshing on the phone retry automatically through a network blip or tunnel reconnect; actions that change things, like sending a message, are not retried, so nothing is sent twice.

## [0.34.3] - 2026-11-27

This release makes opened images sharp, lets you zoom the interface, and leaves the remote-access server entirely up to you.

### Added

- **Interface zoom**: Settings → Appearance now has zoom buttons and the current level, and like a browser you can press Ctrl + = to zoom in, Ctrl + - to zoom out and Ctrl + 0 to reset; the size is remembered.
- **Pinch zoom on phones**: on Android you can pinch to enlarge small text and image details.

### Fixed

- **Opened images are no longer blurry**: on the computer and the phone an opened image now shows the original file, filling the window; click again to view it at actual pixels and scroll around.

### Improved

- **No preset server for remote access**: the installer contains no server address; to use remote access, enter your own server in Settings → Phone access. LAN access works as before.

## [0.34.2] - 2026-11-27

This release adds Phone access: your phone browser opens the FinalCheck running on your computer, synced live both ways, and FinalCheck can connect to your own server for access from anywhere.

### Added

- **Phone access**: turn it on in Settings → Phone access and your phone browser uses FinalCheck on this computer: same sessions, same turn, messages from the phone appear on the computer live and vice versa; approval and question cards answered on one side close on the other.
- **Each side keeps its own view**: the phone and the computer can sit in different projects and sessions, so you can work in chat A on the phone while chat C runs a task on the computer.
- **Phone button in the sidebar**: a phone icon next to Settings opens the QR code and pairing link, and shows which phone is connected, whether it is online, and whether it came over the internet or LAN. The icon turns green while the phone is online.
- **Internet access (SSH tunnel)**: enter your server and public URL and FinalCheck opens a reverse tunnel itself, reconnects when it drops, and checks every minute that the public URL really loads; when it does not, it tells you why (for example 502 means the tunnel is not connected).
- **Start at login**: FinalCheck can start in the tray when you sign in to Windows, so your phone can always connect.

### Improved

- **Phone UI fits small screens**: the sidebar and settings navigation become drawers, long press acts as right click, and buttons keep their desktop size; screenshots and long outputs are compressed and fetched separately, so weak connections no longer stall and drop.

## [0.34.1] - 2026-11-26

This release fixes "it keeps asking even though I already allowed it" and "I can't open my own screenshot": full access no longer interrupts you, files in the same folder are asked once, @ now references sessions, plus a taskbar red dot and UI zoom.

### Added

- **A red dot on the taskbar when the AI needs you**: when the AI asks you something or finishes a task, a red dot appears at the bottom-right of the taskbar icon with a soft system chime (only when the window is not in front). Focusing the window clears it.
- **UI zoom**: `Ctrl/Cmd` + `+` to zoom in, `-` to zoom out, `0` to reset, from 50% to 300%. The level is remembered for the next launch.

### Fixed

- **Full access no longer asks anything**: with "Full access" selected, reading private keys, reading files outside the project, or deleting things outside the project still popped a card. Full access now runs straight through. The only things still blocked are catastrophic commands (disk format, shutdown) and the two actions that need your own consent: controlling your computer and connecting to your real Edge.
- **A folder is now approved once**: "Allow for this session" used to be keyed on the full file path, so after approving `validate.mjs`, reading `draft.mjs` or `review.mjs` in the same folder popped a new card every time (measured: a dozen approvals and it still asked). Outside-project reads are now keyed by folder, so one approval covers every file in it; private keys are still confirmed per file (allowing one key must not unlock its neighbours).
- **Your own screenshots can be opened**: clicking an image you pasted used to show "Access to a sensitive path is blocked" in the side panel, because the attachments folder was treated as sensitive. The attachments folder is now readable; `config.json` and the session database are still refused.

### Improved

- **`@` now references sessions**: `@` used to reference project files; it now references historical sessions in this project — the AI receives that session's full transcript to read, which is far more useful than a file snippet. Typing `@path` by hand still references a file.

## [0.34.0] - 2026-11-26

Three things in this release: closing the window leaves FinalCheck running in the system tray; questions no longer have a per-turn cap; and three real holes in the "out-of-bounds access asks you" machinery are fixed.

### Added

- **Closing the window sends FinalCheck to the system tray**: ✕ no longer quits. The app keeps running behind the small tray icon, so scheduled wake-ups and background commands keep going. Clicking the icon brings back the same window — sessions, the running turn and browser tabs are all still there, it does not open a fresh one. Right-click the icon for "Open FinalCheck / Quit FinalCheck"; only that Quit really ends the process.

### Fixed

- **Allowing a read is not allowing a write**: after choosing "Allow for this session" to read a key, the AI could previously overwrite that same key **without asking you again** — the file was replaced outright (reproduced: the private key was replaced with model-supplied content). Reads and writes are now tracked separately, so a write still asks; if you decline, not a single byte of the file changes.
- **Deploying no longer means one card per command**: "Allow for this session" used to be keyed on the **exact command text**, so `ssh … 'ls /opt'` and `ssh … 'df -h'` counted as two different approvals, and a deployment with ten ssh/scp calls asked ten times. It is now keyed on "which program, touching which key" — allow once and later ssh / scp / rsync / sftp calls with the same key go through; a different key asks again.
- **`scp` / `rsync` to a server are no longer blocked**: a remote form such as `rsync -av ./out/ box:/opt/x/` was read as a `T:` drive path and rejected as "references a path outside the project". The remote path lives on the other machine; the local gate cannot and should not judge it.
- **Errors now say what actually happened**: when you clicked "Don't allow" on a key access, the result used to read "rejected by the policy gate", which led the model to invent explanations like "this turn hit its rejection limit". It now distinguishes `user-declined`, `user-cancelled` (you pressed stop) and `ask-unavailable` (sub-agents, which have no way to ask).

### Improved

- **No more per-turn cap on questions**: a turn used to allow at most 3 questions and refused the 4th. That conflicts with "out-of-bounds access asks you first" — a few commands during a deployment used up the budget, so the 4th key confirmation could not be asked at all. Questions are now unlimited.
- **The green compaction dot in the composer is gone**: compaction already shows a sweeping "Compressing context…" divider in the message stream; the extra green dot on the model button was redundant, and in narrow windows it sat against the cube icon and looked like a rendering glitch.

## [0.33.9] - 2026-11-25

Three things in this release: web pages open in the side panel no longer burn CPU while hidden; touching private keys or folders outside the project now asks you instead of being refused; and images and the side panel can be opened by you directly.

### Added

- **Out-of-bounds actions ask you instead of failing**: when the AI wants to read a private key or credential, read or write files outside the project, or delete something outside the project, you get a card: "Allow once / Allow for this session / Don't allow". Deploying to your server with your own key now works; catastrophic commands such as formatting a disk are still refused outright.
- **Open the side panel yourself**: a new button at the right of the chat header, plus a "+" new tab in the side panel, lets you open the browser, search and preview project files, or watch background tasks without waiting for the AI.
- **Click images to view full size**: images pasted into the composer and images in your sent messages open full size on click (Esc closes, arrows switch between several), with a one-click "Open in side panel".
- **See what the AI looked at, step by step**: when the AI takes a page or screen screenshot or views an image, that tool row shows the file name (hover for the full path); click it to open the image in the side panel.

### Fixed

- **Hidden pages in the side panel no longer run at full speed**: after collapsing the side panel or switching tabs, invisible pages kept rendering animations (one animated site cost over 10% CPU). They now freeze after 20 seconds without AI use and CPU drops to near zero; switching back or any AI action resumes them instantly with the page intact.
- **Screenshots no longer pile up under the answer**: check screenshots stay in the step that took them; the bottom of the answer only lists files the AI delivered or changed.
- **Browser screenshots work while the window is covered**: with FinalCheck behind other windows, page screenshots used to fail with "tab not shown"; they now succeed.
- **Terminal color codes are no longer treated as paths**: codes like `\x1b[32m` in a command used to be flagged as "outside the project" and blocked.

### Improved

- **Side panel file list hides FinalCheck's own data**: the .finalcheck session database and logs are not listed, and other hidden folders sort last.

## [0.33.8] - 2026-11-25

This release fixes "I never get update prompts": update checks now query the project website in addition to GitHub, and whichever source has the newer version wins; a failure on one source no longer reports an error as long as the other one answers.

### Added

- **The website as a second update source**: update checks now ask both the website and GitHub and take the higher version. The website's installer links are reachable from mainland China, so users who cannot reach GitHub still get update prompts.
- **One failing source is not an error**: if the website is down it falls back to GitHub, and if GitHub is down it uses the website; an error is only reported when both are unreachable.

## [0.33.7] - 2026-11-25

This release is mostly UI polish: a cleaner chat, a settings page that shows only what you use, and background commands you can watch like a real terminal.

### Added

- **Terminal window for background commands**: Expanding a command in the background tasks panel now shows a real terminal view: the command on the first line, live scrolling output below, and a closing line such as "Done · exit code 0 · time" or "Failed · exit code 1".

### Fixed

- **Long-running services no longer show an empty box**: Dev servers the AI starts in the background (for example npm run dev) used to show only "no output"; you now see what they actually print, including the error when one exits right away.
- **Interrupted is no longer confused with done**: Background tasks that were stopped used to say "stopped"; they now say "Interrupted (by you)" or "Interrupted (by the AI)" with a pause icon.

### Improved

- **Working indicator**: The glowing gold square is replaced by three softly pulsing dots.
- **Lighter question cards**: When the AI asks you something it shows a quiet card with short options as a row of buttons; once you answer, it collapses to one line ("You answered: …") that expands on click.
- **Simpler settings**: Everyday sections (model, appearance, language, usage, about) are on top; MCP, permission rules, Hooks, runtime and browser data are tucked into a collapsed "Advanced" group, and the browser data page is down to one sign-in choice and a clear button.
- **Fewer interruptions**: The AI's internal self-reminders no longer appear in the chat, missing Hooks config no longer shows a yellow warning, and disabled save buttons are a neutral gray.

## [0.33.6] - 2026-11-25

This release lets the AI send several subagents to test a website in the browser at the same time, each in its own tab.

### Added

- **Parallel browser-test subagents**: ask the AI to "test login, cart and search on this site in parallel" and it sends out several browser-test subagents at once; each opens its own tab in the side panel, tests its own feature, and reports pass / fail / not tested with the evidence it saw, which is much faster than clicking through one by one. By default they share the session's login state; for logged-out or multi-account tests each can use its own private storage.

### Fixed

- **Clicking works on background tabs**: when the side panel was collapsed, or the AI was working in a tab that wasn't the one on screen, clicks used to fail with "element is covered"; they now click and type normally.
- **Screenshots of background tabs no longer hang**: taking a screenshot of a tab that isn't on screen used to hang; the AI is now told right away to read the page text instead.

## [0.33.5] - 2026-11-25

This release lets the AI hand work off and keep going: long commands and subagents can run in the background, and their results come back on their own. The built-in browser also looks more like a real Edge to websites, and there is a new Google-results search backend.

### Added

- **Background subagents**: the AI can send a subagent off to research or do work while it carries on or replies to you; when the subagent finishes, its result goes back to the AI automatically and the conversation continues by itself once the UI is idle.
- **Long commands move to the background**: commands that finish within a few seconds are waited for as before; ones still running after 30 seconds are moved to the background, the AI moves on, and it gets the output automatically when the command ends (it can also list, wait for or stop background tasks).
- **Background task panel (top right)**: sits with the to-do list and shows "Background N"; expand it to see each task's status and live output, stop tasks individually, and open a subagent's steps.
- **serper search backend (Google results)**: pick serper under Settings → Web search and add your own API key to get Google results; without a key it falls back to Bing.

### Improved

- **The built-in browser presents as Edge**: the user agent, Client Hints headers and navigator.userAgentData all report Microsoft Edge, with no Electron / FinalCheck markers, and the PDF plugin is present like in real Edge, so sites flag it as a bot less often.

## [0.33.4] - 2026-11-25

This release fixes feedback on 0.33.3: the AI should not take over the desktop unasked, pressing ESC should not stop every task, and plans showed raw Markdown. The built-in browser is also more complete: refresh works, back/forward are there, and logins no longer go missing.

### Added

- **Back / forward / stop in the built-in browser**: Edge-style ← → ↻ next to the address bar, with ↻ turning into ✕ while a page loads; F5 / Ctrl+R, Ctrl+Shift+R (hard reload) and Alt+← / Alt+→ also work inside the page.
- **Storage mode badge**: the address bar shows "Long-term" or "Private" so you can see whether the tab keeps your logins.

### Fixed

- **No desktop control unless you ask for it**: browser and web tasks (e.g. "open reddit, I'll log in") no longer give the AI desktop control, so it won't steal the foreground; it is only used when you explicitly ask to control the computer or an app like WeChat, Word or Excel.
- **ESC stops desktop control, not the task**: ESC used to abort the whole task, and tasks running in other sessions too; now it only revokes desktop control, the current task finishes another way, and other sessions are untouched.
- **Agreeing to use your own Edge actually works**: in the English UI, clicking "Use my own Edge" used to count as a refusal, so the AI kept asking again; one click now connects, and the session does not ask again.
- **Plan approval cards render Markdown**: plans shown in plan mode no longer display raw # and ** symbols.
- **Browser refresh no longer does nothing**: when a page failed to load or was still loading for the first time, refresh used to be ignored; it now reopens the address.
- **Tabs you open follow the persistent mode you chose**: tabs opened by the AI were persistent while tabs you opened with + were private, so logins seemed to vanish; within a session all tabs now follow your choice, and the choice is saved as the default.

## [0.33.3] - 2026-11-25

This release only fixes scrolling: in long sessions the scroll-to-bottom button used to stop halfway, and streaming output could never keep up with the bottom. Both now land properly.

### Fixed

- **Scroll to bottom no longer stops halfway**: in long sessions the down arrow used to stop thousands of pixels short of the bottom, and the longer the messages the worse the offset. In a session with 12 long answers, it used to stop 9705 pixels from the bottom; it now lands within a pixel.
- **Streaming output keeps up with the bottom**: while a reply grows, the view used to lag by roughly a screen; it now re-measures the height every frame and stays pinned.
- **Scrolling up through history is not yanked back down**: auto-follow stops immediately while you are reading earlier messages.

## [0.33.2] - 2026-11-24

This release continues closing the gap with Claude Code: the AI can search the web and find files by name, a new Plan mode proposes before it acts, you can @-mention files in the composer, Hooks get a settings page, and there is a new command-line agent, fc-agent.

### Added

- **Web search and page reading**: the AI can search the web (Bing by default, which works in mainland China; Tavily / Brave / SearXNG can be configured in Settings) and read page text; requests to localhost and private network addresses are blocked.
- **Find files by name and list directories**: the AI can find files with glob patterns (such as `src/**/*.test.js`) and browse directory structure without detouring through shell commands.
- **Plan mode**: with the Plan toggle next to the composer (or Shift+Tab) on, the AI only investigates and submits a plan for your approval; once approved it starts working in the same turn, and you can send feedback to have it revise the plan.
- **@ file mentions**: typing `@` in the composer pops up matching project files; the selected files' contents are attached when you send, and folders can be mentioned too.
- **Hooks settings page**: under Settings → Hooks you can add and remove hook commands per event, set matchers, and "test run" each one with sample input; changes take effect as soon as you save.
- **Isolated workspaces for sub-agents**: sub-agents that edit files can work on their own git branch, leaving your working tree untouched; with no changes it cleans up after itself, otherwise it tells you the branch name and how to merge it.
- **Command-line agent `fc-agent`**: `fc-agent -p "task" --project <dir>` runs a turn without opening a window, reusing the desktop app's model setup and permission rules; with nobody to approve, risky actions are denied by default and can be allowed with `--allow` / `--yes`, with JSON output and session resume supported.

## [0.33.1] - 2026-11-24

This release fixes two details in the slash menu and context compaction: skill descriptions used to show up as a lone `>` and now display properly, and compaction used to be a pill that flashed above the composer and is now a divider line that stays visible in the conversation.

### Fixed

- **Skill descriptions no longer show as a lone `>`**: skill files write their description as a multi-line folded block, and we only read the format marker itself, so the menu showed just a `>`; those skills now show their full descriptions in both languages.
- **The English UI no longer leaks Chinese**: `/wake` used to show the Chinese label in the English interface; it now shows Scheduled wake-up.
- **Built-in skills no longer disappear from the menu**: the list used to cut to the first 50 entries before sorting, so built-in skills that fell past that point (web automation, desktop control) were never visible. It now sorts by group before truncating.
- **Automatic compaction leaves a trace**: auto compaction (triggered at turn start or mid-turn) used to leave nothing in the UI; it now leaves a "Context compressed" record.
- **Manual compaction no longer shows two identical notices**: `/compact` used to produce two copies of the same compaction message; now there is only one.

### Improved

- **Grouped skill menu**: the slash menu is now sectioned into Commands → Methodology → Built-in skills → Project skills → External skills, with a stable order inside each group, so it is clear at a glance which skills ship with the product and which came from outside.
- **Compaction progress in the conversation body**: while compacting, the text carries a gradient sweep and stays visible; when done it becomes "Context compressed · 162k → 29k" with an icon, so scrolling back shows that a compaction happened here and why the context got shorter.

## [0.33.0] - 2026-11-24

This release brings several core Claude Code capabilities: MCP servers, one-click restore of files the AI changed, lasting permission rules, plus a round of security hardening.

### Added

- **MCP servers**: a new "MCP servers" page in Settings uses the same config format as Claude Code / Claude Desktop, so you can paste it in; local (stdio) and remote (HTTP) servers both work, their tools show up in the AI's toolbox, and every call asks for your approval by default.
- **Restore files to before this message**: user messages now have a rewind button that first lists the files the AI changed or created afterwards and what will happen to each, and only restores after you confirm; when editing and resending you can also tick "restore files" (off by default).
- **Permission rules**: a new "Permission rules" page in Settings for lasting allow / deny rules such as `run_command(npm test:*)` or `read_file(**/.env)`; deny rules apply even in Full access, and you can "try it" before saving.
- **"Always allow" on the approval card**: when approving a command or MCP tool you can save it as a lasting rule so you are not asked again.

### Fixed

- **No more long hang after the time budget runs out**: the final wrap-up request used to wait about 9 more minutes when the gateway sent nothing; it now waits at most a quarter of the budget (2 minutes max) before wrapping up.

### Improved

- **Security hardening**: page snapshots no longer include passwords, one-time codes or card numbers; running scripts inside web pages needs your approval; connecting to your Edge now uses a random port and checks it is the one FinalCheck started; the system prompt states that content from pages, files and tools is data, not instructions.

## [0.32.9] - 2026-11-24

A front-end polish pass: a new logo, a cleaner sidebar and menus, smoother motion, and redrawn GitHub images.

### Added

- **New logo**: an amber "FC" on a graphite tile, with a check mark inside the C. It is now used for the window, taskbar, installer, title bar and empty page.

### Fixed

- **The `/` skill menu no longer floats its descriptions in the middle**; it is a left-aligned list, with small dots telling commands and skills apart.
- **Settings switches in the light theme no longer show a black knob**, and they slide more smoothly.

### Improved

- Minimise, maximise, close and theme buttons in the title bar are now thin-line icons; close turns native Windows red on hover.
- The current session in the sidebar gets an amber indicator bar instead of recolouring the whole row; projects with no sessions no longer show "0".
- The empty page drops the large KaiTi wordmark for the logo, a clean wordmark and capability cards with icon tiles.
- Titles on the settings page, usage page and dialogs use the sans-serif font in the dark theme (the light theme keeps KaiTi); the settings navigation uses the same selected style as the sidebar.
- Lighter shadows on buttons and cards with a slight lift on hover, a short fade-in for new messages, and a consistent focus ring for keyboard use.
- The GitHub hero, the "Why FinalCheck" diagrams (English and Chinese) and the social preview are redrawn in the same graphite-and-amber style, generated by a script so they can be re-rendered after copy changes.

## [0.32.8] - 2026-11-24

### Improved

- **Dark theme redesigned (graphite + amber).** The problem before: body text, bold, headings, table headers and inline code were all gold, on a near-black base — the whole screen was just gold and black, with no sense of depth. Now:
  - The base moves from pure black to a **neutral graphite**, with sidebar, cards, popovers and the input box each one step apart in brightness, so you can tell which layer is on top.
  - Body text is **neutral grey-white** instead of yellow-tinted; bold, headings and table headers use a brighter body colour and rely on weight rather than hue.
  - **Gold stays only where you can click or where something is running**: links, the send button, active states. The gold itself is a calmer amber; the old "bright everywhere" gold is gone.
- **Monospace text is unified on Cascadia Mono with ligatures off**, so `>=` is no longer drawn as `≥`. Code and paths read like code.
- Thought and tool-call lines are **larger and brighter**, so they are readable.
- **A long-standing bug is fixed**: markdown lists show their bullets and numbers again.

### Fixed

- The light theme keeps its original paper look (serif body, gold KaiTi headings); only two things follow the new system: the top session title and the selected sidebar row go from gold KaiTi to plain body colour. Inline code, table headers and list styling are shared by both themes, so they change in light mode too.

## [0.32.7] - 2026-11-24

### Added

- **Scheduled wake-ups**: say `/wake 25m check the course progress` and it starts a new turn on its own when the time comes — no need to type anything again. `/wake 2h check the deploy repeat=3` repeats N times, `repeat=-1` repeats forever. Previously the model itself admitted the limit: "I cannot sleep 25 minutes and wake up; the turn ends and I stop."
- **Clicks and typing inside the built-in browser are now real**: it used to call "click this element" code directly inside the page, which sites can detect as non-human (many will refuse), and rich-text editors (Xiaohongshu, Notion and the like) simply could not receive text. It now goes through the browser's real input pipeline, the same path a human uses — and no longer steals focus from your FinalCheck window.
- **Content inside web components and embedded frames is now visible and operable**: the AI used to see only the outermost elements of a page, so buttons inside web components and login or payment boxes inside iframes were invisible and unclickable. It now looks one level deeper; cross-origin frame content cannot be read by any browser, so the page structure lists it as a separate line telling the AI where it is.
- **Each conversation's browser login state is now invisible to the others**: log in to a site in conversation A and conversation B is still signed out.

### Fixed

- **With "full access" enabled, a scheduled task could write files and run commands without your permission.** This is a real issue the reviewer flagged and I verified: in full-access mode the approval gate approves everything outright — there is no "wait for you to click" step — so an unattended scheduled turn could do anything. The turn a scheduled task triggers now forces "ask every time": with you absent, write operations are denied and read-only work continues.
- **Scheduled tasks' next-run time drifted silently**: each run added its own duration to the next timestamp, so over time it kept sliding. It now advances on a fixed interval.
- **Web pages could silently obtain camera, microphone, location, notification, USB and serial device permissions.** Browsers auto-approve permissions you have not declared; it now allows only fullscreen and sanitized clipboard writes, and denies everything else.

### Improved

- **CI had been red for five consecutive releases and is now green.** The cause was not functionality but nine "declared but never used" variables; once lint fails, the tests and build behind it never run. That debt dates back to 0.30.0 — I had only been watching local tests, not CI.

## [0.32.6] - 2026-11-23

This release merges a second, independently developed optimization line for the same problems. Both branches solved the issues you reported; the merge keeps the best of each.

### Added

- **Every session gets its own browser.** Previously all sessions shared one browser process, so session A's login state and pages leaked into session B. Now each session has its own browser with its own tabs and its own login state — switching to a session shows only that session's pages. Verified: switching away hides the native view immediately and the other session opens its own pages; switching back restores that session's pages and images.
- **Closing a page tab really destroys it**, not just hides the picture. Previously a closed tab still held memory and background timers; now its page process actually ends (verified: the WebContents is destroyed). Closing the whole rail does the same for that session's browser view, and reopening starts with only new tabs.

### Fixed

- **Dragging the rail width no longer forces the page to re-layout repeatedly.** The last release only covered zoom; this one also covers position and visibility: the same position reported ten times is only applied once, and zoom is untouched unless the width crosses a step.
- **Opening a new page no longer drags you off an image tab.** Previously the "typed a URL / AI navigated" notification unconditionally switched the rail to the browser tab — so while you were looking at an image you got yanked away, which looked like the image bug again. Now it only switches when the rail has no browser yet; otherwise it updates the title and leaves your selected tab alone. Verified: triggering a URL open while parked on an image causes zero tab switches and the page view also steps aside.

### Improved

- The rail's state sync is now **event-driven**: the UI is told only when the browser state actually changed, instead of being polled on a fixed cadence. The browser view also skips pushing when it receives an identical state, so nothing extra happens while idle.

## [0.32.5] - 2026-11-23

### Fixed

- **With the browser open, the whole app became extremely laggy — switching sessions and typing both stuttered.** The cause was a self-accelerating loop: every time the rail read the page state it notified the UI, and every UI refresh re-triggered the read, round after round, each round costing a cross-process round trip and saturating the main process. Nothing is written now unless the data actually changed, and the poll moved from 3s to 5s. Measured: zero long tasks over 4 idle seconds (previously constant stutter).
- **With the browser open, clicking the png next to it still did nothing.** This was the other half of the same loop: it kept a stale "which tab you were looking at" value, so right after you clicked an image it switched you back to the browser tab — artifact for 3 ms, then dragged back by 5 ms. Title updates and tab switching are now fully separated: a title update never changes which tab you are viewing, and re-notifying the same tab no longer rebuilds the UI.
- **Course cards and search results inside the built-in browser did nothing when clicked.** Every "open a new window" button in a page was silently dropped — the blocking code had been in place, but the handler meant to receive it was never wired up. A page's `window.open` now really becomes a new tab in the right rail and brings the rail forward, without replacing the original page.
- **A related hazard that could let the page cover your image is fixed too.** Previously "AI acts / page pops up" forced the browser view to the front even while you were sitting on an image tab — which looked like the image bug again. Whether the page view is visible is now decided by exactly one criterion: are you currently on the browser tab.

### Improved

- **Dragging the rail width no longer forces the page to re-layout repeatedly.** Every size report used to reset the zoom factor even when the computed ratio was identical, effectively re-laying-out the whole page. The value is now skipped when unchanged: reporting the same width five times leaves the zoom ratio exactly stable.
- The rail's 5-second status poll now runs only while the panel is visible; not a single call is made while it is hidden.

## [0.32.4] - 2026-11-23

### Fixed

- **Switching to another session still left the previous session's pages and images in the right rail.** You flagged this twice, so it is the headline fix here: the rail now belongs entirely to its session — switching away collapses it (and pushes the browser view out of the way), and switching back restores the pages and images you had open. A brand-new conversation always starts with an empty rail.
- **After scanning a QR code to sign in, the page jumped to your external browser.** The cause was a global guard on the main window that hands every "open a new window / navigate away" from any page to the system browser — including the embedded browser. The embedded browser now has its own rule: everything inside it stays inside it.
- **"Open in default browser" is now a button you press yourself.** A "⧉" button sits at the right of the address bar (mirroring ZCode's "Open in default browser"): only when you click it does the current page go out to the system browser. By default everything the AI does stays inside FinalCheck's built-in browser.
- **Clicking the PNG tab next to an open browser did nothing.** Switching to an image tab only moved the highlight; it never re-read the file. It now loads the image for that tab's own path.
- **While the AI was driving the browser, touching it made the AI follow you to whichever page you were looking at.** "Which page you are viewing" and "which page the AI is operating on" were the same piece of state. They are now separate: switching tabs only changes what you see, and the AI's working target stays put until the AI itself moves it.

### Improved

- **The rail's width now has both a floor and a ceiling, so pages display fully across.** Previously the widest the rail could get was "window minus sidebar minus body", with no cap when dragging; pages designed for 1280 got their right side cut off at 620 (the Chaoxing personal page in your screenshot). Now the width caps at 1280 while the page is scaled to fit the actual rail width (about 0.55× at 648px), so horizontal content is fully visible instead of clipped.
- **Collapsing and expanding no longer snap.** It used to swap two different UIs; a 12-frame sample showed a single width value (an instant jump). It is now a 200ms width transition on the same container with cross-faded content; the web view is hidden during the animation (a native layer cannot follow a per-frame animation without shimmering) and reappears at its final position the moment it ends.
- Dragging the rail no longer fires a cross-process message every frame: updates are coalesced per animation frame and skipped when the position has not changed, so the view follows more steadily.

## [0.32.3] - 2026-11-23

### Added

- **The right rail can now be collapsed**: click the "panel + arrow" icon at its top right and the rail shrinks to a narrow strip with your pages, images and sub-agent transcripts still loaded; click again to expand. Previously the only control was ✕, which wiped every tab — inconvenient. The two buttons are now separate with a divider between them so they are hard to hit by accident.
- The collapsed strip still lists each tab as an icon; clicking one expands the rail and jumps to that tab.

### Fixed

- **Switching to an image/sub-agent tab felt "locked"** — the browser view did not move aside, so it kept covering everything and you could not click the tabs underneath. It now gets out of the way.
- **The page stayed on screen after switching to Settings** — the "Xiaohongshu sitting on top of Settings" in your screenshot. That view is drawn on the window itself and does not disappear when the UI changes; now leaving the chat view, collapsing, or switching tabs all push it aside.
- The **＋ (plus)** on the page tab strip did nothing before (it only cleared the address bar without opening a tab). It now opens a real blank page and puts the cursor in the address bar.
- The **circle** left of the address bar used to "refresh the tab list", which you could not observe at all. It is now a genuine **reload of the current page**.
- Removed the **Open** button on the right of the address bar: Enter already opens the page, and the extra button was both redundant and stealing address-bar width.

### Test bench (new acceptance tool)

- Added an automated **human-flow** acceptance run: open a page → open a second tab → click plus → type a URL → click reload → collapse → expand → switch to Settings → back to chat — all 12 steps pass. It is not a set of point assertions; it follows the real order of operations and checks both "what should happen happened" and "what should not happen did not happen", because every bug reported this round was a flow bug (state got tangled after a sequence of actions) that point tests miss.

## [0.32.0] - 2026-11-23

### Added

- **The built-in browser is now embedded in the right rail — you can see it, click it, and type URLs yourself.** Previously, when the AI opened a page, the page was rendered in a hidden window that was never shown; all you saw was a white box reading "No content under offscreen mode", while the AI asked you to scan a QR code that was not visible anywhere. The browser is now a tab in the right rail: the page renders right there, so you can watch the AI work, take over and click buttons yourself, or type a URL in the address bar.
- **The right rail is now multi-tab**: artifact previews (images / HTML / PDF / slides / Word / video / text), the embedded browser, and sub-agent transcripts can all be open at the same time and switched freely, each with its own tab and close button. Previously it was either the artifact panel or the sub-agent panel, never both.
- **The built-in browser can open multiple pages**: it used to allow only one page (`window.open` simply failed and the page count stayed at 1). Each page now gets its own tab, links that open a new window become new tabs automatically, up to 12 at once.
- When the AI opens a page, the right rail opens itself and switches to the browser tab — you no longer have to hunt for what it is doing.

### Fixed

- The browser view now follows window resizing, rail dragging and sidebar collapsing in real time (an embedded view does not track layout by itself, so the UI has to report its position to the main process; that channel now exists).
- Closing a page tab or collapsing the rail hides the corresponding view immediately — no stale frame flashing in place.

## [0.31.2] - 2026-11-23

### Fixed

- The context usage indicator above the input box now drops immediately after a compaction. Previously the compaction notice said "about 908451 tokens → 16411 tokens" while the panel did not move at all, looking like the compaction never took effect. Two causes: (1) the panel counted the **entire pre-compaction history**, whereas what actually gets sent after compaction is the handoff summary plus messages added afterwards; (2) the panel prefers the "measured usage of the last request", which compaction turns into stale history without invalidating it. Now a successful compaction invalidates the stale measurement, recomputes with the same compaction basis, and refreshes the panel at once (it used to wait for a refresh timer of up to 5 minutes).

## [0.31.1] - 2026-11-23

### Improved

- **You** choose the browser mode now, not the AI: for any task that opens a web page, the AI first asks you to pick one of **one-shot (private) / long-term / use my own Edge**, and each option states plainly whether it writes to disk and whether it touches your real account. Once you answer, the rest of that session follows it without re-asking; if you already said which mode you want in the conversation, or Settings already has a choice, it will not ask at all. Measured before this change: you only said "open the browser, I want to sign in to my Xiaohongshu", and the AI picked the real Edge on its own, then stole the foreground to bring that window forward — five wasted steps.
- Connecting the real Edge now needs your go-ahead: if the AI wants to use your real signed-in session on its own initiative, it asks "connect your own Edge now?" first. If you decline it falls back to the offscreen browser and says plainly that sign-in-only content will not be visible — no silent switch to another route, no repeated nagging.
- Once the real Edge is connected, the AI can only view and click through the browser itself (never stealing your foreground) and **can no longer call desktop automation to screenshot or move that Edge window**. Previously it requested desktop permission, took screenshots and switched the foreground just to focus that window — a detour that really did drive your mouse and keyboard. This block only covers the Edge that FinalCheck started; your everyday browser and other apps are unaffected.

## [0.31.0] - 2026-11-23

### Added

- Three browser modes: (1) **offscreen incognito** (default, forgotten on close), (2) **offscreen persistent** (remembers logins, cookies on disk, red-bordered indicator plus one-click clear in Settings), and (3) **drive your real Edge** (real UA, real login state — for pages that need a signed-in session: scan the QR code once, then operate in the background without ever stealing your foreground). Settings gains a "Browser session" section; first use asks once whether to keep the session.
- Real-Edge mode uses its own profile and port (never touching your daily Edge or the crawler tool's port); disconnecting **never closes the browser** — the window you signed into stays open.

### Improved

- Clearing browser data actually removes the login state: close the window, clear session data, then best-effort delete the directory (on Windows a still-busy file is reported honestly as "data cleared but directory remains" instead of pretending).

## [0.30.4] - 2026-11-22

### Improved

- Desktop control now follows a five-stage workflow: **resolve the target → capture the target window directly (no full-screen first) → keep one screenshot across consecutive actions → re-verify only after result-bearing actions (send/save/delete) → use region capture only to read small text**. Sending one WeChat message used to mean a full-screen shot plus repeated cropping to find tiny glyphs; a window capture now returns the whole window in one shot, and coordinates are in-image pixels converted automatically. Full-screen capture keeps five legitimate uses: unknown target window, need screen-relative layout, target minimized, target is FinalCheck itself, suspected tray/system popup interference.

## [0.30.3] - 2026-11-22

### Fixed

- The horizontal scrollbar at the bottom of a conversation is gone: a wide table in a reply used to stretch the whole message area, adding a page-wide bar underneath (only conversations containing tables showed it; text-only ones didn't). Tables now scroll inside their own box and still show everything.
- Visual self-checking now has a stop-loss: after finishing a page or deck the assistant used to take dozens of screenshots picking at pixels (34 screenshots in one measured task). It now finishes the artifact first, reviews once, and self-checks at most 3 rounds per artifact, then delivers and lists known unfixed details; only severe issues (clipped content, overlapping elements, blank screen, misalignment) keep triggering fixes, while font weight and 1px radius tweaks happen once and move on.
- Three accessibility-passthrough false judgements: (1) when an app window was closed (rather than genuinely having no accessibility tree) it permanently remembered "no passthrough for this app", which survived restarts — now only a confirmed tree-less app is remembered; (2) self-drawn apps return "tree readable but zero elements", which used to count as "the element really disappeared" and made waits report success — now "confirmed gone" and "unreadable" are distinct; (3) an unknown process name used to mean "unsupported" — it is now handed to a real probe.

## [0.30.1] - 2026-11-22

### Fixed

- Closed a hole that could land clicks on the occluding window: when using the accessibility interface for covered targets, a failed call previously fell through to a normal click — i.e. clicking the window that covers yours. Failures are now always refused with the reason instead of blind-firing.
- Re-authorize after pulling the target back: following an automatic refocus, a fresh permission and target check now runs (previously the policy was checked once at the start, so a revoked grant during the turn could still act).
- Occlusion passthrough only trusts the target window's own capture: with a full-screen screenshot you see the occluder, and passing its coordinates through the accessibility interface would hit a different control inside the target; only window-self captures may traverse now, everything else falls back to the explicit occlusion refusal.
- Wait conditions no longer report false positives: when the UI cannot be read (apps without an accessibility tree, e.g. WeChat), "wait for element to disappear" previously returned "already gone" immediately — "confirmed gone", "unobservable" and "timed out" are now distinct, with the middle case waiting out the budget and saying why.

## [0.30.0] - 2026-11-22

### Added

- Covered windows are now clickable: apps with standard controls (Notepad, Calculator, Office) are driven through the system accessibility interface, so the target control is hit even when another window sits on top of it; apps without an accessibility tree (WeChat, Electron/browsers) are still refused with the blocking window named.
- Background typing: for verified classic Win32 programs (Notepad and friends) text can be delivered without stealing your foreground window; the result is marked as unverified delivery and states what is excluded (chords, WeChat/Electron always use normal key injection).
- Actions can wait for UI changes: computer_action accepts "wait for element to appear / disappear / text equals / text contains", 5s by default and 30s max; a timeout returns an explicit "timed out, not matched" instead of a failure, and later actions continue.

### Fixed

- The gold overlay and the top-right mini window no longer disappear when you interrupt control and the assistant yields: they stay until the turn really ends or you press ESC (previously replying "continue" and running a command left the screen uncovered for a long time).
- Window activation, topmost and move operations must go through the computer-control tools: scripts calling SetWindowPos/ShowWindow/SetForegroundWindow/AppActivate/SwitchToThisWindow to change window state are refused with a pointer to focus/click, ending the "keep writing scripts to poke windows, UI stutters, dozens of wasted turns" loop; read-only inspection (window titles, enumeration, process checks) is unaffected.

## [0.29.10] - 2026-11-22

### Fixed

- Fixed the second fallback path for window screenshots: the Microsoft winapp CLI was invoked with two non-existent flags (`--hwnd`/`--out`), so it would fail silently even when installed. Now uses its official flags (`-w`/`-o`/`--json`) and cross-checks the returned window dimensions — a wrong window or black frame is discarded and falls back to full-screen instead of being reported as success.

## [0.29.9] - 2026-11-22

### Fixed

- The top-right mini chat window now actually shrinks: the main window had a 980px minimum width, so resizing to 360px was silently refused (the window stayed 980 wide and only moved) — that's why the mini layout never took effect and part of the WeChat input box was covered. Entering control mode now lifts the width floor and restores it on exit; the window sits below the top banner with a 12px right margin.
- Mini-mode conversation is fully readable: session header hidden, paddings compacted, long URLs and sentences force-wrapped — no truncation or horizontal clipping at 360px.

## [0.29.8] - 2026-11-22

### Added

- Desktop-control screenshots now support「capture the window itself」: a target window half-covered by other windows still yields its own full content, text readable character-by-character — verified working on self-drawn apps like WeChat; seeing and clicking are now separate: you see the whole window, but clicks into occluded regions are still rejected with the reason.
- A minimized target automatically falls back to full-screen capture with an explanatory note; the three-level capture chain always keeps a fallback.

### Fixed

- Top-right mini chat window content adaptation completed: session header hidden, paddings compacted, long URLs and sentences force-wrapped — the conversation is 100% visible and readable at 360px (previously only the sidebar was hidden; title truncation and horizontal clipping remained).
- Coordinate mapping by window origin (verified by real click calibration: menu open and status-bar caret position both matched prediction); unsupported scenes (minimized/multi-screen) are clearly refused instead of giving wrong coordinates.

## [0.29.7] - 2026-11-22

### Added

- Revamped computer-control visuals: gold screen tint, gold reminder banner centered at the top of the screen, and a true mini chat window in the top-right corner (current conversation + composer only, no sidebar); press ESC at any time to stop control.
- Anti-detour: tasks doable with a single command (start a server, check a process) now execute that command first — the same probe task went from 9 calls/75s to 2 calls/16s; multi-file long tasks measured 50% faster with no quality loss.

### Fixed

- Clicks validate the landing point first: an occluded target is now clearly reported as「blocked by window X」instead of clicking into the occluding window (keyboard paths unaffected).
- Simulating keyboard/mouse via script files (e.g. powershell -File xxx.ps1) now also requires desktop-control authorization — closing the「keywords inside the script file」bypass (observed in the wild).
- Repeating the same failing operation 3 times now suggests switching paths or asking you; thinking without acting gets a nudge to output the next step; excessive thinking is reined in earlier (200k → 80k chars).
- Updated screenshot guidance: consecutive clicks/typing reuse the current screenshot; forced re-verification only after submit/save/delete — halving image round-trips.

## [0.29.6] - 2026-11-21

### Fixed

- The gold overlay is back while the assistant controls your computer: the screen tint and the mini chat window in the top-right corner now appear again in installed builds (they never showed outside dev mode due to a packaging-only code elimination, now pinned by a regression test).

## [0.29.5] - 2026-11-21

### Fixed

- The installer now ships the skills directory (computer-use / browser-use and friends): packaging previously skipped it, so the installed app's slash menu was missing the desktop/browser automation skills (visible in dev, absent when installed).
- Skills now load from the cross-agent shared folder `~/.agents/skills` (same source and format as ZCode / Claude Code): skills placed there appear in the slash menu and load by name; FC's own skills win on name conflicts.

## [0.29.4] - 2026-11-21

### Added

- Desktop screenshots now work in two stages: take a full-screen shot to locate the area, then capture a small region (input boxes, menus) at the screen's native resolution — text is sharp enough to verify character-by-character, coordinates map 1:1 with no conversion, so the assistant no longer retries blindly when reading small on-screen text.

### Improved

- Bulk self-check screenshots no longer flood the conversation: screenshots within one reply collapse into a single "Check screenshots ×N" counter (collapsed by default); expanding it keeps each screenshot openable in the right-hand panel.
- Removed the colored dots next to Settings; a gold "Update v{version}" button appears when a new version is found — click to download, then one click to restart and install.
- Updated desktop-control guidance: prefer clicking large on-screen buttons for send/submit actions (some apps, e.g. WeChat, silently ignore Enter shortcuts), and confirm keyboard focus is in the target input before typing.

## [0.29.3] - 2026-11-21

### Fixed

- When the foreground is snatched by another app mid-task, the assistant automatically brings the target window back (rate-limited) and continues, instead of failing every step; when it detects you are actively using the machine it yields and pauses — reply "continue" to resume.
- Commands that simulate keyboard/mouse input (keybd_event/SendInput etc.) now require desktop-operation authorization before they can run, closing the loophole around the computer-use safety layers; AttachThreadInput / SetWindowsHookEx commands are rejected unconditionally.
- When the tool-turn budget is nearly exhausted, a wrap-up instruction is injected automatically: the final turn is for conclusions and an explicit not-covered list — no more half-finished runs without a report.

### Added

- Keyboard actions support Win combinations (e.g. Win+Space to switch input method).

### Added

- While the assistant controls your desktop, a translucent overlay says "FinalCheck is controlling your computer" and the main window shrinks to a pinned mini panel in the top-right corner, so you can keep chatting or stop with one click.

### Fixed

- Typing in document apps is no longer blocked: the title change caused by the unsaved marker is not mistaken for a window switch, so continuous typing and saving work without re-screenshotting every step.
- Launching GUI apps like Notepad no longer stalls the conversation, and turns with an explicit time limit now finish on time and say so.

### Improved

- The browser waits for the page to actually settle before reading its structure, so asynchronously loading pages no longer show an empty "Loading" shell.
- When a page re-render invalidates control references, the assistant first tries to re-locate the same control by its signature instead of re-scanning the whole page.

### Fixed

- Browser actions check the target again when a control is replaced, reused, or covered to avoid clicking or typing in the wrong place.
- Desktop actions translate screenshot coordinates and verify the window and focus before sending input.
- The assistant can now read page status messages and console errors that occur during page startup.
- A failed browser or desktop action stops later actions of the same kind in its batch, so a failed form entry cannot lead to submission.

### Improved

- Opening a page now returns its controls in the same call, and browser clicks and desktop actions can include the resulting page structure or screenshot.

## [0.29.0] - 2026-11-21

Desktop-control release: the AI can now see your screen, move the mouse and type on the keyboard (for non-browser apps like Word, Excel, system settings), and it can click buttons and fill forms in a web page the way a person would. The whole permission design follows Claude Code's approach.

### Added

- **Computer use**: the AI can capture the screen to see what is currently on your desktop, move the mouse, click (left/right/middle, double and triple click), drag, scroll, type text, and press key combinations. The screenshot reports which app is in front, and coordinates are simply pixels on that screenshot.
- **Browser use**: opens a separate window (it does not load your login state) that can navigate, read the page structure (every clickable or typeable element carries a `[ref=eN]` reference), click by reference, fill forms, run JS, and read console errors. Reading the structure beats guessing pixel coordinates when you need to know how the page is built.
- **Per-application access requests**: before touching any other app the AI asks you first ("AI requests access to: WINWORD, EXCEL") and only proceeds after you agree. If you decline, it says plainly that you need to grant access — it will not route around you. Access resets when the app restarts.

### Improved

- **Three permission tiers enforced by the frontmost app**: browsers (Chrome/Edge/Firefox/Safari/Brave/360…) are view-only — no clicking, no typing; terminals and editors (Windows Terminal/PowerShell/VSCode/Cursor/IDEA/python/node…) allow left clicks only — no typing, right-click or dragging; everything else (Word/Excel/Photoshop/system settings) is fully allowed. This is deliberate: typing into a terminal or editor on the user's behalf means running commands for them.
- **Frontmost target is checked before every action**: mouse and keyboard input only reaches the window that is currently in front, so each action first confirms the frontmost app is the one you authorised. If it is not, the action is refused with an explanation rather than assumed to have worked. This came out of real testing — when the target window failed to come to the front, clicks landed on a different program.
- **Chinese text input**: fixed Chinese input turning into mojibake (the Windows console decodes as GBK by default; it now goes through Unicode escapes).

## [0.28.1] - 2026-11-20

Polish release: six rough edges found in real use, two of which were "works, but feels wrong" rather than outright breakage.

### Fixed

- **When the AI asked you a question, the question itself was missing**: in the English UI, if the AI asked in Chinese the whole sentence was replaced with "Choose from the options below." — you saw four options and had no idea what was being asked. The question now always keeps its original text (if you cannot read it you can still copy it and translate, which beats a placeholder line). Dev mode now also asks in the UI language.
- **The model picker had a redundant "Current" row**: the separate highlighted block above the list is gone; the current model's own row now shows a check mark plus its effort level instead.
- **Context usage never refreshed**: it only recalculated after you sent a message, so after compaction or during a long tool run the number sat at a stale value that looked like compaction had not worked. It now refreshes every 5 minutes on its own (skipped while the window is in the background).
- **Clicking a link in a message turned the whole app into a web page**: nothing intercepted it, so Electron navigated the main window to that URL and you had to restart. Links now open in your system browser and the main window is never taken over.
- **A two-item checklist was rejected**: the minimum used to be three. For one or two clear goals, two items is a sensible breakdown, and being rejected forced a rewrite and another round trip. Two is now accepted (one is still rejected — a single item is not a breakdown).

### Added

- **Stuck-on-the-same-error now gets a nudge**: previously only exact repeats of the same tool call were caught, not "different attempts that keep hitting the same error" — which is what getting stuck actually looks like. The failure signature of each round is now remembered (error kind, failing test count; paths and line numbers do not count as differences), and five consecutive rounds on the same error trigger a prompt to step back, try something simpler, or report honestly where it is stuck. It only nudges, never aborts, and at most twice per error.

## [0.28.0] - 2026-11-20

Long-task release: open-ended work (designing a page, choosing a visual direction, weighing architecture trade-offs) used to end with the model thinking for a long time and producing nothing. It now finishes, and it checks its own output by taking screenshots before delivering instead of trusting the code.

### Fixed

- **Open-ended tasks were aborted as "output loop"**: previously, whenever the model's reasoning passed 60k characters it was treated as a loop and killed with "detected a repetitive output loop". In three measured runs of 120k characters there was no repetition at all — it was simply thinking for a long time. It now first checks whether the same passage actually recurs, and the length ceiling is raised to 200k with a distinct "thinking too long" signal instead of a false loop report. Measured: before the fix, two consecutive attempts produced zero files and spent over seven minutes thinking; after the fix, the same task completed.
- **The AI could not see what it wrote when running headless**: it used to get no screenshot at all (told "screenshots are only available in the desktop app"), so it wrote UI blind — a measured run produced a page whose own script threw, and whose screen-reader text was never hidden, rendering the numbers as "1919/4141", and it had no way to know. When there is no desktop window it now starts a separate renderer process to capture the page, so the model can look and then fix. Measured on the same task: 0 screenshots before, 11 screenshots and 40 image views after, iterating until it was deliverable.
- **Playbooks 41-50 never reached the AI**: in dev mode the system prompt only carried the 01-40 vulnerability-technique catalogue, and 41-50 fix skills were reduced to "topic=the matching number", so the AI had no idea what each one was and fixed issues off the cuff. Dev mode now lists 41-50 with their numbers and purposes. The descriptions of "list playbooks" and "read playbook" also no longer say "when starting pentesting" — they now cover delivery acceptance and fixing audit findings too. Before this, across 9 sessions and 1188 tool calls, neither tool had ever been used.

### Improved

- **Repetition protection now covers the closing answer too**: if the model starts repeating while writing its final conclusion, that used to be delivered as a normal answer; it is now reported plainly as an incomplete finish.
- **Screenshots no longer pile up renderer processes**: at most two run at once, waiting longer than 30 seconds gives a clear reason, and each capture cleans up its temporary directory.

## [0.27.1] - 2026-11-19

Interface release: the session sidebar can now be collapsed, the preview panel no longer squeezes the conversation away, and the composer keeps its shape at any width.

### Added

- **Collapsible session sidebar**: the FC mark at the very top-left of the title bar is the switch — hover over it and it turns into a sidebar icon; click once and the sidebar slides away, giving the conversation 212px more room, click again and it slides back. The choice is remembered across restarts.
- **It slides instead of jumping**: a 220ms width transition, with the conversation widening alongside it.

### Fixed

- **Opening the preview panel used to squeeze the conversation away**: in a 1010px window the panel could take up to 727px (72% of the window) and the sidebar another 212px, leaving the conversation just 71px — the middle vanished and the composer was crushed into a strip at the bottom. The panel width is now computed as "window − sidebar − at least 420px of conversation", so there is always room for the conversation.
- **The composer toolbar used to wrap at narrow widths**: once squeezed, "Full access" and "Type / for skills" broke into two or three lines and the toolbar grew from 36px to 50px. All labels now stay on one line, and the hint that burst in tight spaces is gone.
- **The model name collapsed into an ellipsis**: the full model name and thinking effort now show by default; only when the composer is genuinely too narrow to fit the name does it shrink to a cube icon.

### Improved

- **Collapsing the sidebar no longer slows the interface down**: the sidebar is frosted glass, and changing its width forced the glass to be re-blurred every frame. The blur is now switched off only during the 0.2s slide (barely noticeable, since the sidebar is nearly opaque) and restored the moment it ends. Measured frame interval stays at a steady 4ms, with no stutter.

## [0.27.0] - 2026-11-19

Context compaction now fully matches Claude Code: when the context is nearly full it is compacted once and saved, and every later turn just appends after it. Handoff summaries are more complete, and the user's own words, the files at compaction time, and the full transcript all have a deterministic fallback. This release also fixes 7 issues found with the simulated-client harness and real-model runs.

### Added

- **Re-read the working state when compacting**: at the moment of compaction, the files recently read or edited are re-attached with their current contents from disk (not the AI's recollection), along with git status and the current checklist. The full transcript being compacted away is written to a file the AI can read when it needs earlier details (full command output, the full conversation) instead of guessing from the summary.
- **Compaction scenarios in the test harness**: a scripted-gateway scenario covers in-turn compaction, compaction at turn start, continuing after an app restart, manual /compact, and the user's words surviving three compactions; a real-model scenario checks that after compaction the AI can still answer concrete values it read before, without re-reading files.

### Fixed

- **Once over the limit, every turn compacted again**: compaction used to change only what was sent to the model for that turn and was never saved. Once past the limit, every turn started with an extra summary request, and the whole prefix changed every turn so the gateway cache never hit. Compaction is now saved in the session once, and every later turn sends the same summary plus the messages after it; in the harness, the same 6 turns went from 8 summary requests to 2 and cache hits from 60% to 81%, and it carries over an app restart.
- **Auto-compaction chopped up its own instructions**: the summary request was split into 30k-character chunks that were summarized separately and then merged (a summary of summaries), and the "write a sectioned handoff" instruction only landed in the first chunk. It is now one request with no chunking.
- **Manual /compact only saw the final answers**: which files were read and what commands printed were missing from the material. It now includes each turn's full tool history.
- **Summaries said "read the file" without saying what was in it**: in a real-model run, after compaction the AI could not say what b.js's timeout was, because the summary only said "successfully got the first-line comment". The summary now has a dedicated "key facts and data" section that must state concrete values; the same questions are now answered correctly.
- **Manual compaction with thinking models failed with "empty summary"**: some gateways return only the reasoning and no content for non-streaming requests. Summary requests now stream, like the main conversation.
- **Rewinding to before the compaction point kept the old summary**: after editing and resending an earlier message, the summary still contained content that had been taken back. The summary is now discarded in that case and the history rebuilds from the original messages.
- **A stopped turn could make the compaction boundary misalign**: a stopped turn shows up in the UI as a progress digest that differs from what is stored, which made the whole history get sent again after compaction (and immediately exceed the limit). When the text doesn't match, it now aligns by user-message count, and keeps everything only if the user's own words don't match either.

### Improved

- **Compaction reuses the conversation cache**: compaction sends the current conversation plus one compaction instruction, so everything before it is identical to the previous request and hits the gateway cache (25k of 33k tokens in a real-model run) — hundreds of thousands of tokens of history don't need to be recomputed. If it doesn't fit or the gateway refuses, it falls back to sending a written-out transcript.
- **Handoff summaries use Claude Code's format**: 9 sections (main requests and the status of each, key facts and data, technical concepts, files and code, errors and fixes including where you corrected the AI, problem solving, pending tasks, current work, next step). The model drafts first and then writes the final version; the draft never enters the context. Your own words are still kept verbatim and survive multiple compactions.
- **The recent steps kept after compaction are sized, not counted**: it used to keep the last 8 messages regardless of size, so with large tool results the context could come out longer and compact again right away; it now keeps the last few steps up to a quarter of the limit, and always at least the last step.

## [0.26.0] - 2026-11-19

Three things: Claude Code–style lightweight sub-agents; workflows unified into a single "flowchart" format; and a simulated-client test harness that runs the full app pipeline in the background the way a real person uses it — which already caught and fixed 5 real bugs.

### Added

- **Lightweight sub-agents (spawn_agent)**: the AI can hand off a self-contained job — searching a whole repo for a kind of code, figuring out how a module works — to a sub-agent. The sub-agent starts with a blank context and its own tools, and hands back only its report, so the many files it reads never fill up the main conversation. Spawning several in one reply runs them in parallel. Three kinds: read-only investigation (default), allowed to edit files, and independent review (ignores the original reasoning and re-gathers its own evidence). Click "Open sub-agent transcript" in the timeline to see every step it took.
- **Simulated-client test harness**: with no window and no mouse or keyboard, it runs the full pipeline in the background the way a real person uses the app — sending messages, multi-turn chats, stopping midway and continuing, restarting the app and picking up again, sub-agents, workflows — through exactly the same backend code as the desktop app, and checks what was saved, the UI events, whether the prompt-cache prefix broke, and whether files were changed correctly. Three layers: tools only (no model), scripted fake gateway (seconds, now part of npm test), and real model (which also records a replayable cassette). There is also a "trigger eval" that checks with a real model whether the AI actually uses sub-agents / workflows when it should, and leaves them alone when it shouldn't.

### Fixed

- **Every request failed when thinking effort was set to "Default"**: "Default (follow the model)" sent `reasoning_effort: default` to the gateway as-is, and some gateways reject it with HTTP 400. Default now omits the parameter.
- **The end of long command output was silently dropped**: command output used to keep only the first 8,000 characters and silently drop the rest — where test results and error summaries usually are. Now the beginning and the end are kept with a note saying how much was omitted, and the full output is saved to a file the AI can search.
- **The AI couldn't read the saved full output of long results**: long tool results are saved to a file and the AI is told to look there, but that folder lives under `%APPDATA%\FinalCheck` and the safety gate blocked all of it. That folder is now read-only accessible to the AI; config files stay off-limits and nothing in it can be deleted.
- **A stopped turn lost its raw results one turn later**: a turn you stopped was carried over in full when you said "continue", but one turn after that it was swapped back to a short summary — breaking the prompt cache at that point and hiding the original output from the AI. It now stays the same full record however many turns later. Long results likewise: what's carried into the next turn is exactly what the AI saw (previously only the first 2,000 characters).
- **Rollback couldn't find the snapshot when the project path involved a junction or short (8.3) name**: the AI snapshots a file before editing it, but if rollback was given the path written differently from when the snapshot was taken (e.g. a project inside a directory junction), it reported "no snapshot to roll back". Both sides now use the resolved real path.

### Improved

- **Workflows are now one flowchart**: there used to be two formats (DAG and DSL); the AI had to classify the task first and pick one, and `depends_on` meant different things in each, which confused people and the AI alike. Now there is only one: each node is a sub-agent by default, `depends_on` decides what waits for what, and independent nodes run together; when the count depends on upstream results (fan out over a list, loops, branches), you use special nodes in the same chart. Bad references and dependency cycles are reported before anything runs. Workflow cards now just say "Flowchart". Old-format workflows in existing sessions still run.

## [0.25.0] - 2026-11-19

The memory overhaul: the context mechanism now fully matches Claude Code. Within a session, the AI sees everything it did in earlier turns; 1M-context models no longer drop anything early and only compact when the context is genuinely almost full.

### Added

- **Full memory across turns**: previously, after each turn only the AI's final answer and a background summary were carried into the next one, so the files it had read, the commands it had run and the results it had seen were all gone and had to be fetched again. Every turn's tool calls and results now stay in the conversation and are usable right away in the next turn, just like Claude Code. The carried history is byte-for-byte identical to what was actually sent to the model last turn, so the gateway's prompt cache keeps hitting across turns.
- **Context size is judged by the gateway's real usage**: context size used to be a local estimate (0.24's estimate got images wrong, which made the AI keep losing its memory). The actual token count the gateway returns with each response is now the source of truth; the local estimate only covers the few messages added since.

### Improved

- **Large-window models no longer drop things early**: the default 160k-token speed cap is gone. A 1M-context model now only appends and never deletes anything during normal work, relying on the cache to keep each step fast, and the AI writes a handoff summary only when the context window is genuinely close to full. If you want to save tokens, you can still set a cap in the config (`inTurnTokenCap`).
- **No extra model call per turn for a summary**: the full history is already in context, so the background summary is no longer needed; each turn makes one less model call, saving time and money.
- **More reliable compaction across turns**: when compaction is actually needed, the material handed to the AI for its summary includes the full tool history, your own words are kept verbatim, and the most recent tool results stay intact instead of being truncated.
- **Every context cleanup is shown**: previously you saw only one notice per turn and nothing for later folds; now every fold shows a notice, and compaction shows "Compacting context".

## [0.24.2] - 2026-11-19

Hotfix: in 0.24.0 / 0.24.1, during tasks that look at images over and over, such as making videos or decks, the AI forgot what it had done every few steps and went in circles.

### Fixed

- **On image-heavy tasks the AI kept losing its memory and going in circles**: when estimating context size, a screenshot's raw base64 was counted as text, so one image was estimated at over 100k tokens when it really uses only one or two thousand. Any image in context made the context count as "over the limit", so it was compacted again and again until only the last few messages were left. In a real promo-video run on 0.24.0, from the second hour on, 80 requests in a row made no progress at all: the AI kept re-listing directories, re-reading files and re-viewing the same images. Each image is now estimated at a fixed cost; in a simulated 40-step "edit and look at images" loop, compactions dropped from 19 to 0.
- Added a safeguard: summaries triggered by the speed cap are at least 20 requests apart, so even if an estimate is off again, it can no longer turn into "forget everything every few steps".

## [0.24.1] - 2026-11-19

The UI release: new dark and light themes with one-click switching, plus a reworked dark theme with clearer depth and lighting.

### Added

- **Dark and light themes**: switch with one click using the sun / moon button at the top right of the title bar, or in the new Appearance section in Settings; your choice is remembered. Light is a warm paper white and dark is ink black with gold. Body text contrast is above 15:1 in both, and the gold and warning red in the light theme were retuned to WCAG AA so they stay readable on white. The app opens straight in the chosen theme, with no black flash at startup.

### Improved

- **The dark theme has real depth**: the sidebar, main area and cards used to be almost the same black, so the whole page looked flat. They now step clearly from dark to light, code blocks sit recessed, the background has a few soft warm-gold glows, and the glass sidebar lets that light show through.
- **Your own message bubbles look cleaner**: the muddy olive-brown fill is now a warm grey with a thin gold border.

## [0.24.0] - 2026-11-19

The speed release: long-task context management is rebuilt to match Claude Code. Each step of a long task no longer gets slower and slower, and the AI no longer picks an acceptance tier without asking you.

### Fixed

- **Long tasks kept getting slower**: a promo-video task ran 529 steps over 109 minutes, 99 of them spent waiting on the model. Cleanup actions such as trimming old images and merging index lines were changing early messages on almost every step, so the gateway's prompt cache missed and the whole context had to be processed again. Measured on the real gateway with a context of about 170k tokens: a step took 4–5 s when the cache hit, 15–17 s when it missed, and 20–26 s the first time. The conversation is now append-only and cleanup happens occasionally, in batches. In a simulated 300-step task, early messages are now changed 11 times instead of on almost every step.
- **The AI picked L1 / L2 / L3 without asking**: a tier the model fills into the tool arguments by itself no longer counts. Acceptance starts only once you have stated a tier in the conversation or the AI has asked you first.

### Improved

- **In-task speed cap**: once the context passes 160k tokens, older tool results are folded in one go into one-line index entries (which file was read, which command was run). The 12 most recent results and the conversation text stay verbatim. Previously, a 1M-window model only cleaned up at about 980k tokens, so every step carried the entire history.
- **Near the context limit, the AI writes its own handoff summary** (as Claude Code does): the summary covers the requirements, what is done, key findings, current progress and next steps. Your original words are kept verbatim; previously only their first 60 characters survived. If the summary fails, a local summary is used instead and the task keeps going.
- **The AI batches its work**: independent file reads, screenshots and commands go out together in one reply. Visual edits now render several frames, review them together and fix everything at once, instead of looping "change one thing, look at one frame". At most 4 image messages stay in context at once; past that, they are trimmed back to 2 in one go.

## [0.23.0] - 2026-11-19

The "continue" release: after a task is interrupted, saying "continue" lets the AI pick up where it left off, the way Claude Code does, instead of exploring from scratch; what the model says and thinks is saved with every step, so closing the app midway no longer loses it.

### Added

- **"Continue" after an interruption picks up right where it stopped**: when the previous turn did not finish because of a network drop, a manual stop or the app being closed, saying "continue" hands the AI that turn's full tool history as it happened (every call, its real result and what the model said at the time), keeping the most recent steps verbatim and condensing older ones into a summary. Tested on a promo-video task interrupted after 281 steps: the old version re-ran ls, re-read the source and re-viewed the screenshots after "continue"; the new version went straight to checking the rendered output and audio and moved on to the final compositing step. The cost is extra tokens for that one "continue" (about 60k in this example); normal conversation is unaffected.

### Fixed

- **When a turn did not end normally, everything the model said and thought was lost**: tool records were saved step by step, but the reply and reasoning were only written when the turn ended normally, so closing the app or a process exit left only the tools (in a real 281-step turn, the stored reply and reasoning were both empty). Each round's reasoning and the text before its tools are now saved immediately with that round's first tool and still show in the timeline after reopening the session.
- After sending the next message, the reasoning in the previous turn's timeline disappeared from the screen, leaving only the tool list.
- A manual stop discarded the last round's reasoning, and turns that ended in a gateway error saved no reasoning at all.
- Cross-turn context compaction could fold a tool call into the summary while keeping its result, leaving a tool result with no matching call that the gateway rejects outright; calls and results are now always kept together.

## [0.22.0] - 2026-11-18

The multi-language and real-model acceptance release: Go / Java / PHP projects get injection checks for the first time, and Go / Java / PHP / Rust / Ruby / .NET dependencies plus Dockerfile / K8s configuration are checked through Trivy. The full AI acceptance flow was run with a real model (deepseek-v4.1-flash-eco) on 6 real repositories, and the problems it surfaced are fixed. The right-hand preview now plays videos and shows PPT / Word / PDF page by page.

### Added

- **The AI can look at images and take screenshots**: new `view_image` (look at a local image) and `capture_screenshot` (render a web page / local HTML / SVG, one page of a PDF / PPT / Word file, or one frame of a video into an image the AI can see). When building visual deliverables such as decks, pages and videos, the AI now screenshots its own output to check for overflowing, overlapping or misaligned text before fixing it; screenshots also appear in the chat and open at full size. In testing, asked only "is the layout OK?", the model captured both a desktop and a phone viewport on its own and pointed out text running 200px past the card and clipping on mobile. Requires the model to have the vision option checked in Settings → Models.
- **Injection checks for Go / Java / PHP**: the Semgrep engine with FinalCheck's own rule pack (not Semgrep's official rule registry), covering SQL / command / code injection, path traversal, file inclusion, SSRF, open redirect, XSS, unsafe deserialization, XXE, SpEL / Groovy / template expression injection, and passwords hashed with MD5/SHA1; supports net/http, gin, echo, fiber, Spring (including unannotated parameters), Servlet, JPA, Laravel and plain PHP. On real repositories: about 85% of DVWA findings are real issues, and two normal projects (spring-petclinic, gin RealWorld) produced zero noise.
- **MyBatis `${}` SQL injection**: `${}` in mapper XML and in `@Select` / `@Update` annotations is reported, with a fix suited to the case (LIKE queries, an order-by whitelist, `foreach` for IN lists). Does not need Semgrep.
- **Trivy integration**: Go / Java / PHP / Rust / Ruby / .NET dependency vulnerabilities are no longer all marked "not audited"; Dockerfile / Kubernetes / Terraform misconfigurations (such as containers running as root) and cloud provider keys are found as well. Without Trivy or Semgrep installed, FinalCheck shows the install command and still reports the area as not covered instead of pretending it was checked.
- **Video and paged documents in the right-hand preview**: mp4 / webm / mov play directly (seeking works, and the 15MB limit no longer applies); PDFs show one page at a time with previous / next buttons and a thumbnail strip; PPT / Word files are converted to PDF with the local LibreOffice and previewed the same way (each file is converted only once).
- Real-model end-to-end test script `desktop/scripts/e2e-agent.mjs`: runs an unattended acceptance on any repository with the same AI and tools as the desktop app, recording every tool call, its duration and token usage.

### Fixed

- **After the gateway dropped, saying "continue" lost the previous turn**: a turn that ended in an error used to be filtered out on the next send, so minutes of tool history vanished from the screen and the AI had no idea where it had stopped and started over; the turn now stays visible, and a summary of what was done before the interruption (tools called, their arguments and key results) is handed to the AI so it can pick up from there.
- **Giving up too quickly on network hiccups**: retries go from 5 attempts within about 9 seconds to 7 attempts with 2 → 5 → 10 → 20 → 30 → 30 second backoff (about 1.5 minutes), so a brief network drop no longer throws away an acceptance run that has been going for ten minutes or more.
- Project memory (AGENTS.md) got written as one task's deliverable inventory ("13 pages", six script names…), which turned into wrong information as soon as the deliverable changed; it is now organized into project overview / common commands / directory conventions / rules / acceptance criteria, entries with line numbers, progress notes, counts that drift, file inventories or more than 220 characters are sent back for the AI to rewrite, and stale entries can be updated in place instead of piling up.
- A preview opened in one session stayed open after switching to another session; each session now remembers its own preview and restores it when you switch back.
- Express projects that export routes with `module.exports = function () { …; return router }` and mount them with `app.use('/x', require('./routes/x')())` yielded no routes at all, so auth, webhook and IDOR checks were marked "not applicable" (found on dvna).
- Spring's default package path `com/example/...` was treated as an examples folder, demoting every finding in the Java project to a tip.
- Files with Windows (CRLF) line endings: whole-line comments in requirements.txt were treated as "unpinned dependencies"; every check now normalizes line endings when reading files.
- Python projects with many requirements.txt files waited 3 minutes per file for pip-audit, serially, for 24 minutes until the whole turn timed out (found on pygoat); files now share a 2.5-minute total budget, and after one timeout the rest go straight to a batched OSV query.
- A Cloudflare 524 (origin timeout) from the model gateway failed the whole turn; it is now retried like 502 / 503.
- Once "password" appeared anywhere in a file, an `md5(...)` used for a cache tag in the same file was reported as weak password hashing; the password now has to appear near the call, and comments and YAML no longer count.

### Improved

- "Read files with read_file and search code with grep_code" used to be only a line in the tool description and was never enforced (in E2E runs, `nl -ba` was used 37 times to read files and `grep -rn` 34 times to search code); run_command now actually redirects these, while logs, piped processing, counting, git and other legitimate uses still go through. Sub-agents can now use grep_code too.
- Audit results now include concrete next steps: which verification methodology to read for each high-risk finding (down to the topic number), whether a large repository should use a parallel workflow, and which skipped checks belong in Not covered; the methodology library is now triggered when confirming suspicious findings, not only during penetration tests — in E2E runs the methodology library and workflows had never been used.
- Trivy uses its local vulnerability database for 7 days instead of updating over the network on every acceptance (measured in China: from a 2–5 minute stall down to 1.5 seconds); Java dependencies are resolved offline, so an unreachable Maven Central no longer fails the whole run, and the report notes that transitive dependencies may not be fully expanded.
- Less noise from Trivy configuration results: dev containers (`.devcontainer/`) and CI configuration are excluded from delivery acceptance, and medium/low K8s hardening suggestions are shown as tips; only high-risk ones (such as running as root) must be fixed.
- AI acceptance discipline: static acceptance does not require a successful build; build commands such as mvn / npm install run only when the user asks, always with a time limit, and a timeout is recorded as "build not verified" before moving on instead of repeatedly sleeping on dependency downloads (spring-petclinic waited 17 minutes).

## [0.21.1] - 2026-11-18

### Fixed

- In Python projects with Windows (CRLF) line endings, tracking of "this variable came from the request" broke, so path traversal and SSRF were silently missed; the Python rules, guard recognition and Django route parsing added in 0.21.0 now normalize line endings before analysis (caught on GitHub CI's Windows runner).

## [0.21.0] - 2026-11-18

The Python accuracy release: Django projects can be fully audited for the first time, and Python security checks move from "Bandit only" to dedicated rules plus graded Bandit results. It also fixes several places in context compaction, the task ledger and the edit tool that failed silently.

### Added

- **Django / DRF route support**: `urls.py` is resolved to views (including `include` prefixes, `router.register` ViewSets and `from .views import *`), so Django projects no longer get "framework not supported" for auth coverage, webhook verification and IDOR.
- Flask `add_url_rule` / `MethodView` class views and aiohttp route tables are parsed; Tornado, Sanic, Bottle, Falcon and Pyramid are now reported explicitly as "not covered" instead of looking checked.
- **Python security rules**: path traversal, server-side template injection, SSRF, open redirect, reflected XSS, wide-open CORS in Flask/Django/FastAPI, `ALLOWED_HOSTS=['*']`, cookies with Secure/HttpOnly turned off, and JWT decoding without signature checks or with the `none` algorithm.
- Project-specific auth is recognized: custom decorators such as `@token_required`, FastAPI `Annotated` dependency aliases such as `user: CurrentUser`, DRF `@permission_classes`, and inline `if request.user.is_authenticated` checks at the top of a view.
- Python lockfile dependency audit: `uv.lock` / `poetry.lock` / `Pipfile.lock` are checked against OSV directly, and a pip-audit timeout falls back to OSV.
- Python projects now get readability (Q4), static performance (Q5), tests (Q1, via pytest) and AI-call checks (A2-A4) instead of a blanket "only JS/TS is parsed".
- Python accuracy benchmark: 7 labelled Flask/Django/FastAPI projects under `tests/benchmark/python/`; `node scripts/bench-py.mjs` reports detection rate and false positives so rule changes can be measured.

### Fixed

- **`/compact` reported success but the next turn was not actually shorter**: the history sent by the UI carries no timestamps, so nothing could be recognized as already summarized and everything was kept. It is now trimmed by matching message text; measured input for the same kind of question dropped from 18,049 to 12,684 tokens.
- `/compact` always ended in "operation aborted" on long sessions because every summary request shared one 30-second budget; each request now has its own timeout.
- Cross-turn memory permanently lost round 1, session and round summaries were injected twice, and summary truncation always cut the "next step" section first.
- The task ledger was nearly empty with no line numbers and duplicated rounds on retry; failed edits were logged as edits and are now logged as failures with the reason.
- Searching inside a single file returned no results, and searching inside the FinalCheck repo itself errored out.
- `edit_file` could not edit files with Windows (CRLF) line endings, forcing the model to fall back to scripts.
- Commands containing `"\r\n"` or `"\t"` were rejected as "paths outside the project".
- Python dependency audit counted pip-audit crashes, skipped packages and partial checks as "audited", treated single-quoted pyproject dependencies as "no dependencies", and treated a Bandit run that errored midway as a complete scan; all of these are now reported as coverage gaps.
- The IDOR check treated "logged in" as "ownership checked" (missing the most common FastAPI IDOR), and no longer flags endpoints that touch no data, public-content queries or webhooks.
- Webhook signature checking treated every Python route as public and flagged handlers even when they verified an HMAC.
- `publicRoutes` in `finalcheck.config.json` had no effect on Python routes.
- Settings: sandbox mode cards were unreadable in three columns and Chinese leaked into the English UI; the page now states what the sandbox really blocks, and the default project directory is cleaned up.

### Improved

- Bandit results are graded by Bandit's own severity and confidence: reminders such as `assert` or "imports subprocess" are listed but no longer count toward the verdict, and a line reported by both a FinalCheck rule and Bandit is merged into one finding.
- `md5(..., usedforsecurity=False)` used for ETags is no longer flagged as password hashing, and `app.config["SECRET_KEY"] = "..."` is recognized as a hardcoded secret.
- Measured: detection on the labelled benchmark went from 63.9% to 100% and false positives on safe look-alikes from 2/28 to 0/49; the "no login guard" false positives in PyGoat's main app are essentially gone. The last blind set, run before any tuning, scored 55.6%, so unfamiliar code patterns can still be missed — the benchmark is how this keeps improving.

## [0.20.0] - 2026-11-17

### Improved

- Context compaction rebuilt: it used to replace a file's contents with a one-line "cleared" note after only 5 further steps, so the model forgot what it had just read and re-read the same 20 files 808 times in one turn. It now triggers on the context budget (979k of a 1M window instead of cutting at 40%), and cleared results become index lines such as `[index] read_file src/audit.mjs (~1500 tok)`, so the model still knows which files it looked at.
- Added the cross-turn memory that simply did not exist: after a turn ended the model had no idea what the previous turn had read, because tool results never enter history. Now every turn writes a six-section summary (verbatim user request / technical decisions / files and line numbers / errors and fixes / todos / next step) which is injected at the start of the next turn. At most the last 10 rounds are kept verbatim plus one merged "earlier" summary, so the library stays a constant size no matter how many times you compact.
- Program ledger, not model recall: file reads/writes and command failures are recorded deterministically in `<project>/.finalcheck/ledger.md` with line numbers taken from real tool output, so they cannot drift. Only the last few round headers are injected; the full text is read on demand.
- The user's final request is never lost: it always survives compaction, and a "[current task]" line restating it verbatim is appended last so it cannot be buried by summaries or tool output.
- `/compact` no longer latches: one manual compaction used to pin the session to "summary + last 6 messages" forever, with history never growing again. Messages added after a compaction now accumulate normally.

### Fixed

- The ACL sandbox is now off by default and everything runs on Git Bash (one shell, one syntax). Measured reason: the sandbox restricts writes only and does not block reads at all (`type` on a file outside the workspace returned its contents), and it only covered the cmd half of the command set - the commands that actually write (`ls`/`rm`/`node`/`npm`) always ran on the host unprotected.
- Turning the sandbox off must not take two other guards with it: setting the mode to `off` used to disable the project boundary AND the delete-target check. They are now independent switches and all three guards (sensitive paths / project boundary / delete targets) apply unconditionally.
- Real delete gaps closed: `rm`/`unlink`/`shred` were never recognised as delete commands (and after the sandbox goes away they are the primary way to delete), and `dd`/`mkfs`/block-device writes had no rules at all. Also fixed a false positive: `rm -rf ./node_modules` used to be blocked; relative targets are now allowed and absolute ones rejected.
- Cross-directory work now works, but only when you say so: only directories you literally name in this turn's message are authorised (plus projects already in your project list); the model may not decide a directory is "related". Memory (AGENTS.md) goes into the project being edited, and so does the ledger, with a cross-reference line left in the current project.
- Fixed the root cause of `D:\finalcheck` turning into a dumping ground: passing a code fragment as a filename really created files named `ids.indexOf(v)!`. Filenames are now validated before writing (illegal characters / Windows reserved names / length / code-fragment patterns).

## [0.19.3] - 2026-11-17

### Fixed

- Commands now actually use Git Bash: measuring a real session's 14 commands found 0 bash-only and 9 cmd-only, so the "install it and bash works" headline had never actually fired. The model didn't know there are two paths - bash tools (`ls`/`grep`/`cat`/`find`/`rm`) run on Git Bash, cmd tools (`dir`/`type`/`findstr`) go into the ACL sandbox where the shell can only be cmd. The tool description now spells out both, with valid syntax for each.
- Fixed three commands that exist in cmd but mean something different: `find`/`sort`/`which`/`uname` used to be routed into cmd, where `find.exe` is a text search and `sort.exe` sorts characters - producing results that look fine but are wrong. They now go to Git Bash.
- Corrected a misleading message: when S7 cannot parse any route it used to say "target route files are all unreadable", but the real meaning is "no route definitions were parsed" (e.g. a Python project's `@app.get` is not recognised). It is not a permissions problem - don't go chasing paths.

## [0.19.2] - 2026-11-16

### Fixed

- Long tasks no longer forget what they just read: every step used to replace earlier file contents with a one-line "cleared" note, so by the time the model needed the content it could no longer see it and re-read the same files over and over (measured: 808 tool calls across only 20 files, 97% of them redundant). It now decides by context budget - keep everything while there is plenty of room, clear only when genuinely close to full.
- Small context windows no longer compact on every request: when the window was configured small, the thresholds came out negative, meaning "always over budget", so every request wiped the context and the model could see nothing. Thresholds can no longer go negative.
- Real releases (0.16.1 and earlier) were never affected: this per-step clearing was added to main on 2026-11-14 and never reached any tagged release; the local 0.17-0.19 test builds were the ones hitting it.

## [0.19.1] - 2026-11-16

### Fixed

- The bundled Git was never actually used: the packaged lookup path had an extra `resources` segment, so a machine without Git always fell back to cmd (0.19.0's headline feature did nothing in practice). Fixed - a clean machine now really runs on the bundled Git.
- Home-directory paths can no longer bypass the check: `~`, `$HOME`, `${HOME}` and `%USERPROFILE%` are expanded to a real path before judging. After the switch to Git Bash, `rm -rf ~/.ssh` and `cat ~/.ssh/id_rsa` used to be allowed (cmd never expanded `~`, so this hole only became dangerous once bash took over).
- Fixed the collateral damage of the fix above: the `~` inside Windows 8.3 short names (e.g. `RUNNER~1`) was treated as a home directory, which rejected deleting files inside the project.

## [0.19.0] - 2026-11-16

### Improved

- The installer now ships a complete Git, so `git` and `bash` work right after install: previously we only detected a user-installed Git and fell back to cmd when it was missing (which made bash-style commands fail). The installer now bundles the full Git for Windows (~400MB), so machines without Git can still use `git clone`, `git status`, `cat`, `grep -rn` and `2>/dev/null`.
- Priority is unchanged: a user-installed Git wins; the bundled one is only a fallback.
- Installer size grows from 112MB to roughly 235MB (about 824MB on disk after install, of which 410MB is Git itself) in exchange for zero-dependency, out-of-the-box behavior.

### Fixed

- Commands can no longer read files outside the project: literal paths in a command now pass two gates - sensitive paths (`~/.ssh`, private-key filenames, `*.pem`, and others) are rejected unconditionally, and paths outside the project reject the whole command with the reason returned to the AI.
- Home-directory spellings can no longer bypass the check: `~`, `$HOME`, `${HOME}` and `%USERPROFILE%` are expanded to a real absolute path before judging. After the switch to bash, `rm -rf ~/.ssh` and `cat ~/.ssh/id_rsa` used to be allowed (cmd never expanded `~`, so this hole only became dangerous once bash took over).
- The settings page states the sandbox's real boundary: a new notice explains the sandbox is "write protection + workspace boundary", NOT read isolation, and that paths assembled at runtime by a program (env-var concatenation, paths built inside a script) still cannot be intercepted - use a container or WSL for sensitive code.

## [0.18.0] - 2026-11-16

### Fixed

- Commands can no longer read files outside the project: previously only the working directory was checked and paths written inside the command were ignored entirely, so `type C:\Users\x\.ssh\id_rsa` or switching to another directory before reading a file went through. Now every literal path in a command passes two gates — sensitive paths are always rejected, and paths outside the project reject the whole command, with the reason returned to the AI.
- Sensitive paths are permanently blocked: `~/.ssh`, `~/.aws`, `~/.gnupg`, `.git-credentials` and common private-key filenames (id_rsa, id_ed25519, *.pem, and others) are rejected regardless of whether the sandbox mode is workspace or off. Paths inside nested shells (`powershell -Command "..."`, `bash -c "..."`) are checked the same way.
- The settings page now states the sandbox's real boundary: the three mode descriptions read "anything outside the workspace is unreadable" and a new notice makes clear the sandbox is "write protection + workspace boundary", NOT read isolation — paths assembled at runtime (env vars, ~, concatenation inside a script) cannot be intercepted, and sensitive code should run in a dedicated container or WSL.

### Improved

- Commands now run through Git Bash: machines with Git for Windows switch to bash automatically (no more cmd wrapper), so `cat`, `grep -rn`, `2>/dev/null` and `&&` work directly. Machines without Git fall back to cmd with a prompt to install it. On this machine, switching from cmd to bash stopped the model from mixing cmd and bash syntax.
- Tool responsibilities are written into the prompts: reading goes only through read_file (line numbers, resumable on large files), searching goes only through grep_code (returns `file:line:text`), and run_command is only for builds/tests/git/processes/network — the three descriptions name each other's prohibitions, which cuts down detours like "use cat in shell to read a file" or "use findstr to search code".

## [0.17.1] - 2026-11-16

### Fixed

- Model/provider switch notices now show names: they used to read "p-mw7gt125-xtbip/deepseek-v4.1-flash-eco" with the provider's internal id, which told users nothing. They now read "Legacy Default · deepseek-v4.1-flash" (provider name plus model), and the in-transcript model-switch divider was fixed the same way.
- Switch notices no longer trail behind an error: they used to be appended to the end of the message list, so they appeared under the previous turn's error and looked like part of it. They now sit firmly between the end of one turn and the start of the next, while the error stays visible above.
- Switching models mid-turn now says when it takes effect: the main process only actually swaps models at the next model request (by design, so already-streamed output is not interrupted). A new notice "Switched to X from this step onward" fires at that moment, so the switch no longer looks like it silently failed.

## [0.17.0] - 2026-11-16

### Fixed

- The app no longer keeps your whole machine busy for an invisible animation: the full-screen ambient glow carried a never-ending 32-second drift animation underneath the glass panels, forcing the entire blur to be recomputed every frame. The GPU process measured a steady 11% CPU, dropping to 0.00% when disabled and back to 10.8% when re-enabled. It is now a static glow with almost no visible difference, so nothing redraws in the background.
- The same probe result no longer floods the transcript: the model treats a penetration probe as a "is the service still up?" heartbeat and probes the same address 6 to 9 times in one turn, producing that many identical tables. Now identical visible content renders as a single card, with the same address and conclusion merged and labelled "Ran N times".
- Checker detection no longer flashes a window: the main process runs a child process to ask a local checker (rg, osv-scanner) for its version, which used to spawn a visible console. It now runs with a hidden window and a timeout, so audits no longer flash a console.
- Python projects are no longer reported as unauthenticated by mistake: FastAPI guards live almost entirely in the function signature's `Depends(...)`, and the old scanner stopped at `def`, marking protected routes as having no auth (9 of 12 such S1 findings were false positives on a real business project). It now reads the whole multi-line signature and recognises common guard names (require_api_key, verify_api_key, current_superuser, and others).

### Improved

- Switching back to a very large session no longer takes over ten seconds: the process timeline is now paginated (40 entries per page, with "Entries 161–167 / 167 total" and first/earlier/later/latest buttons). On the same 1044-tool-call test session, session switching dropped from 11.7s to 0.44s and DOM nodes from 14,430 to 3,703.
- Off-screen content no longer participates in rendering: every message and every tool row in a long session now skips layout and paint while off-screen. The scroll area's total height dropped from 5015px to 4183px with zero dropped frames measured.
- Glass surfaces cost less: the sidebar and composer blur radii dropped from 32px/28px to 12px/10px, which is visually almost identical while reducing per-frame compositing cost to roughly one seventh.
- Follows the system "reduce motion" setting: when the OS asks for reduced motion, interface animations and transitions are turned off automatically.

## [0.16.10] - 2026-11-15

### Fixed

- Background long-running commands no longer leave permanent console windows: the detached spawn forced Windows to create a new console, so every long-lived service (node server.mjs etc.) left a black window behind. Now spawns without detached (stdio is already detached; children still survive parent exit) — measured delta: 0 visible windows.
- Tool details now truly default to expanded: the expand/collapse memory is keyed with a version, so old collapsed records from previous builds no longer override the new expanded default.

## [0.16.9] - 2026-11-15

### Fixed

- Console black-flash is gone: sandboxed commands used to be launched from console-less Electron into cmd.exe, which forced Windows to create a fresh console per command. Now a hidden-console launcher starts first and the whole chain inherits it — zero windows per command (verified in a GUI, no-console environment).
- Tool details stay put when switching sessions or sending messages: the message list now uses stable element keys, so another session's expand state can no longer bleed in via index reuse.

## [0.16.8] - 2026-11-15

### Fixed

- Tool-call details no longer vanish when you switch sessions: completed turns stay expanded by default (every Thought/command/file-read step visible); click the header to collapse. Your expand/collapse choice is remembered per message across session switches and restarts.

## [0.16.7] - 2026-11-15

### Fixed

- Sending a message no longer wipes earlier turn details: file-change chips and tool-call timelines of previous turns stay visible (the data was always in the database — the display layer was dropping it).

### Added

- Model-switch trail: after switching provider or model, the message flow shows a "⇄ Model switched: old → new" divider (same style as ZCode), visible after restarts and replays.
- A "stuck-loop" guard: when the AI fires byte-identical tool calls round after round, it gets a change-approach reminder at round 3 and is stopped at round 5 — argument-format jitter can't sneak past it, legitimate retries are unaffected.

## [0.16.6] - 2026-11-15

### Fixed

- Model "repetition loops" are now contained: when the AI restates the same progress dozens of times with zero actual movement for many minutes, the engine cuts in automatically and nudges it to continue with real work, instead of accepting a full screen of restatement as a normal reply; a repeat offense fails the turn with a clear error.
- False-positive flood on library repos receded: example routes inside Python docstrings (like `@app.get("/items/")`) are no longer treated as real endpoints, and demo routes under tests/tutorial directories no longer count; framework repos like FastAPI drop from ~2000 findings to 182.

### Improved

- Automated runs get a background-window mode: batch acceptance runs no longer steal focus (no change for normal use).

## [0.16.5] - 2026-11-14

### Fixed

- Console windows popping up on every sandboxed command are largely gone: when a hidden console fails to initialize, the retry first uses a different process-creation flag that also stays hidden (most machines recover without any window); the visible console is now the last resort.

### Improved

- Context compaction refinement: the kept zone after compaction dropped from sitting at the threshold (400k) to ~150k, so very long sessions stop re-triggering compaction.

## [0.16.4] - 2026-11-14

### Added

- Long tasks no longer degrade: tool outputs inside a single turn are auto-folded — context stays at "latest 5 tool results verbatim + earlier placeholders", so hundreds-of-steps turns stop growing unbounded.
- New dedicated code-search tool `grep_code`: prefers bundled ripgrep (rg.exe ships in the installer), returns structured file:line:match — no more hand-written findstr commands.
- Acceptance checklist upgraded: only one in-progress item at a time; marking done with failing tests or unresolved errors is forbidden.

### Fixed

- Fixed a silent real bug: file-level service signals in library-repo detection were swallowed by an unimported function call (one of the 10 lint findings).

## [0.16.3] - 2026-11-14

### Added

- The artifact preview panel now renders Markdown: README-style documents show headings, tables and code blocks directly (use "Open externally" for the raw text).
- Skills come in three tiers: give a single project (`.finalcheck/skills/`) or yourself (user skills directory) dedicated skills; closer tiers shadow same-named builtin ones.
- Ten new repair-methodology skills: every audit finding category now has a matching fix guide with verification steps (41-50).
- Development and acceptance are fully separated: coding/fixing tasks follow your instructions directly, while acceptance tasks still run the strict tiered gates with fail-closed.
- Repairs are reversible: every file edit auto-snapshots first, and `repair_rollback` restores the pre-edit state in one call.
- Each turn logs its configuration facts (model/tools/skills/track) to a ledger, so past judgments are replayable.
- Multiple independent findings get repaired in parallel (multi-agent fanout, one subagent per finding) with honest failure reporting.

### Fixed

- Clicking "New Session" no longer makes a running turn "disappear": the draft page shows a still-running banner with one-click jump back.
- Reopening an unfinished session restores its thinking and tool records instead of silently dropping them.
- AI SDK library repos (langchain / vercel-ai / openai-agents-js) audit with far fewer false positives: three card-level FP clusters are gone while real issues stay as "needs human confirmation".

### Improved

- Test suite at 1310 green; methodology numbering is globally unique across domains (web-vuln 01-40, dev-fix 41-50).

## [0.16.2] - 2026-11-13

### Added

- On Windows, commands and quality-gate checks can run inside a restricted-token sandbox: creating or modifying files is limited to the project directory plus a private temp directory, and a sandbox setup failure refuses to run; `FINALCHECK_SANDBOX=auto|required|off` controls it (with `required`, even unsupported commands are refused).
- Probing or stress-testing an external target now requires a per-target confirmation first (localhost excepted); anything unconfirmed is refused.

### Fixed

- The artifact preview panel only shows on the chat page: opening Settings no longer drags it along, and it comes back when you return to chat.
- Real environment templates (`.env.example`, `.sample`, `.template`, and the like) are no longer reported as leaked secrets, and templates explicitly ignored by `git check-ignore` are allowed.
- Ledger exemptions now match by content fingerprint first, so line drift no longer silently disables them.
- SQLite prebuilt packages are checked against SHA256 before extraction; unlisted versions or platforms fail closed, with `FINALCHECK_SQLITE_ALLOW_UNVERIFIED=1` as a temporary override.
- The download gate inspects lifecycle scripts in nested `package.json` files outside `node_modules`, and warns when only the root was scanned.
- Quality-gate approval targets now match the directory actually executed, so 8.3 short paths can no longer sidestep approval.
- A delete or rename whose target lies outside the project is rejected outright: the restricted token filters write access, not `DELETE` (a plain `del` could remove an outside file while `del /f` and `Remove-Item` were blocked by the kernel), so this case is closed at the application layer.
- Sandboxed child processes run in an invisible console, so no black window pops up; on the rare system where the hidden console makes the child exit with `0xC0000142`, the tool retries once with a visible console and says why.

### Improved

- Tool-argument errors, output truncation and "resending" notices are now fully in English in the English UI.
- The `.jsx` renderer is now linted for shadowed `t()` and React hook rules, fixing 10 shadowed variables.
- CI now runs a FinalCheck self-audit plus an exemption-consistency check, and README/RELIABILITY state the sandbox boundaries honestly (no read, network or process-visibility limits; Node toolchains and Git Bash utilities run on the host because of the restricted token, and are labelled as such).

## [0.16.1] - 2026-11-12

### Fixed

- When the model appends an extra `}` after otherwise valid tool-argument JSON, the extra closing delimiter is removed and the call executes instead of showing "arguments are not valid JSON" and retrying; only a prefix that parses is trimmed, so genuinely missing braces still fail as before.
- Tool-argument JSON errors, output-limit truncation and "resending" notices are now fully translated in the English UI instead of falling back to Chinese.
- Added regressions for trailing-brace repair and English error strings (1149 tests at the time).

## [0.16.0] - 2026-11-12

### Added

- Added `docs/RELIABILITY.md`: it states the implemented scope, evidence contracts and known boundaries; a "pass" now applies only to the plan actually executed in this run, not to full compliance.
- The download gate checks the requested version/range and npm lockfiles instead of only `latest`; the install hook recognizes common wrappers such as `sudo`, `env`, `bash -c`, `cmd /c`, `powershell`, `time`, `nice`, `command`, `timeout`, `xargs`, `stdbuf`, `nohup`, `exec` and `setsid`.
- Dynamic testing now records anonymous accessibility and successful sample counts: security needs probe samples, while performance, stability and robustness need stress samples; failed or zero-sample runs cannot upgrade evidence.
- Backup and privacy now use machine-readable evidence: `finalcheck.evidence.json` records a restore drill confirmed within the last 90 days, and `finalcheck.privacy.json` declares the fields actually collected.

### Fixed

- Audits are static by default and do not run the target project's tests or quality commands; only an explicit `--run-tests` executes them, and `--no-tests` takes precedence. The desktop app still never runs them.
- `readonly` now blocks commands, quality commands and project-memory writes; junctions and symlinks are checked against their real paths; approvals are isolated per session, project and tool; the quality gate binds a command-config fingerprint and executes the config snapshot taken at approval time.
- L2/L3 no longer report an overall pass while unresolved medium/high manual findings remain; L3 coverage must be produced in the current run, and missing or invalid required metrics are failures.
- Auth, signature, ownership and cookie checks now use evidence from the current route handler: an empty `next()` guard is not protection, comments or unrelated routes cannot suppress findings, and cookie attributes are read from actual values; unsupported frameworks are recorded as unavailable coverage.
- Injection checks now catch split-line/aliased SQL and SSRF; same-origin relative `fetch` calls and fixed hosts are no longer high-severity SSRF; parameterized queries, including concatenation inside a `LIKE ?` parameter array, are no longer false positives.
- Dynamic probing no longer treats HTTP 200 business errors, JSON not-found bodies or zero-sample runs as reproduced vulnerabilities; anonymous accessibility is listed only as a signal needing confirmation.
- The download gate no longer blocks installs when the download-count API fails; registry metadata failures or missing packages still block, and failures are not cached as safe.
- L3 backups require three pieces of evidence: an executable command, a related schedule, and a restore drill confirmed within the last 90 days; privacy declarations are reconciled against explicit fields and conflicts with "we do not collect" statements are flagged.
- Approval targets now use the same canonical real path as the tools on Windows 8.3 short paths, preventing duplicate approval prompts or timeouts for the same operation.

### Improved

- Regression tests grew from 1088 to 1146, adding the 18 reproduced cases plus regressions for install-hook prefix bypasses, same-origin SSRF false positives and parameterized-SQL false positives.
- README, ACCEPTANCE, QUALITY-GATE and DESKTOP-ACCEPTANCE were updated to the new semantics, with both READMEs showing 1146 tests.

## [0.15.2] - 2026-11-12

### Added

- Settings → About & updates now has an Export diagnostics button: one click produces a redacted JSON (version, OS, recent log lines, rule hits, masked config) without hunting for log files.
- Update details are available in English: the English UI shows the English release notes (`CHANGELOG.en.md`) instead of Chinese.
- Slash-command skill descriptions, quick-start prompt cards, and ask-card dimension descriptions are fully translated in the English UI.

### Fixed

- Parallel tool calls are no longer merged into one: each call keeps its own arguments, so errors like `ARGS_INVALID_JSON` or a function name glued together (`download_gate`) no longer appear.
- Malformed tool-argument JSON (Windows backslashes, trailing commas) is repaired automatically before execution instead of failing outright; truncated arguments still fail honestly.
- Continuing after an error no longer duplicates the previous answer or ask card: each message renders once, and history wins over the live copy.
- Restoring a session no longer stacks the on-disk "pending" assistant message on top of the live one.

### Improved

- The acceptance checklist is now an overlay in the top-right of the message area: it no longer shrinks the conversation width, collapses to a single chip, and remembers its state per session.
- The Chinese and English READMEs now agree on 1086 tests, the repository root and desktop versions are kept in parity, and both are checked before release so version drift cannot slip through.

## [0.15.1] - 2026-11-12

### Added

- The MCP server now supports a `--root` path jail: file reads, edits, writes, artifacts, and audit reports are confined to the given root directory, and `..`, absolute paths, and symlink escapes are rejected.
- Integrated gitleaks' 600+ secret rules: findings are recorded as `S3.gitleaks:<rule name>`, and a location already flagged by our own rules is reported only once.

### Fixed

- `quality_gate` no longer runs project commands by default; commands are allowed only when `--root` is explicitly set and `FINALCHECK_MCP_ALLOW_COMMANDS=1` is enabled, so MCP is no longer an entry point for arbitrary commands.
- gitleaks reports are now written to the system temp directory, and raw Secret/Match values are no longer written into the report; findings under `.tmp`, dependency, and build directories are ignored as noise, and sample keys in documentation are downgraded to medium/tip hints.
- README now uses `finalcheck` as the clone directory and `fc-setup-<version>.exe` as the installer name, removed leftover local paths from yanshou/rcw-geo, and updated the fs-tools boundary comments to match the new MCP root restriction.

### Improved

- All 1034 tests passed in the pre-release regression; the MCP path and command boundaries and the gitleaks integration both have regression coverage.

## [0.15.0] - 2026-11-12

### Added

- Reports are split into three layers: issues that block delivery, issues that need human judgment, and style and readability suggestions; low-priority suggestions are collapsed to one line by default, and `--show-low` expands them all.
- Added audit baselines: `--baseline` / `--write-baseline` / `--fail-on new` flag only blocking or high-severity findings that are new since the last run, so old issues do not fail CI again.
- Desktop projects now get an Electron IPC permission-surface check: `ipcMain.handle/on` channels without parameter or path validation are listed as medium severity for manual review; desktop projects without HTTP routes are no longer misjudged as "cannot be verified" by auth and privilege checks.
- False positives can be waived individually: `.finalcheck/accept.json` matches only when rule, file, line number, and line fingerprint all match, and the warning returns automatically if the line content changes by a single character or the waiver expires.
- Added `scripts/backup.mjs`: one-command backup of local config, sessions, and project databases, with secrets automatically masked and the last 7 copies kept by default.
- README now covers install, run, environment variables, deployment, backup and restore, and rollback, and adds a `.env.example` with only variable names and placeholders.

### Fixed

- Auth coverage no longer guesses guards from name substrings: `author`, `sessionStore`, `loginLimiter`, and `authRoutes` are no longer mistaken for login guards, while `requireAuth`, `verifyToken`, and `passport.authenticate` are still recognized.
- An empty route table no longer passes the auth check: when there are no analyzable endpoints it is explicitly marked "not verified" instead of claiming a pass from "no issues found".
- Single-step and blind-verification deadlines no longer exit early with the event loop: CI no longer hits "the Promise is still pending but the event loop has ended", and timeouts reliably end in an explicit timeout state.
- The only S2 high finding in the self-audit report (an e2e script building table names from strings) was replaced with fixed SQL literals and a table-name allowlist; S2 findings are now zero.
- Closed four "not found means pass" gaps: untracked key files, lockfiles in the workspace, backups that exist only in documentation, and missing coverage artifacts are now explicitly marked "not verified".
- `electron-builder` upgraded to 26.18.1 (patch).

### Improved

- Report noise reduction: cross-copy deduplication and pruning of build artifacts and fixture directories; by default only blocking and medium-severity findings are expanded while 700+ low-priority suggestions stay collapsed; stricter naming rules cut findings from 420 to 96.
- Medium and high findings that need manual confirmation no longer let the dimension verdict say "pass"; it now shows "pass once fixed".
- Static command parsing and route-path pure functions were split out of oversized files: `handover.mjs` went from 879 to 475 lines, and `extract-routes.mjs` from 801 to 759 lines.
- The 14 dependency advisories that cannot be fixed within the current patch range are each documented in `docs/ACCEPTED-RISKS.md` with the GHSA ID, risk surface, reason for not fixing, and review date.
- CI is green again: 1014 tests, lint, typecheck, desktop build, and E2E smoke all pass.

## [0.14.0] - 2026-11-11

### Added

- The verification checklist is now a persistent panel pinned to the top right of the conversation area: it stays put while scrolling and collapses to a single line; when the sub-agent panel on the right opens, the checklist moves aside instead of covering messages.
- Before running verification or a health check, the app must ask you first: confirm the tier (L1/L2/L3) and the dimensions to cover with answer cards, and nothing runs until you confirm; if you have already stated them clearly, it will not ask again.
- Settings → About & updates now includes "View update details", shipped with the installer, so you can see what changed in this version and in earlier versions even offline.
- Language now switches only the UI and feature-module copy (Chinese / English); AI replies and reports follow the language of your own questions instead of being forced by the UI language.
- Sub-agents in workflows now show job titles (injection-surface reviewer, auth and privilege reviewer, supply-chain compliance specialist, and so on) in both DAG and script modes; "step 1" no longer appears.
- Long-running tools are now visible: the tool row shows elapsed time, "moved to background PID xxx" is rendered, and long commands report "still running" every 30 seconds.
- Queued messages are saved in the session and restored as "pending send" after a restart instead of being silently lost.

### Fixed

- The 60-minute cap for blind verification was truncated by the 10-minute cap for regular steps, so each review was killed at 10 minutes (error code VERIFY_TIMEOUT).
- When tool-argument JSON is malformed or truncated, half-written arguments are no longer executed as a tool call: it auto-corrects once, only errors if that still fails, and never leaves a tool row spinning forever.
- Token usage is now recorded per model request (previously one record per turn, and only for the last request), and the Usage page refreshes automatically while tasks are running.
- Stopping an already-finished session no longer interrupts other running sessions.
- The startup cleanup of leftover "running" tools in the production installer never actually ran (it received the wrong directory); this is now fixed.
- After you stop a run, queued messages are no longer sent automatically (you are prompted to click Send), and the "stopping" state no longer gets stuck forever.
- Opening Settings no longer leaves the sub-agent conversation panel behind; it appears only for the conversation it belongs to.
- When a turn is stopped, checklist items still marked "in progress" now show "interrupted" instead of blinking forever.

### Improved

- Usage ledger writes now retry on Windows, so a record is no longer dropped when the Usage page reads at the same time.
- Command-line audits now judge evidence level by "has source code" by default, instead of marking every dimension "not verified".

## [0.13.0] - 2026-11-11

### Added

- Settings → About & updates adds "View update details": see what changed in this version and in earlier versions without leaving the app, and longer content scrolls inside the card.
- Each version now has fixed "Added / Fixed / Improved" notes shipped with the installer; update notes must be written before a release.

### Fixed

- Session restore at startup in the installed build no longer silently fails: it previously pointed at the project root instead of the session directory, so leftover "running" tools survived restarts.
- Stopping an already-finished session no longer cancels other running sessions.

### Improved

- The verification checklist shows progress even when collapsed to one line (for example, "checklist 3/7"), remembers its collapsed state per session, and the whole card always keeps a single border.
- "Steer" now inserts the message into the conversation immediately and restarts the turn, so the text always appears in the record and the same message is never inserted twice.
- Context compaction is visible and can be stopped midway; long-running tools show elapsed time instead of looking frozen.

## [0.1.12] - 2026-11-11

### Added

- Added `npm run check:package` packaging self-check: it fails when a path exceeds 200 characters or when `.mimosa`, `.git`, or `desktop/config.json` is included in the package.

### Fixed

- Fixed upgrades getting stuck halfway with repeated "FinalCheck cannot be closed" prompts: the installer had picked up 41 editor state files with very long paths that exceeded the Windows 260-character path limit; they are now excluded, and `.mimosa` is explicitly filtered during packaging.

## [0.1.11] - 2026-11-11

### Fixed

- Fixed the repeated "FinalCheck cannot be closed" prompt during upgrades where Retry did not help: the installer now force-terminates the old version by process name and continues, and that blocking dialog is no longer compiled into the installer.

### Improved

- The installer file is now named fc-setup-<version>.exe, so downloaded copies (for example, FinalCheck-install(1).exe) are no longer mistaken for the app itself.

## [0.1.10] - 2026-11-11

### Added

- Added a packaging regression test that simulates a host treating .js as CommonJS, ensuring the English dictionary loads on any machine.

### Fixed

- Fixed the installed build failing on the first message with Named export 'EN_APP' not found: the packaged desktop/src had no package.json and its module type was undeclared; it now ships with "type": "module" declared.

## [0.1.9] - 2026-11-11

### Added

- The 11 dimensions are now truly wired into the app: audit_project supports sources (code / URL / dynamic auth / stress-test limits) and reads finalcheck.profile.json, and reports produce an 11-dimension table (verdict / evidence level / covered items).
- The CLI adds the `--profile` and `--sources` options.

### Fixed

- Declaring a URL and dynamic auth no longer counts as "complete" automatically: if no probing or stress testing actually ran this time, scoring uses the declaration only, and the report distinguishes "declared" from "measured".
- Adversarial review now has a 60-minute cap; timeouts end explicitly as VERIFY_TIMEOUT instead of hanging forever.
- Artifact preview and open now go through the same sensitive-path blocking as file tools, so config.json and ~/.ssh can no longer be registered as artifacts.
- Leftover "running" tools after a restart are marked as interrupted and can enter workflow recovery; fan-out step outputs now have a JSON array contract plus one auto-correct retry.

## [0.1.8] - 2026-11-10

### Fixed

- Fixed the crash when sending a message (TDZ).
- Workflow failures no longer fail the whole run; they degrade into gaps you can continue from.
- Fan-out targets written as a paragraph are now parsed automatically.
- Added IPC error boundaries and process-level fallbacks, so exceptions no longer take down the UI.

### Improved

- The verification card now uses the ZCode style and collapses when it exceeds 4 lines.

## [0.1.7] - 2026-11-10

### Added

- 11 dimensions × 3 levels plus an evidence matrix (code / URL / dynamic auth); reports expand by dimension, with a verification checklist and question cards.

### Fixed

- Known gap: this version's 11-dimension engine is not yet wired into the desktop app; the app still uses the old gate, and the dimension view arrives in 0.1.9.

## [0.1.6] - 2026-11-10

### Added

- Readability (Q4), static performance (Q5), and handover deep checks are wired into L2/L3; sub-agent tool results are persisted.
- Models can be switched in real time during a conversation.

### Improved

- The DSL automatically adds report nodes, and the fan-out limit is capped at 20.

## [0.1.5] - 2026-11-10

### Added

- No need to choose a workflow mode: the model first judges the task shape and picks fixed steps (DAG) or a script (DSL) itself, without asking you.
- Workflow cards show a DAG / DSL badge and a one-line plain-language summary (for example, "3 steps, run in 2 parallel layers by dependency").

### Fixed

- When the model supplies neither representation, it now returns an actionable self-correction hint instead of just "steps cannot be empty".

## [0.1.4] - 2026-11-10

### Fixed

- Fixed the stutter: when the window is covered by another window it is no longer treated as hidden, and animations and timers return to normal (measured setTimeout(100ms) improved from 283ms back to 102ms).

### Improved

- Window background throttling is off, so switching away and back no longer hitches.

## [0.1.3] - 2026-11-10

### Added

- Each workspace can create its own conversation: a "+" appears when hovering over a project row, and the top New Session follows the workspace of the current conversation.

### Improved

- Code split: App.jsx from 2685 to 1180 lines, and index.mjs from 1438 to 269 lines.
- Engineering: partial type checking in CI, session performance tests, and E2E smoke tests on real packaged artifacts.

## [0.1.2] - 2026-11-10

### Added

- Multiple workspaces can expand at the same time, each showing its own conversation list (active / archived / show more); viewing another project does not change the current project.

### Fixed

- After sending a message, archiving, renaming, or deleting, conversation counts and caches for each project refresh in sync.

## [0.1.1] - 2026-11-10

### Added

- Settings adds a dedicated "Language" section (follow system / Chinese / English), and switching takes effect immediately; in English mode the agent, workflows, and reports also output English.

## [0.1.0] - 2026-11-10

### Added

- First Windows installer; fill in one OpenAI-compatible gateway in Settings → Model settings on first launch and you are ready to go.
- One SQLite conversation database per project (WAL, tool calls stored with their run state).
- Bilingual Chinese/English UI; in English mode the agent and reports also output English.
- Adversarial review, and DAG + restricted-script workflows.

### Improved

- CI + ESLint integrated, with 663 tests.
