# Flutter workbench

The [desktop window](../../apps/desktop/windows/main.dart) and
[Web entry](../../apps/web/lib/main.dart) start the same
[Rovewire application](../../packages/ui/lib/src/app/application.dart).
Each supplies a channel, local storage and the platform operations it can
actually perform. Desktop clients use a private window connection.
Self-hosted Web clients use a same-origin event stream and API.
The [headless service](../../apps/headless/README.md) runs independently.

## Changes to the workbench

Follow the module boundaries under [the UI library](../../packages/ui/lib/src).

| Area | Responsibility |
| --- | --- |
| `app` | Startup, pane placement, focus, navigation, session header and summary |
| `core` | Channel requests, session identity, loading, receipts, history windows, drafts and storage |
| `catalog` | Device and workspace grouping, session list, filters and search |
| `composer` | Input, attachment preparation, host commands, model and permission choices |
| `timeline` | Ordered content, public reasoning summaries, tools, Markdown and reading anchors |
| `workspace` | Context, changes, directory tree and previews |
| `settings` | Appearance, connections, pairing and diagnostics |
| `design` | Tokens, agent marks, motion, scrolling and keyboard interaction |

Keep platform composition at the application entry. Add a typed capability
to the shared interface before implementing an operating-system feature.
Check the host's declared operations and the binding's current permissions.
When the service does not manage installations, offer diagnostics and a
catalog refresh. Only a managing service can offer discovery or installation.

## Client composition

The desktop and default Web entries pass the
[local Agent module](../../packages/ui/lib/local_agents.dart) to the runtime.
It supplies the setup flow, settings pages, search entries and diagnostic
state for the capabilities reported by the service. The shared entry library
must remain independent of the module.

The [controller entry](../../apps/web/lib/controller.dart) passes
`localAgents: null`. This keeps the implementation outside the compiled
application. The controller channel also filters mixed catalogs and status
events, allows pairing as a controller and limits session operations to
paired bindings. Service authorization still applies to every request.
The [source guide](../../scripts/local-agents/README.md#building-a-controller-for-paired-sessions)
covers both build commands.

## Layout and navigation

Use the available pane size when deciding whether a tool docks or floats.
Keep the conversation and the selected workspace stable during a resize.
Closing the left pane must preserve the selection and the state of the
right pane. Preserve editor focus, text selection, pending files and scroll
position when the available width changes.

The desktop caption and navigation share one continuous surface (L1).
Round the upper-left corner of the canvas (L0) where they meet. Keep the
outer window edges and single-pane layouts square. Restore appearance before
the first frame, and read the current theme inside open routes and menus.

Use shared surface, typography, icon and motion tokens. Check both themes,
high contrast, keyboard focus, touch targets and reduced motion. A transition
must work in both directions, including reversal during movement. The
compact layout must keep controls visible with a keyboard or enlarged text.

## Data and rendering

The [service contract](workbench-client-r3.md) defines the shared request
and event boundary. A change event tells the active binding to refresh.
Only apply a response to the matching installation, binding and session.
The service validates ordered live frames before publishing a new cut.
Never join text across attempts or substitute a partial reply for committed
history. Preserve tool order and explicit disclosure flags. An unavailable
argument or output must remain unavailable.

During text-only updates the transcript still observes the session while
the title, editor and summary listen for control changes. Include a regression
test if new state can affect both pathways. Use the stable row identity and
view when restoring history. A user reading older turns retains their position
as new output arrives. Keep per-conversation drafts in the current client's
storage. Treat a restored pointer as a request to recheck access.

## Pending work and recovery

Keep the original request ID through reconnects. Resolve uncertain writes
through the receipt before offering a new attempt. A successful receipt may
precede the committed message. Match the corresponding user echo without
coalescing repeated prompts. Narrow the view or stop the action if grants
change. Expose a completed or failed turn only when the host supplies its
outcome. A user cancellation is distinct from a provider failure.

## Adding a context section

Start with [context.dart](../../packages/ui/lib/src/workspace/context.dart)
and [session_summary.dart](../../packages/ui/lib/src/app/session_summary.dart).
Keep summary and workspace navigation independent. Derive availability from
the active session, cancel stale reads and clear private results after revocation.

## Adding a right-panel tool

Extend [the panel](../../packages/ui/lib/src/workspace/panel.dart) and its
typed data source. Preserve the current tab while resizing or changing pane
visibility. Test empty data, access loss, late replies, keyboard use and
narrow layouts with a draft open.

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

Declare a discoverable page in [pages.dart](../../packages/ui/lib/src/settings/pages.dart).
Validate persisted values before applying them. Expose unavailable operations
only when there is useful recovery guidance. Keep platform choices behind the
capability interface and verify restoration in a fresh process.

## Verification

Run the shared Flutter tests and both application checks in the
[contributor guide](../../CONTRIBUTING.md). For the standalone Web build,
follow the [source guide](../../scripts/local-agents/README.md). Its
[route list](../../scripts/local-agents/flutter-site.mjs) contains only
release resources. Check the loaded fonts, renderer, event stream and
catalog with an isolated Chromium profile.

~~~sh
node scripts/local-agents/verify-web.mjs "$CHROMIUM" "$PRINTED_URL"
~~~

Include a 390-pixel layout, an intermediate width and a wide desktop in
visual checks. Verify input methods, attachments, scroll anchors, read-only
access, switching devices, reconnection and cancellation. Use release
builds and record frame timings separately from screenshot capture.

To check the modules included by the Web compiler, build both targets with
source maps in the same checkout. The local server excludes maps from its
public file list.

~~~sh
(
  cd apps/web
  flutter pub get --enforce-lockfile
  flutter build web --release --no-pub --no-web-resources-cdn --source-maps
  flutter build web --release --no-pub --no-web-resources-cdn --source-maps --target=lib/controller.dart --output=build/controller
)
ROVEWIRE_TEST_WEB_ROOT="$PWD/apps/web/build/web" \
ROVEWIRE_TEST_CONTROLLER_ROOT="$PWD/apps/web/build/controller" \
node --test scripts/local-agents/flutter-site.test.mjs
~~~
