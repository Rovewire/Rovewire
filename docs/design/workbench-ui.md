# Workbench UI

The web and desktop entry points share the ES modules and CSS in
[`packages/ui`](../../packages/ui). The [web entry](../../apps/web/app.js)
connects the views to the local service, session recovery, event stream and
file picker. A view receives the store and callbacks. Only the transport
constructs service requests. A host name or icon never grants an operation.

## Layout and navigation

`workbench-layout.js` computes pane sizes from the available container width,
the user's preferred widths and the useful content in the active session.
It clamps those widths for the current window. Only a user resize changes
the stored preference. Keep the left list, conversation, context and settings
roots mounted across layout changes. The composition field, pending forms and
scroll anchors belong to these views.

Workspace view groups single-line sessions by device and workspace. Append
the device name to a remote group, including when its folder has the same
name as a local folder. Recent view uses two lines per row. Put the agent
icon on the left, the title above the device and workspace, and the activity
time and action indicators on the right. Opening a conversation, fetching a
page and reconnecting a device must not reorder it as a new turn. Dim an
offline device and retain the location of the active conversation in the
header. The device filter applies to both views.

Use the same sidebar width in both views. Scale the default with window
width and text size. If an automatic summary would squeeze that width,
leave the summary closed. An explicit resize remains the user's preference.

`workbench.js` coordinates the current screen. `workbench-navigation.js`
pairs a screen description with a browser history entry. A compact view can
enter the same screen that appears beside the conversation on a wider
display. Resizing does not create a new history entry. An open picker,
dialog or setup step consumes Back before the containing page does. A
cross-session navigation resolves the session link through the authorized
catalog. History state alone cannot restore read or write access. A compact
list can have a different session URL from the chat above it. On Back,
restore the list once that link resolves unless the user has already moved
on. Opening a fresh session link still takes the user to the conversation.

Use `inert` for a covered pane and `hidden` for a completed exit. Transfer
focus to a visible control without changing the reading position. Include
native scroll surfaces in the touch tests, especially horizontally scrollable
code, tables and diffs inside a vertically scrollable page.

## Data and rendering

| Change | Entry points | Behavior to preserve |
| --- | --- | --- |
| Grouping or search | `sidebar-model.js`, `sidebar-list.js`, `sidebar-view.js`, `catalog-pages.js` | Group by stable workspace and installation identity. Search the loaded pages, offer the next page when available, and retain a keyboard target when rows are recycled. |
| Session actions | `session-actions.js`, `execution-mode.js`, `interaction-view.js` | Derive operations from the current snapshot and allowed scope. Revalidate the session and request revision when submitting. Do not replay a write on reconnect. |
| Conversation events | `timeline-model.js`, `timeline-view.js`, `markdown.js` | Preserve the order of formal replies. Group related tool events, keep their cursors reachable and create detailed output only on expansion. |
| Attachments and input | `attachments.js`, `composer-field.js`, `composer-candidates.js` | Preserve the input node during live updates, honor composition and retire a stale suggestion or resource read on scope change. |
| File changes | `change-reader.js` | Resolve the selected index against a current summary. Check supplied identities and revision before displaying a diff. Ask for a new selection if the file changed. |

A stream notification invalidates the active snapshot. `session-refresh.js`
allows one read at a time and keeps a trailing refresh for events received
during that read. A generation check rejects older data. Only live text
takes the narrow rendering path. A changed history, control, access scope or
interaction must also update dependent views. Treat rows reused by history
reconciliation as immutable. Context indexing relies on their identity.

A saved session may still be unnamed. The header, sidebar and search use the
same bound catalog row. An unchanged snapshot can repeat the name recorded
at open, while a changed name on that binding supersedes older page reads.
At the end of a turn and on returning to the app, `catalog-pages.js` checks
the active installation's first page. If a full refresh is still reading other
hosts, these events request one follow-up check after publication for the
same active session. The check retains the loaded depth, activity order and
cursors. A session outside that page can also receive a new name
through a live snapshot or a refreshed directory. Never derive titles from
the first message or match on a file handle across installations.

The transcript measures pages of turns, keeps placeholders for unmounted
history, and distinguishes following the output from reading earlier text.
A live Markdown append reconsiders the unfinished block and its predecessor.
Preserve literal text, copy behavior, selection and horizontal scrolling when
changing how large paragraphs or fenced blocks are split.

## Pending work and recovery

An open can be acknowledged before its first history read completes.
`session-recovery.js` checks the authorized catalog for the original
binding and reads its snapshot. Keep the original bind request ID for
an explicit retry on the same selection. Recheck the installation,
workspace, catalog entry and mode. A new selection gets a new ID.
Never replay creation or a fork automatically.

