# web

The site you open: chats, the sidebar, settings, model and GitHub sign-in. It is `node server/index.js` from the pi-ez-web image (the image's default command), listening on port 3141.

Web runs no conversations itself. Every project lives in a worker, plain chats live in one more worker named `chats`, and web only proxies to them; an id no worker owns answers 404. `PI_WEB_WORKSPACED_URL=local` runs workspaced inside web with the local provider: workers are child processes under `PI_WEB_HOME/workspaces` (or `WORKSPACED_ROOT`), share web's `HOME`, and skip `PI_WEB_PRESTART_COMMAND` because web already ran it. That is the one-container setup (`npm start` and `compose.yaml` default to it). With a URL, web talks to a separate workspaced. Only mock mode and tests leave it unset, which serves everything in-process.

Web creates the chats worker with the first chat. Chats that web ran itself before workers are copied into it once, on the first state poll after start: chat folders, Pi session files, the list of closed chats and their pi-sync records. Web keeps its copies but does not list them; they appear once the copy reaches the chats worker (marker: `chats-moved.json` in `PI_WEB_HOME`; a failed copy retries every minute).

## Configure

| Variable | Default | Purpose |
| --- | --- | --- |
| `PI_WEB_HOME` | `~/.pi-web-ui` | App state: `config.json`, chat bindings, the GitHub login, the snapshot cache of worker projects |
| `PI_CODING_AGENT_DIR` | `~/.pi/agent` | Pi's directory: model logins (`auth.json`) and sessions |
| `HOME`, `XDG_*_HOME` | | Keep on the persistent volume so tools and caches survive restarts |
| `PI_WEB_WORKSPACED_URL` | `local` with `npm start` and Compose | `local` (built-in workspaced, workers as child processes) or the base URL of a separate workspaced. Unset only in mock mode and tests |
| `PI_WEB_WORKSPACED_TOKEN` / `WORKSPACED_TOKEN` | unset | Bearer token for a separate workspaced. Must match workspaced's token |
| `PI_WEB_MODEL_AUTH_REFRESH` | `1` (on) | Set to `0`/`false`/`off` when `workspaced` owns OAuth refresh (`WORKSPACED_OWN_OAUTH=1`) |
| `WORKSPACED_MAX_AWAKE`, `WORKSPACED_IDLE_MINUTES`, `WORKSPACED_ROOT` | 3, 0, `PI_WEB_HOME/workspaces` | With `local`: as for [workspaced](workspaced.md) |
| `PI_WEB_GITHUB_CLIENT_ID` / `PI_WEB_GITHUB_TOKEN` | unset | GitHub sign-in (public OAuth client ID) or a fixed token. See [Configuration](configuration.md) |
| `PI_WEB_PRESTART_COMMAND` | unset | Shell run before start, e.g. fetching dotfiles or seeding `config.json` (120 s limit) |
| `PI_SYNC_SERVER_URL` | unset | Optional [pi-sync](https://github.com/bry-guy/pi-sync) server |
| `PI_WEB_PRIME_RUNNER_URL` | unset | Optional [prime-runner](https://github.com/bry-guy/prime-runner) service URL for the Primes panel |
| `PI_WEB_SWITCHBOARD_URL` | unset | Optional Switchboard relay; its `/healthz` is shown in Settings → Diagnostics |
| `PI_WEB_MEM_BIN` | `mem` | The [mem](https://github.com/bry-guy/mem) CLI. The mem view shows only when it is installed on the web server |
| `PI_WEB_PRIME_RUNNER_TOKEN` / `PRIME_RUNNER_TOKEN` | unset | Bearer token forwarded to `prime-runner` when set |

Everything else (default model, Pi profile and packages, repository source) is in **Settings** or [`config.json`](configuration.md).

## Chat header

A project conversation's title block (title, then branch, commit, Git state and sync state as plain text) is one target that opens the session panel (below); it gets a quiet background on hover. The sidebar and Files buttons keep their own taps. The header's left button toggles the sidebar (a panel glyph; a hamburger on a phone) and the right button toggles the file tree (a `</>` code glyph). The sidebar's footer row is the settings button.

Async results (fetch, pull, a hook finishing) are announced as a short toast at the bottom of the screen, and disappear after a few seconds.

Visual tokens live at the top of `public/app.css`: radius (`--radius-sm` … `--radius-pill`), space (`--space-1` … `--space-6`), type (`--text-xs` … `--text-xl`) and one motion duration (`--duration`, 150 ms). New components use them rather than literal values. Buttons: `.btn-primary` (one per view), `.btn-secondary`, `.btn-caution` (destructive; always confirms), `.btn-ghost`.

The header's second line shows the project's Git context (branch · commit · clean, dirty or unknown, with ↑ahead and ↓behind) and, on the same line, the conversation's sync state as one label, in the same words as the session rows of a pi project's menu:

- `synced`: the copy here ends in the same entry as the sync server's copy.
- `not uploaded yet`: the copy here holds entries the sync server does not have.
- `on <device> · <when>`: another device is running it, or the sync server's copy holds entries this one lacks. This comes first: a copy detached here reads this too when the conversation went on elsewhere.
- `not synced`: not on the sync server, or detached here with nothing newer on the sync server. A copy is detached when its file carries pi-sync's `pi-sync-link` marker and pi-sync holds no ready binding for it in `sync-bindings.json`: with a binding it syncs every turn whatever the marker says, and a cleared marker without one is an attach that did not finish.
- `sync: <status>`: anything else pi-sync reports while the session runs (`sync: working`, `sync: offline`, `sync: reconnected`), as written.
- no label: no sync server is set, it did not answer, or the worker holding the copy is asleep or has not answered for a minute. A label is only shown on evidence.

While a session runs here, the label is what its pi-sync extension last reported (only `up to date` reads `synced`); the server keeps that per session and sends it again with the transcript, so a page loaded later shows it. Otherwise the worker that holds the session file compares it with the sync server's list of conversations: by head entry, never by time. It reads that list in the background, at most every 30 seconds, and drops it after a minute or when the sync server does not answer. Web waits 400 ms for a worker's state; past that it shows what the worker answered last, lets the request finish (one per worker, at most 10 seconds) and uses that answer on the next poll. It passes sync words on while the reading behind them is under a minute old: the answer's age plus the age the sync server's list already had on the worker (`syncAge` in the worker's state). The snapshots it keeps on disk for sleeping workers never hold them. Chats, open and closed, are read the same way. The device named is the lease holder, else the newest other device the sync server has seen, never the worker itself. On a phone the line stays one line and ends in an ellipsis.

## Chat activity

While a turn runs, the chat shows a small dot spinner (a 2×3 grid of dots, every one of which lights in turn) and one live line: pi-summarize's working message, else pi's default `Working…`. Tool calls and thinking are not shown inline. When the turn ends, a quiet row reads `Worked 42s · 6 steps ›`. Tapping it opens **Steps** in place of the chat, with a `<` back button and a `#steps=…` address, so Back returns to the chat at the same scroll position. Steps lists pi-summarize summaries, each expandable to the thinking and tool calls behind it; a turn without summaries lists its tool calls and thinking in order. Thinking is kept with the message, so it is available after a reload.

While a reply streams, the chat follows it only if you are at the bottom. Scroll up and it stops following, so you can read earlier messages while the reply grows off screen; scroll back to the bottom (or send a message) to follow again.

Replies are shown word by word at an even pace, however unevenly the text arrives. When you come back to the app, what you missed plays from where you left off: the rest of the reply, then a queued message being delivered, then its answer. The chat stops scrolling once your old place reaches the top; the rest is already there below, and the arrow goes to the end. If you had scrolled up, nothing moves. With the system's Reduce Motion setting on, text appears as it arrives.

After a deploy, coming back to the app loads the new version. If that would lose something (unsent text or images, a message still sending, an open dialog, file or settings page), or the deploy lands while you are using the app, a banner offers **Reload** instead.

Each finished turn has one copy button, under its last reply, and your own messages have one too: with a mouse it appears on hover, on a phone it is always shown under replies and appears when you tap your own message. It copies that message's text (markdown for replies) and shows a check for a moment. Earlier replies in the same turn (notes between tool calls) have no copy button and sit closer together; when there are several, **Copy all N** next to the button copies every reply in the turn, separated by blank lines.

Untitled chats are named by their first prompt. A chat or project session that was never prompted or named, and is not open, is left out of the sidebar; its file is kept.

The `+` on a project's sidebar row (always shown; **New project** at the top of the list adds one), or `/new` in a project session, opens a new session right away on the project's main checkout, with no dialog. It is not listed in the sidebar until you send its first prompt, so an abandoned new session leaves nothing behind. Main is then fetched and fast-forwarded in the background; that is skipped, and logged in History, when main is dirty, has diverged, another Git operation is running, or a session on main is mid-reply. Use **Switch…** in the session panel to move the session to another branch. If the checkout has been moved off main (by hand, or by an agent working there) and another session is using it, it is left where it is: the new session starts on that branch and a notice says so. Nothing switches the checkout in the background.

A conversation has no lifecycle here: it is never ended, and the sidebar is only the list of conversations that are open. **Closing** a session or chat (the sidebar's `×`, or **Close** in the session panel) stops a running reply, unloads it on this server and takes it and its forks off the sidebar. Unloading shuts the session's extensions down, so pi-sync uploads what is left, releases its lease and stops polling. Nothing is written into the conversation: it stays shared, other devices carry on with it, and Git is not touched. The server keeps the list of closed conversations (`closed.json`), so every browser shows the same sidebar. A close waits up to 5 seconds for that shutdown; a slower one goes on (30 seconds at most) and the session is disposed only when it is over, and a message or an open for the same conversation in that time waits for it rather than loading a second instance. A conversation with queued messages (steering or follow-ups waiting behind a turn) is not closed: they exist only in the loaded session, so the close is refused (`409 session_queued`) until they are sent or cleared. **Close idle sessions** skips such a session, and removing its project is refused the same way.

After a close, a toast offers **Undo** for a few seconds. Closed project sessions are listed under **Not open** in the Project menu, newest first, each with its age and its sync words (one another device has continued since reads `on <device> · <when>`). Opening one puts it and its forks back on the sidebar; it opens like any other conversation, and pi-sync catches it up when it loads. The list holds the newest 20. An older closed conversation that the sync server has is listed with the project's other synced conversations (**Sessions**, or **From other devices**) and opens from there in its own copy; one that was never shared and is past the 20 is not listed.

Builds before this one ended a session with `/sync detach`, which leaves a detached copy (as defined under the sync label above). A detached copy is attached (`/sync attach`) whenever it is loaded for use, if the sync server lists the conversation: when it is opened from **Not open**, and when one already on the sidebar is selected or sent a message. What this copy added is uploaded, and a newer server copy replaces it (turns only this copy has are kept as a separate conversation). The attach counts only if pi-sync then holds a ready binding for the session. If the sync server does not answer, the attach fails, or no binding appears, the copy is unloaded again and is not used: a closed conversation stays closed and the menu says why, and one on the sidebar shows the reason when it is selected and refuses messages (`409 sync_detached`), so nobody types into the stale copy. A message that arrives while the attach is under way waits for it. A detached copy the sync server does not list loads as the local conversation it is, and reads `not synced`. If the closed session was the last one on a worktree that is clean and fully merged into main, a second toast offers **Delete branch…**, which opens the usual delete confirmation.

## Files

**Files** (the header's `</>` button) lists the project's tree beside the chat; on a phone it covers the whole screen, and its `>` closes it. Folders come first; among folders and among files, dot-names (`.github`, `.env`) come first. **Settings → Appearance → Show hidden files** (on by default, stored in this browser) hides every name that starts with a dot. Tapping a file replaces the chat pane with the file and a `<` that returns to the chat at the same scroll position; browser Back does the same (the address becomes `#file/<path>`). On a phone the file fills the screen and the tree is hidden until you return. Escape also returns to the chat.

The viewer follows the theme: a light code palette in light mode, a dark one in dark mode. Highlighting is server-side (highlight.js, including Dockerfiles). A file with changes against the diff target opens as its diff: added and removed lines keep their green and red backgrounds, and the code on every line is highlighted (removed lines from the base version, the rest from the working file).

## Session panel

Tap the chat header to open the session panel; it is a modal with a `×` (full screen on a phone). It has three sections:

- **Session**: **Fork…** and **Setup**, each with a line saying what it does, plus any other project hooks. **Close** takes this session off the sidebar. **Fork…** opens a step asking for a name and a branch; left empty, the name is the session's name plus the first free `(fork)`, `(fork 2)`, … among the project's sessions, and the branch is derived from that name (made unique). The copy gets its own worktree and opens; this session stays where it is. **Setup** runs the project's setup script (for example `npm ci`) in this worktree. Sync facts appear here when the conversation is shared.
- **Git**: branch, commit, workspace and status, then **Fetch**, **Pull**, **Push** and **Switch…** on the right, and **Delete branch** (caution, asks first) and **Merge to main** (primary, asks first) for a non-primary branch. **Switch…** opens a step listing the branches (the current one is marked) and a field for a new branch; choosing one moves this session onto it.
- **History**: what ran in this workspace, newest first: setup and other hooks, fetches, pulls, pushes, merges, forks and switches, each with its time, status and output (tap an entry to expand it). An operation still running is listed at the top until it finishes; results are also announced as a toast. A switch or merge is logged both where the session was and where it lands, a fork in both the source and the copy. The log is append-only JSON lines in the app state dir, one file per workspace path, capped at 16 KB of output per entry. Removing the state dir removes the log. It records operations run by the process that serves the request.

Steps show a `<` that returns to the panel's main screen. `Esc` closes the topmost modal (a step goes back first; a confirmation that is mid-request stays). The panel keeps its frame while its contents update, so it does not flash or re-animate.

### Project menu

Clicking a project's sidebar row opens the Project menu. The row shows only the name and session count; the worker's state is in the menu's worker card. The menu has:

- **New session** and **Close idle sessions** (closes every session tree in the project with no activity for a day and nothing running).
- **Not open**: closed sessions, newest first, with age and sync words. Tap one to preview its last messages (like a History entry); **Open** under the preview puts it back on the sidebar.
- **From other devices**: conversations shared for this repository. Tap one to preview it (read from the sync server, without taking it over); **Open** under the preview adds it as a new session.
- **Worker**, for a project with one: the same facts and actions as **Settings → Workers**.
- **Remove project…**: for a worker-backed project, deletes its worker (its disk is kept unless *Also delete its disk* is ticked); for a local project, ends its sessions and removes it from the list. The checkout is kept either way, and adding the repository again picks it back up.

## Models in remote chats

In a chat running on another machine, the model picker lists that machine's models: its scoped models (`enabledModels`) if it has any, otherwise every model it is signed in to. pi-web's own provider logins don't affect the list. If the machine's pi-sync is too old to list them, the picker says so and shows pi-web's own models.

## Signing in on another machine

A machine's **⋯** menu has a **Sign-ins** tab. It shows whether that machine's `agy` is signed in to Google, and signs it in from here: open the link, approve, paste the code back. The machine keeps the login; pi-web only passes the link and the code along. It runs through a live pi session on that machine, so one must be open. A pi session already using Antigravity may need `/reload` afterwards.

## Questions from Pi

When Pi or an extension asks something (`ask_user_question`, a confirmation, a value to type), it appears as a card above the composer, not a modal: the rest of the app stays usable. Options are buttons with their descriptions and multi-select questions are checkboxes (ticks are kept per question). Anything typed (*Type something.*, a value, extra text for a multi-select) goes in the message box, whose send button reads **Answer** while the question waits, so the draft is kept per conversation like any other. A question belongs to its conversation: switch away and it waits there. It goes away once answered, dismissed (`×` or `Esc`), timed out, or when the turn that asked ends.

## Dictation

On Safari and the iPhone or iPad home-screen app, the message box has a microphone. It uses Apple's speech recognition, so dictation must be on in the device's keyboard settings. Words appear at the cursor as you speak; tap again to stop, or just send. Other browsers send speech to their own cloud service, so they get no microphone.

## The sidebar

A switch at the top shows **Projects**, **Machines** or **Chats**; a dot on one that isn't shown means something there is waiting for you. Search looks through all of them.

- **Projects** and **Machines** are two views of the same open sessions. The view you used last is remembered.
- **Projects** groups them by what they are about. Primes come first: a prime is a project that is always listed, with its sessions and what its runner is doing now. Other projects with nothing open are left out, and sessions in no project are under **Standalone**. The bar left of a session is coloured for the machine it runs on.
- **Machines** groups them by where they run. Connected machines are listed even when idle, and a session's bar is coloured for its project. **cluster** is the homelab Kubernetes cluster, where workspaced runs primes and most workers.
- **Workers** ends both views while a role's worker is awake, and is gone otherwise. Each opens its latest run; the title bar's **⋯** menu there has its access and **Stop worker**. Its runs are listed under their project, awake or asleep. Workers that `writ` runs locally on a machine do not report to pi-web, so they are not listed. Start a role from **New**.
- The chips at the bottom are the key to those colours, and scroll sideways. In **Projects** they are machines: one opens that machine's history, sign-ins and new session, and **cluster** opens **Settings → Workers**. In **Machines** they are projects, those with something open first: one opens its closed sessions and **New session**. A name keeps its colour; after eight projects (four machines) the colours start again as a split bar. A faded bar is an offline machine.
- A category's name opens the category: a project's closed sessions and **New session** (and a prime's runs and memory), a machine's history and sign-ins, or **Settings → Workers** for the cluster. The chips open the same for the other view.
- **Collapse**, under the chips, shows the sessions of one category at a time, starting with the current session's. A tap on another shows that one instead, and a second tap opens it. The names keep their status dots. **Show all** undoes it; the choice is remembered.
- The dot by a session's name is its status: working, waiting for you, or unread. A finished reply stays unread until you open that session, or touch it when it is already on screen: reopening the app or coming back to it does not clear the dot. It is kept per browser.
- Finishing a turn never closes a session or moves it to history; only closing or exiting it does. Its **⋯** menu in the title bar closes it. A mouse also gets a close button on hover; on a phone, swipe the row left.
- The sidebar lists only what is open. **History**, the clock next to **New**, has the rest: closed sessions (chats and machine history), all projects (including ones with nothing open) with their closed sessions, all machines, each role's runs and access, and each prime's past runs and memory. Opening a closed run of a sleeping role wakes its worker.

On a phone, drag from the left edge to pull the sidebar out. Switching conversations there adds no Back step, so Back only closes what is on top (a file, steps, settings). On a desktop, Back and Forward move between conversations.

**New** starts everything: say what you want, choose **Just a chat**, a project, or **Machine**, then where it runs. Only machines that can start sessions in that project, and the project's roles, are offered. Each project remembers its last choice. Footer links inside **New** add a project or open machine sync setup.

Assistant replies rewrite local `file://` and home/tmp paths to clickable session file links; Open/Download attachment cards appear only when a link explicitly opts in with `?attach` or `?download`.

## Notifications

**Settings → Notifications** signs this device up for push notifications. On an iPhone or iPad, first add pi-web to the Home Screen (Share → Add to Home Screen) and turn them on from there. Each device chooses what it hears about:

- **Questions**: any session that is waiting for your answer.
- **My messages** (the default): also when a turn you started from pi-web finishes.
- **Everything**: also every other finished turn, including on your machines.

A device is not notified while pi-web is on its screen. Tapping a notification opens the session. The text carries the session's name, project, machine and question; it is encrypted for the device, so Apple or Google only relays it. Primes' approval requests are not included.

The server makes its signing keys the first time a device signs up and keeps them with the device list in `$PI_WEB_HOME/push.json`. Turns that finish while pi-web itself restarts are missed. pi-web needs outbound HTTPS to the browser's push service, and pushes need pi-web served over HTTPS.

## Roles

A role is granted to a project in workspaced's grants. Choose one under **New**; **Details** shows what it may reach. Starting a run creates or wakes the role's worker and opens the run as a normal session in its project. It uses the same worker as `writ run --remote`, so runs started there are listed too. The model list comes from the worker once it has been awake, and from pi-web's Claude models before that. Browsing never starts or wakes a worker.

**Stop worker** puts it to sleep and keeps its runs. **Reset** deletes the worker with its files and runs; the next run starts a clean one. Permissions can't be changed here: that stays with `writ grant` and its review.

## Settings

**Settings** lists its categories on the left (on a phone, first): Providers, Usage, Pi, Workers, Sync, Repositories, Defaults, Notifications, Appearance. Each category has its own address (`#settings/workers`, `#settings/pi`, …), so reloading or using Back returns to it. `<` returns to the chat, and on a phone `<` on a category returns to the list. Settings has one header: while it is open the chat header steps aside, so there is a single `<` and a single title. Pi shows what loaded (Extensions and Skills each open a list), any load errors, the dotfiles profile, then the build and server logs.

- **Pi**: the chats worker's dotfiles profile, extra packages to load, and local extension paths (advanced), with what Pi loaded and any problems. **Save & reload** fetches the profile, installs missing packages, updates the installed ones, and reloads idle chats. A worker also updates its packages each time it starts, so restarting a worker is how it gets a newly released extension. It is refused while a chat is running; stop it first. Project workers keep their own setup; reload them from **Workers**.
- **Workers** (needs workspaced; otherwise the page says workers are not enabled): every worker, including `chats` (plain chats, no repository, and no **Delete**). Each worker's state (asleep, starting, awake, busy), keep-awake, last use, resource requests and limits, live usage (`n/a` when workspaced reports none), and its grant: name, service account, namespace, egress, runtime class, and environment variable names (never values). **Reload** re-reads one worker's profile and extensions; **Reload all awake workers** does every awake worker and lists each result. **Restart** starts a fresh pod and reruns startup; the disk is kept. **Stop** puts it to sleep now (disk kept, it wakes on use). **Reset** wipes the worker's disk and needs its name typed; add the project again afterwards. **Delete** deletes the worker, so its project and sessions leave the list; its disk is kept (adding the repository again picks it back up) unless you tick **Also delete its disk**. A busy or asleep worker refuses restart and reset, and the page says why. The page refreshes every 5 seconds while it is visible.
- The sidebar's **Chats** heading opens the Chats menu: **New chat**, **Not open** (closed chats; preview one, and **Open** puts it back on the sidebar) and the `chats` worker's card with Restart and Stop. Closed chats stay on the chats worker's disk; pi-sync is only for other devices.
- The sidebar shows each project's worker state; a small dot marks a worker kept awake. A worker that crashed shows an amber state; one that cannot run (crash loop, out of memory, unschedulable, stuck starting) shows **restart** in red, and tapping it restarts the worker. The reason is in its tooltip, and [Worker](worker.md#when-a-worker-breaks) explains recovery.

`mise run dev` (mock mode) shows three fixed sample workers, so the Workers page can be tried without a cluster.

**Usage** shows what is left of each account's quotas and when they reset, for Claude, Codex, Antigravity and OpenRouter: amber at 25% left, red at 10%. Quotas belong to accounts, so an account appears once however many machines use it. The numbers come from [CodexBar](https://codexbar.app), which the image includes. It gets the access tokens Pi already has, never a refresh token. Machines with an open pi session and CodexBar installed add accounts that only they are signed in to; they send quota numbers and masked emails, no logins. A result is kept for two minutes.

## Logins reach workers

When you sign in to a model provider in web, web sends the login to workspaced (`PUT`/`PATCH /v1/model-auth`), and workspaced shares a refresh-stripped copy with workers read-only and feeds the OpenShell gateway's `pi-web-anthropic` provider. With `PI_WEB_MODEL_AUTH_REFRESH=0` and `WORKSPACED_OWN_OAUTH=1`, web hands off OAuth refresh ownership to workspaced: web seeds new credentials once (scrubbing its local refresh tokens after workspaced acknowledges `owned: true`), disables its own 5-minute refresh loop, and never overwrites workspaced on restart. With `PI_WEB_MODEL_AUTH_REFRESH` unset (legacy mode), web refreshes OAuth logins every 5 minutes when under 30 minutes remain and pushes the stripped copy.

## Primes

Scheduled prime checks, durable YAML workflows, follow-ups (`__follow_up__`), memory consolidation, and interactive prime chat (via per-prime Discord channels) are owned by [prime-runner](https://github.com/bry-guy/prime-runner). When `PI_WEB_PRIME_RUNNER_URL` is configured, web exposes a thin read/control panel in the sidebar: clicking a prime opens its panel directly to inspect schedules, trigger standing checks or workflows, approve/reject/cancel runs and scheduled follow-ups, and read or consolidate canonical memory.

Worker-side follow-up queue routes (`GET /api/follow-ups`, `POST /api/follow-ups/ack`) and `POST /api/sessions/:id/delete` are served on worker pods for `prime-runner` through `workspaced` and refused (`403`) on web's public API.

Every session in a prime's sandbox gets the prime's current `brief.md` in its system prompt: conversations, workflow steps and runs alike. The worker reads it from workspaced (`GET /v1/prime-dm/brief`, with the prime's own token) at most once a minute, so an edited brief applies without recreating the sandbox. This needs Prime DMs (`SWITCHBOARD_RELAY_URL`) to be configured.

## Security

web has no authentication. Anyone who can reach it can run commands as its user, and through workspaced, in every worker. Put it behind an authenticating, streaming-capable reverse proxy on a private network. See [Deployment](deployment.md).