An explicit stale snapshot response for an inactive binding triggers one
catalog refresh. Leave the next open to the user. After this or a local
cache eviction, match the service instance, installation, workspace and
native session before recovering unsent text. Confirm the new binding is
editable and check for another tab's changes before moving the text.
On browser Back or Forward, use the evicted session's own draft reference.
The previously visible page can belong to an unrelated conversation.
Keep file grants, pending requests and earlier decisions on the original
binding.

Keep observed model, mode and permission values separate from the optional
`pendingSettings` in a session snapshot. Only a provider and model ID together
identify a reasoning target. When a host defers a model change, recheck the
binding, scope, head, catalog and acknowledged target before sending a
requested reasoning level. A generic acknowledgement alone cannot authorize
the follow-up operation. Derive the pending label anew from each snapshot.

A start receipt can precede the user's history row. `accepted-message.js`
keeps a display copy in tab session storage when available. It retains up to
eight entries, one per binding, with a 30-minute validity window. A copy
contains text and matching metadata, including attachment kinds. It cannot
restore file access or send a message. Validate instance, workspace, host,
binding and profile on restore. Drop copies that have a matching echo, have
expired or have lost access. Keep rejected text separate from a newer draft
and its attachments.

`message-recovery.js` tracks uncertain sends and host commands by their
original request IDs. An identical prompt in history does not establish
delivery. Keep pending commands separate from prompt echoes. Restrict
recovery to reads and preserve newer drafts and attachments. For refused
messages that would overwrite a newer draft, or sends with no conclusive
result, retain up to three read-only originals per binding in memory.
They survive the next send, never enter its payload and disappear on
removal, eviction, reload or loss of the original authority.

The reply area keeps question controls mounted across streaming updates.
`interaction-options.js` includes a custom answer alongside selected IDs
only for multi-select questions. Clicking the editor selects the custom
row. For keyboard input, wait for committed text before replacing an
existing selection. Canceling an input method composition preserves the
selection and the prior draft. A single permission rule needs an explicit,
reversible choice. When a request replaces a focused form, move focus
to its status or the next form without activating a text field.

`session-actions.js` keeps uncertain
responses in page memory with the original form disabled. It performs a
bounded series of read-only checks for the original request. A missing
receipt alone cannot establish failure. Require the same interaction
revision and current grant before allowing another submission.
`session-readback.js` obtains missing details without taking control of a
request. Claiming a request requires an explicit action. Never persist the
answers or resend them on a timer. On reload read the host's current state.

## Adding a context section

1. Check the host [operation table](../schemas/host-session-r3/operations.json)
   and [records](../schemas/host-session-r3/types.json). Project only fields
   present in the authorized session. For example, the plan section requires
   a nonempty list of valid steps with recognized states.
2. Register a stable ID and a projection in `summaryModules` in
   `context-view.js`. Use `contextModules` or `fileModules` for the corresponding
   detail views. The projection receives `session`, `store` and a lazy history
   `index`. Return a title and items. Empty sections disappear. Only task
   data or a plan warrants automatic opening. Keep `hasContext` independent
   of transcript length. Ordinary tool calls stay in the transcript.
3. Use a local navigation target such as a message cursor, a change sequence
   and file index, or a dock control. Check the target against the active
   session again after closing an overlay. Host text is never an executable
   action. Add missing-data, revoked-access and late-response tests.

`background-tasks.js` reads `agent.list` and `job.list` only when the
current binding explicitly enables the respective operation. The client
does not add either grant. Keep missing or unavailable results distinct
from an empty list. A resident child does not imply a running task.

## Adding a right-panel tool

Register a provider in the `providers` passed to `createWorkbench`. See
[`workspaceFilesProvider`](../../packages/ui/workspace-view.js) for an example.
The panel shares one tab strip and one selected resource across split and
full-page layouts. While it occupies the right edge, the summary can float
over the conversation. When no provider is available the panel closes.

1. Give the provider a stable `id`, `label` and `icon(size)`. Its synchronous
   `resolve(store)` returns an authorized scope or nothing. Change `scope.key`
   whenever replacing the instance, binding, workspace or grant must retire
   all tabs. Discovery runs during rendering. Keep it free of network reads.
2. Return a tab label, optional title and icon from `describe(resource)`.
   Use a stable resource key and reserve `null` for a picker. Provide
   `tabDetails(resources)` to distinguish resources that share a label.
   Return short hints in the same order, using only the open resource keys.
   The tab strip drops these hints when just one matching tab remains. From
   `create(scope, { open, invalidate })` return a view with an `element`,
   `select(resource, state)` and `destroy()`. Call `open(resource)` to reuse
   or create a tab. Call `invalidate()` on loss of access. To offer a fresh
   read after discarding all resources, pass a user-facing explanation to
   `invalidate(message)`. This leaves a retry action in the empty picker
   while the provider is still available. Keep mutable view state in
   memory and clear it on destruction.
3. Implement `suspend()` for pending work. Abort reads while covered or
   disconnected and resume only on a current selection. Optional `back()`,
   `gesturePage()` and `focusSearch()` integrate a nested view with navigation.
   Test provider removal, late responses, keyboard access and resizing with
   a draft in the conversation.

### Local workspace reads

The local service advertises `canBrowseFiles` on eligible catalog mounts.
The file tool uses the active subscription and sends `sessionId`, `hostRef`
and `workspaceId` to `POST /api/sessions/:key/workspace` with one operation.
The service resolves the root from the live binding and applied grant.
The browser supplies no absolute path. This route has no Agent operation.

| Operation | Additional fields | Result |
| --- | --- | --- |
| `list` | Relative `path`, empty at the root, optional `cursor` | `entries`, optional `next` and `partial` |
| `search` | `query` for a path or name | Relative `entries` and optional `partial` |
| `preview` | Relative file `path` | `kind`, `path`, `size`, and content only for supported text or images |

Recheck the client, binding, installation and directory identity during
reads and before releasing results. On Windows, the first listing of a WSL
directory can change its reported creation time. For legacy WSL records
with a zero device number, compare the distribution, device, file ID and
case-sensitive Linux path. This comparison only applies to filesystem
observations. The current grant must still match the applied grant exactly.

Directory pages contain at most 100
entries. Treat `next` as opaque. If a change to the directory invalidates
the prefix already listed, `stale_cursor` restarts that directory at the
first page. Listing and search have traversal and time budgets. Preserve
partial-result notices and limit timeout feedback to the affected read.
Files above 2 MiB return a size notice. Text is
limited to a 128 KiB UTF-8 prefix. Only complete, bounded Markdown can use
the formatted view. Treat HTML and SVG as text and constrain image decoding
to supported static raster formats. Sensitive-name and content filters
supplement the directory grant and cannot guarantee secret detection.

Source wraps by default in the single-pane layout. A user's explicit
choice belongs to that file tab. Keep separate scroll offsets for formatted
Markdown, wrapped text and numbered source. On touch screens, panning wide
source back to its left edge must finish before a new swipe can go back to
the tree. Wrapped text and the line number gutter support that gesture.

Keep the filename extension visible when the preview path is longer than
the toolbar. Users can pan the path or focus it and use the arrow keys.
Preserve the relative path in document order for copying, and isolate
each segment when rendering names that mix writing directions.

## Adding a setting

`createQuickSettings` owns the entire sidebar footer and its anchored menu.
The primary button opens settings directly and the chevron opens shortcuts.
Device information belongs in General under connection diagnostics. Keep
the footer available for account actions when an identity source exists.
Never infer an identity from the operating system, installation or host.

Create a page with `createSettingsPage` in `settings-page.js`. Give the page
a stable ID, category, icon, title and description. Call
`page.section(name).row(key, label, note, control, keywords)` for each item.
Navigation and search share these rows. Label the actual field and expose
validation feedback next to it. A page's optional `sync(store)` updates values
and availability while keeping controls mounted. Register the factory in
`settings-view.js` alongside the other pages. Hide unavailable functionality
from both navigation and search.

The document head loads `theme.js` as the `workbench-theme` module before
the main application runs. Keep this entry free of imports so the first
paint can use the chosen background even when the OS uses the opposite
color scheme. The store reads the mode from the same module instance.

`theme.js` validates versioned appearance files, resolves system preferences,
checks text contrast and sets semantic CSS variables. Keep imported values
within the supported choices. A saved theme contains only mode and appearance
preferences. Adding an option requires considering existing versioned files
and local preferences. Use shared duration variables and `motionTiming` for
the same behavior in CSS and scripted motion.

## Verification

Add new shared modules or styles to the explicit
[static asset list](../../apps/desktop/shared/service/web-assets.mjs).
Test fixtures and private data must never be added to this list. Run the
shared view and asset tests from the repository root.

```sh
node --test --test-concurrency=1 packages/ui/*.test.mjs scripts/local-agents/web-assets.test.mjs apps/desktop/shared/service/workspace-*.test.mjs
```

Use an isolated browser profile for interactive verification. Check the
same conversation before and after a resize, with a draft, a pending request,
a scrolled history and an open detail. Include a late response after switching
sessions. Validate a real service and a touch keyboard separately from
simulated HTTP, event-stream and viewport tests.
