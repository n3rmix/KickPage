# KickPage

Self-hosted start page with bookmarks, notes, search and an RSS/Atom reader.
No server database: KickPage saves your data in readable files under `./data`, outside version
control (see [Your data](#your-data)). [Unsaved note drafts](#note-drafts-and-conflicts) stay in your browser.

Stack: Node (Fastify, TypeScript run directly by Node), vanilla TypeScript + Tailwind built with Vite.

## Command Center

Choose **Commands** or press Ctrl+K (Cmd+K on Mac). In a note editor the same shortcut still inserts a Markdown link.
Type part of an action name, then use the arrow keys and Enter. Pin frequently used actions or choose **Keys** to assign Alt+Shift plus a letter.

| Input | Result |
| --- | --- |
| `> add bookmark`, `> backup`, `> Work` | Open a form, export a full ZIP or select a workspace by name |
| `! Call customer tomorrow` | Review a task before saving. End the text with today, tomorrow or YYYY-MM-DD. |
| `# meeting notes` | Search note contents |
| `@ ransomware` | Search cached reports, including watchlist labels and CVE IDs |
| `/status` | Show failures in the latest service readings |
| `?` | Show commands and examples |

Paste a URL to bookmark it or subscribe to a feed. Paste a paragraph to create a note, or enter a CVE ID to find local coverage or explicitly open its NVD record.

## Smart Workspaces

Select **Workspaces**, then **New workspace**. Pick the visible widgets, their order, initial folds and an optional theme.
Drag cards to reorder them or change their width in edit mode. Order, width, folds and theme belong to the active workspace.
Widget contents are shared. Editing or deleting a widget changes it everywhere. Add newly created widgets to existing workspaces through **Edit**.

Choose **Automatic** to use the first matching schedule, or **All widgets** to pause switching.
Days and times use the browser's local clock. Equal start and end times mean all day. An overnight window belongs to its start day.
An optional event filter requires an active calendar event whose title contains that text, ignoring case. KickPage checks schedules every 30 seconds while visible and can read configured calendars even when their widgets are hidden.
If nothing matches, KickPage shows the ordinary dashboard.

Example in `config.yaml` (replace the widget IDs with yours):

```yaml
workspaces:
  - id: morning
    name: Morning briefing
    widgets: [briefing, calendar, tasks, weather]
    theme: paper
    automatic: true
    days: [1, 2, 3, 4, 5]  # Sunday is 0
    start: "06:00"
    end: "09:00"
```

## Pulse

Open **Pulse** to compare the current dashboard with your last review. The first visit shows the current snapshot.
Only **Mark reviewed** advances the comparison. Closing Pulse or searching articles does not change the baseline or RSS read markers.

Pulse uses up to 1,000 recent cached RSS reports across workspaces. It applies watchlist and hide rules, groups related coverage and ranks watchlist matches first, then CVE mentions and distinct feeds.
An updated story has a previously seen report and a new or changed report. Expand the timeline for original links. Multiple feeds do not prove independent reporting.
CVE counts refer to identifiers in coverage, not changes to vulnerability scores.

Pulse also shows due and overdue tasks, observed service failures and recoveries. It reads the latest service observations, not a continuous uptime log.
The latest interruption per check is held in server memory until restart. Coverage notes flag missing readings or feed errors.
Pulse needs no AI provider and does not initiate feed refreshes or service checks.

Workspace definitions travel with the full ZIP backup. The workspace selection, command pins, shortcut assignments, recent action IDs and Pulse comparison stay in browser storage and are not restored from the ZIP.

## Requirements (Ubuntu)

For Ubuntu 22.04, 24.04 and 26.04. Pick **one** of the two setups.

### A. Without Docker (`start.sh` or `npm`)

| Package | Needed for |
| --- | --- |
| `ca-certificates`, `curl` | Downloading the NodeSource setup script |
| `git` | Cloning the repository |
| `procps` | `ps`, used by `start.sh` and `stop.sh` |
| `nodejs` (from NodeSource, includes `npm`) | Running and building KickPage |

Install all of them:

```sh
sudo apt-get update &&
sudo apt-get install -y ca-certificates curl git procps &&
curl -fsSL https://deb.nodesource.com/setup_26.x -o /tmp/nodesource_setup.sh &&
sudo bash /tmp/nodesource_setup.sh &&
sudo apt-get install -y nodejs
```

Then check the result:

```sh
node --version                        # v26.x
node -p process.features.typescript   # must print: strip
```

**Do not use Ubuntu's own `nodejs` package.** It is too old on 22.04 and 24.04, and on 26.04 it is built
without the TypeScript support KickPage needs. If you already installed it or Ubuntu's `npm`, remove them
first with `sudo apt-get remove nodejs npm`. NodeSource provides `amd64` and `arm64` packages only.

No compiler is needed. `bash`, `sed`, `grep`, `find` and `coreutils` are part of a standard Ubuntu install.

### B. With Docker

| Package | Needed for |
| --- | --- |
| `git` | Cloning the repository |
| `docker.io` | Docker engine |
| `docker-compose-v2` | `docker compose` |
| `docker-buildx` | Building the image |

Install all of them:

```sh
sudo apt-get update &&
sudo apt-get install -y git docker.io docker-compose-v2 docker-buildx
```

Node.js is not needed on the host. The Docker packages are in the `universe` repository, which is normally
enabled. If you already use Docker's own `docker-ce` packages, skip these, as the two conflict. Unless your
user is in the `docker` group, start KickPage with:

```sh
sudo PUID=$(id -u) PGID=$(id -g) docker compose up -d --build
```

### Firewall

If `ufw` is active and other devices should reach a `start.sh` instance, open the port
(read [Security](#security) first):

```sh
sudo ufw allow 8080/tcp
```

## Run with Docker

```sh
mkdir -p data          # your data folder; create it yourself, or Docker creates it owned by root
docker compose up -d --build
```

Open http://localhost:8080. The first start fills `./data` with a starter configuration.

The container runs as `1000:1000` and needs write access to `./data`. If your user differs:

```sh
PUID=$(id -u) PGID=$(id -g) docker compose up -d --build
```

Upgrading a Docker setup that used `./config`: `docker compose down && mv config data`, then start it again.

## Run without Docker

Needs Node 22.18 or newer (on Ubuntu, see [Requirements](#requirements-ubuntu)). To run in the background:

```sh
./start.sh             # port 8080, reachable from your network
./start.sh --port 9000 # another port
./stop.sh
```

**`start.sh` listens on all IP addresses**, so other devices on your network can open KickPage. Without a
password they can change it too, so [set one](#login) first (see [Security](#security)).
`HOST=127.0.0.1 ./start.sh` keeps it to this machine.

`start.sh` installs and builds when needed, keeps running after you close the terminal, and writes to
`.run/kickpage.log` (the previous run is kept as `kickpage.log.1`). It does not start again after a
reboot; Docker Compose does, through its restart policy.

To run in the foreground instead:

```sh
npm ci
npm run build
npm start
```

Development: `npm run dev` (API) and `npm run dev:web` (Vite with hot reload) in two terminals.
Checks: `npm test` and `npm run typecheck`. GitHub Actions runs both, and the build, on every push and pull request.
For browser regression tests, run `npx playwright install chromium --only-shell`, `npm run build`,
then `npm run test:browser`. These tests run against temporary local data, not your own dashboard.
The Node 26 CI job runs them in Chromium.

If the dashboard opens before the server is ready, see [Startup and save recovery](#startup-and-save-recovery).
If you use a reverse proxy, allow up to 15 MiB for requests to `/api/settings/appearance`.

## Environment variables

| Variable | Default | Meaning |
| --- | --- | --- |
| `PORT` | `8080` | Listen port |
| `HOST` | `::` (all) with `start.sh`, `0.0.0.0` in Docker, else `127.0.0.1` | Listen address |
| `CONFIG_DIR` | `./data` | [Your data](#your-data): where everything you create lives |
| `ALLOW_PRIVATE_RSS_URLS` | `false` | `true` lets feeds point at loopback/private/link-local addresses |
| `ALLOWED_HOSTS` | unset | Comma-separated `Host` header allow-list, e.g. `localhost:8080,kickpage.lan` |
| `KICKPAGE_PASSWORD_HASH` | unset | Turns the [login](#login) on. Create it with `npm run hash-password` |
| `KICKPAGE_PASSWORD` | unset | Simpler alternative to the hash (plain text in the environment) |
| `KICKPAGE_SESSION_SECRET` | random per start | Long random string; keeps people signed in across restarts |
| `KICKPAGE_SESSION_DAYS` | `30` | How long a sign-in lasts |
| `TRUST_PROXY` | `false` | `true` behind a reverse proxy that sets `X-Forwarded-For`/`-Proto` (login rate limit, `Secure` cookie) |
| `STATUS_ALLOW_CIDRS` | unset | Private networks the [status widget](#status-checks) may check, e.g. `192.168.0.0/16,10.0.0.5` |
| `OPENROUTER_API_KEY` | unset | OpenRouter API key for the [OpenRouter credits widget](#openrouter-credits) and the [AI briefing](#ai-briefing) |

`start.sh` also reads a `.env` file next to it (copy `.env.example`); variables already in the environment
win. With Docker Compose, a `.env` file next to `docker-compose.yml` fills in the `${...}` values there.

## Login

Optional, and off until you set a password:

```sh
npm run hash-password        # asks for a password, prints KICKPAGE_PASSWORD_HASH=...
```

Put that line in `.env` and restart (`./stop.sh && ./start.sh`). Visitors then get a sign-in dialog and every
API call except `/api/health` needs a session. Sessions are signed cookies (`HttpOnly`, `SameSite=Lax`, and
`Secure` over HTTPS) lasting `KICKPAGE_SESSION_DAYS`. After 5 wrong passwords an address is locked out for
15 minutes. **Log out** is in the **Data** menu.

The password and the session secret live in the environment, not in the data folder, because that is what you
back up and move between machines. Without `KICKPAGE_SESSION_SECRET`, everyone is signed out when the server restarts.
The login does not encrypt traffic: over plain `http` on an untrusted network, put a TLS-terminating reverse
proxy in front (and set `TRUST_PROXY=true`).

## Security

**Without a [password](#login), anyone who can reach the port can read and change everything.**
`start.sh` listens on all addresses, so set a password or use it only on networks you trust, or restrict
access with a firewall. Compose and `npm start` stay on `127.0.0.1`. Do not expose the port to the internet
without a password and a TLS reverse proxy; `ALLOWED_HOSTS` additionally limits which host names are accepted.

Built in:

- Feed URLs must be `http(s)`. Every resolved address and every redirect hop is checked, and the checked
  address is the one connected to (no DNS rebinding).
- Feed responses are capped at 5 MB (after decompression) with a configurable timeout (default 10 s).
- Feed content is reduced to plain text on the server and inserted as text in the browser.
  DTD entities are never expanded. Notes markdown is sanitized with DOMPurify. A CSP blocks inline scripts.
- Writes require a custom header, so other websites cannot post to your instance.
- Your own watchlist and search patterns run in a sandbox with a time limit, so a pattern that would hang
  (such as `(a+)+$`) is cut off and reported instead of freezing the server.
- Status checks only reach public addresses unless you list private networks in `STATUS_ALLOW_CIDRS`.
  Allow only what you want monitored: the checks run from the server, and a listed network is then
  reachable through it (an HTTP check does not follow redirects and never shows the response body).

Site favicons are loaded by your browser straight from each bookmarked site. Set `show_favicons: false`
to turn that off. Note images in markdown are loaded from wherever they point.

## Configuration

Edit in the UI (**Settings** in the top bar, or `e`) or edit the files directly. Disk edits are picked up within a few
seconds, or immediately with **Reload config** in the settings dialog (top bar **Settings** → toolbar **Settings**).

- Files are validated on startup (the app refuses to start on errors) and before every save.
- If a running app finds a broken file, it shows a banner, keeps the last good version and blocks UI saves
  so your edit is not overwritten.
- Unknown keys are errors, to catch typos.
- Saves are atomic (temp file, then rename). **YAML comments are not preserved** when the UI rewrites a file.

IDs use lowercase letters, digits, `-` and `_`.

### `config.yaml`

| Key | Default | Values |
| --- | --- | --- |
| `title` | `KickPage` | text |
| `theme` | `dark` | `dark`, `light`, `system`, `ember`, `aurora`, `paper`, `neon`, `retro-terminal` |
| `terminal_accent` | `green` | `green`, `amber`, `cyan` |
| `scanlines` | `true` | CRT overlay in the terminal theme |
| `show_favicons` | `true` | boolean |
| `background_image` | `""` | File name in `data/background`, set by uploading an image in Settings; empty means none. Used in dark themes, and in light themes when no light image is set |
| `background_image_light` | `""` | Optional second image for light themes (Light, and System in light mode); empty uses `background_image` there too |
| `background_dim` | `72` | Dark layer over the background image, 0 (picture clear) to 100 (picture hidden) |
| `background_blur` | `0` | Blur of the background image, 0 (sharp) to 100 (very soft) |
| `card_opacity` | `100` | Dashboard card opacity with a background image, 0 to 100 (100 keeps cards solid) |
| `default_category` | `all` | `all` or a category id |
| `rss_refresh_minutes` | `30` | 1 to 10080 |
| `http_timeout_seconds` | `10` | 1 to 120 |
| `cve_details` | `true` | Look up [CVE ids](#stories-and-cve-details) found in articles |
| `watchlist_rules` | `[]` | Watchlist rules that apply to every RSS widget (same fields as `rules` on a widget) |

### `categories.yaml`

```yaml
categories:
  - { id: home, name: Home, icon: "🏠", order: 0 }   # "all" is reserved
```

### `widgets.yaml`

```yaml
widgets:
  - id: news-security
    type: rss              # bookmarks | rss | search | notes | status | openrouter | briefing | calendar | tasks | weather | news
    title: Security news
    category_id: security
    order: 4               # position in the grid
    span: 2                # 1, 2 or 3 columns
    settings:
      feeds:
        - name: Krebs on Security
          feed_url: https://krebsonsecurity.com/feed/
          max_items: 8                      # 1 to 50
          refresh_interval_override: 60     # minutes, optional
```

| Type | `settings` |
| --- | --- |
| `bookmarks` | `links: [{ title, url, description?, icon? }]` (icon: emoji or image URL) |
| `rss` | `feeds: [{ name, feed_url, max_items?, refresh_interval_override? }]`, `rules?: [{ match, regex?, action?, label? }]`, `hide_read?`, `group_stories?` (default true) |
| `search` | `url_template` (contains `%s`), `placeholder?`, `routes?: [{ name, prefix \| pattern, transform?, url_template }]` |
| `status` | `interval_seconds?` (10 to 3600, default 60), `checks: [{ name, type: http, url, expect_status? } \| { name, type: tcp, host, port }]` |
| `openrouter` | none; the API key is `OPENROUTER_API_KEY` in `.env` |
| `briefing` | `automatic?`, `time?`, `time_zone?`, `from_category?`, `model?`, `stories?` (1 to 10), `language?`, `daily_budget_usd?` (see [AI briefing](#ai-briefing)) |
| `calendar` | `days?` (1 to 90, default 14), `max_events?` (1 to 50, default 10); calendars are [added in the UI](#google-calendar) |
| `tasks` | `sort?` (`manual`, default, or `due`); the tasks are in `tasks/<widget_id>.json` |
| `weather` | `place: { name, region?, latitude, longitude }`, `units?` (`metric`, default, or `imperial`), `days?` (1 to 7, default 5) |
| `news` | `mode?` (`headlines`, default, or `search`), `category?`, `query?`, `language?`, `sort?` (`publishedAt`, `relevancy`, `popularity`), `max_articles?` (default 10), `refresh_minutes?` (15 to 1440, default 60); see [News](#news) |
| `notes` | none; text is in `notes/<widget_id>.md` |

`data/cache/` holds fetched feeds and CVE details. It is safe to delete. While running, the server removes cache files of
feeds that no widget uses any more: once at start and then about every hour. Feeds that are still in a widget
keep their cache, and a removed feed fetches again when you add it back. `data/state/` holds which articles
you have read (`read.json`) and saved (`saved.json`); both are part of the backup. The latest AI briefing and
what it cost today (`briefing.json`) are kept there too, but not backed up.

### Watchlist and read tracking

Each RSS widget can have rules, and so can the whole app. A **global rule** applies to every RSS widget;
per-widget rules apply to that widget only. Both kinds run together, and the global rules run first. Edit
global rules under **Watchlist** in the edit toolbar (top bar **Settings**), or in `config.yaml` under `watchlist_rules`; edit per-widget rules in
**Edit** on the widget in edit mode. A rule matches the title and summary of an article, as plain text
(case-insensitive) or as a regular expression (`regex: true`). `action: highlight` (the default) marks the
article and shows the rule's `label` as a badge; `action: hide` removes it, and the widget says how many were
hidden. Rules apply before the per-feed `max_items` limit, so a hidden article does not use up a slot.

```yaml
# config.yaml: applies to every RSS widget
watchlist_rules:
  - { match: sponsored, action: hide }

# widgets.yaml, on one widget
rules:
  - { match: "CVE-\\d{4}-\\d{4,}", regex: true, label: CVE }
  - { match: sponsored, action: hide }
```

Point at an article to see its buttons (on touch screens they are always visible). Opening an article, or the
`✓` button, marks it read (`↺` marks it unread again). A chip in the widget header
counts the unread ones, **Mark all read** (double check mark) clears them, and `hide_read: true` (checkbox in the widget's edit
dialog) hides what you have read. A pattern that is invalid or too slow is reported in the widget and skipped.

The `☆` button on an article saves it (`★` removes it). Saved articles stay in the widget under **Saved
articles** after they leave the feed. They are kept in `state/saved.json`, which is part of the backup.

### Stories and CVE details

When several feeds of a widget report the same story within three days, it is shown once, with a button such as
**3 sources** that lists the other reports. Reading or marking one marks the whole story. KickPage compares
titles, links and CVE ids on your server, without AI. It can be wrong now and then; turn it off per widget with
**Group the same story from different feeds** in the widget's edit dialog (`group_stories: false`).

CVE ids in the title or text of an article get a badge with the severity (CVSS), the chance of being exploited in
the next 30 days (EPSS), and **Exploited** or **Ransomware** when CISA lists it as used in attacks. The server
looks up the ids, and only the ids, in the CVE and CISA lists on GitHub (`raw.githubusercontent.com`) and at FIRST
(`api.first.org`), about once a day each. Switch it off with **Show details on CVE ids in articles** in the settings.

The `✎` button on an article, or **Add to note** in its preview, adds its title, link, source, date and summary to
the end of a note you choose. An article that is in the note already is not added twice.

### AI briefing

A `briefing` widget has a model pick the stories that matter most and say in a sentence or two why. It reads the
unread articles of the last 36 hours, prefers what matches your [watchlist](#watchlist-and-read-tracking), what
several feeds report and what is being exploited, and leaves out what your rules hide. It needs
`OPENROUTER_API_KEY` (see [OpenRouter credits](#openrouter-credits)).

- **What leaves your server:** titles, summaries, source names and matching rule labels of up to 60 stories go to
  OpenRouter and the provider of the model. KickPage only allows providers that do not keep the data for training.
  If some feeds are private, use **Articles from** to limit the briefing to one category.
- **When:** only when you press **Create now**, unless you tick **Write one every day**. A time that passed while
  the server was off is caught up, and a failed attempt is repeated at most twice.
- **Cost:** before each request KickPage works out the most it can cost from the listed price of the model, and does
  not start when that is more than what is left of the daily budget (default $0.10). The widget shows what was
  spent. The budget counts per widget; for a limit that OpenRouter enforces, set one on the API key.
- The text is written by AI and can be wrong. The links always come from your feeds.

### Search shortcuts

A search widget can send a query to another site by keyword (`gh fastify`, with `prefix: gh`) or by what the
query looks like (`pattern: "^CVE-\\d{4}-\\d{4,}$"`). The first matching route wins; `transform` can upper- or
lowercase the query for the target, and the search box shows `→ Name` while you type. Anything else uses the
widget's own `url_template`.

### Status checks

A status widget shows whether things are up: an `http` check is up when it answers with the expected status
(by default 200 to 399, so a redirect counts as up and is not followed; list `expect_status` codes to change that), a `tcp` check is up when the port accepts a
connection. Each row shows the time it responded and how long it has been in its current state. Results are
cached for `interval_seconds` and shared by everyone viewing; **Check now** forces a refresh (at most one per
5 seconds). Each row also shows a short bar of the last 50 results and the share that were up. This history
is kept in memory only, so it starts empty when the server starts. One light in the header is green when
all checks are up and red when any check is down; click it to jump to the status widget.

Status widgets are not in the grid: they have their own sidebar on the left and stay on screen on every category
tab. The button at its top (or `s`) minimizes it to one small ring per check, and brings it back; this is
saved in this browser. A filled ring is down; point at a ring for its name and details. On narrow screens the
sidebar is above the widgets and starts minimized. In edit mode it is always open.

By default only public addresses can be checked. To watch machines on your LAN, list their networks on the
server: `STATUS_ALLOW_CIDRS=192.168.1.0/24,10.0.0.5`.

### OpenRouter credits

An `openrouter` widget tracks how many OpenRouter credits your API key uses. The key comes from
`OPENROUTER_API_KEY` in `.env` on the server, not from the widget settings:

```sh
OPENROUTER_API_KEY=sk-or-v1-...
```

Restart KickPage after you change the value (`./stop.sh && ./start.sh`, or `docker compose up -d`). The key
stays on the server: it is not in `widgets.yaml`, not in [backups](#backup-and-restore), and never goes to the
browser. With Docker Compose, the `.env` file next to `docker-compose.yml` fills in the variable.

The widget asks OpenRouter from the server and shows:

- account credits used and left, from `/api/v1/credits`. Only a management key, or a key made by an account
  admin, can read this.
- usage of the key today, this week, this month and all time, from `/api/v1/key`. Any key can read this.
  When the key has a spend limit, the widget also shows how much of it is left.

The server asks OpenRouter every 60 seconds and shares the answer with everyone viewing. The widget polls the
server and shows new numbers without a page reload. **Refresh** asks OpenRouter again at once (at most once
every 5 seconds). Old `interval_minutes` values in `widgets.yaml` are ignored.

### Google Calendar

A `calendar` widget lists the upcoming events of up to 10 Google calendars, day by day, with a **Join** button for
Google Meet calls. It only reads; nothing is changed in Google. Add the widget, then **Add calendar** and paste the
calendar's **Secret address in iCal format**. You find it in Google Calendar on a computer: **Settings** → your
calendar under **Settings for my calendars** → **Integrate calendar**. With a work or school account, an
administrator may have turned it off.

Whoever has that address can read the calendar, so treat it like a password. KickPage keeps it in
`data/state/calendars.json` on the server: it is not in `widgets.yaml`, not in the
[backup zip](#backup-and-restore), and never goes to the browser. After importing a backup on another server, add
the addresses again. If one gets out, **Reset** it in the same place in Google and enter the new one in edit mode.
The events are visible to everyone who can open your KickPage, so set a [login](#login) if others can reach it.

The server asks Google every 10 minutes while the widget is open, and keeps events in memory only. **Refresh** asks
at once (at most every 5 seconds). Times are shown in the time zone of your browser. An event that is in several of
the calendars is listed once.

### Tasks

A `tasks` widget is a to-do list. Type a task, optionally pick a due date, and press Enter. The pencil adds a link or
a **repeat** (every day, Monday to Friday, week, month or year): finishing such a task moves it to its next date after
today. Drag the dots to reorder, or focus them and press the arrow keys; **Edit** can sort by due date instead.
Finishing and deleting can be undone for a few seconds. **Add to tasks** in the preview of an article makes a task that links to it.
Undoing a deletion restores the original task, including its repeat dates and list position.
If a new task shows **Not saved**, [resolve it before reloading](#failed-task-submissions).

Each list is a file in `data/tasks/`, which is part of the [backup](#backup-and-restore) and stays when you delete the widget.

### Weather

A `weather` widget shows the weather now, the next 8 hours and up to 7 days for one place, and warns when rain, snow
or a thunderstorm is likely within 12 hours. Times are those of the place. The data comes from
[Open-Meteo](https://open-meteo.com/), without an account or key; its free service is for non-commercial use. The
server asks every 15 minutes while the widget is open, and sends only the position of the place, rounded to about a kilometer.

### News

A `news` widget shows articles from [NewsAPI](https://newsapi.org/): the top headlines of a section (US media only), or
articles about a topic in a language you choose. It needs your own key, which you enter when you add or edit the
widget. One key serves all news widgets.

The key is kept in `data/state/newsapi.json` on the server. It is not in `widgets.yaml` or the
[backup zip](#backup-and-restore), never goes to the browser, and is deleted with the last news widget.

**Mind the plan of your key.** NewsAPI's free Developer plan delays articles by 24 hours, allows 100 requests a day, and
by its [terms](https://newsapi.org/terms) is for development and testing only, not for production, "including
internally". Regular use needs a paid plan. To save requests, KickPage asks once an hour per widget while the page is
open, shares answers between widgets with the same settings, and pauses for an hour when the limit is used up.

## Using it

- **Add RSS feed** (in the settings dialog: top bar **Settings** → toolbar **Settings**): one or many URLs (one per line) and/or an OPML file, into a new or existing widget.
  Each URL is fetched and verified first; failures are listed.
- **Live RSS updates**: an open RSS widget checks for new articles about every minute. New articles
  slide in at the top and pulse for a moment. The first load only records what is there, so old articles
  do not pulse. The `N new` chip in the widget header counts unread articles; click it to scroll to the
  newest new or unread article and clear the pulse.
- **Drag to reorder**: grab any widget by its title bar. Widgets shift while you drag, and the new order
  is saved when you drop it. Drop a widget on a category tab to move it there. This works in normal view
  and in edit mode.
- **More menu** (`⋯` in the header): search notes, collapse all, compact mode, retro terminal, keyboard
  shortcuts and the theme.
- **Widget buttons** are icons; point at one to see its name.
- **No gaps**: a short widget moves up into the space beside a tall one, so widgets are not always in strict rows.
- **Category colors**: each category gets its own color, shown on its tab and as a line on its widgets. Choose
  another in edit mode. If every category is orange (what older versions saved), KickPage assigns new colors.
- **Bookmarks as icons**: set **Show links as** to **Grid of icons** in the edit dialog of a bookmarks widget.
- **Fold widgets**: the arrow on a widget folds it into a thin title bar and opens it again. The fold is
  saved in this browser. **Collapse all** / **Expand all** in the `⋯` menu folds or opens every widget on
  the page. Search fields have no title bar outside edit mode and do not fold.
- **Links open in a new tab**: bookmarks, articles, links in notes and search results open in another
  tab, so KickPage stays open.
- **Edit mode**: add, edit and delete categories, widgets, links and feeds. The up and down arrows change the order
  from the keyboard, and the `↔` button cycles the width.
- **Check links**: a bookmarks widget has a **Check links** button. The server tests each http(s) link and
  marks dead ones (for example `HTTP 404`). Links use the same address rules as feeds, so private addresses
  show **Not checked** unless you set `ALLOW_PRIVATE_RSS_URLS=true`. Links with other schemes such as `mailto:` are skipped.
- **Data menu** (in the settings dialog: top bar **Settings** → toolbar **Settings**): import a browser bookmarks file (Chrome, Firefox, Edge and Safari exports; each folder
  becomes a widget, or choose an existing widget), export your bookmarks (same format, importable
  anywhere) or your feeds (OPML), export or import everything (see
  [Backup and restore](#backup-and-restore)), and log out. Links with unsafe schemes such as
  `javascript:` are skipped and counted, duplicates are dropped.
- **Shortcuts**: `/` search, `e` edit mode, `s` status sidebar, `t` terminal theme, `0`–`9` categories.
- **Notes** are Markdown files. **Write** opens an editor with a toolbar for bold, italic, strikethrough,
  headings, bulleted, numbered and check lists, quotes, code and links. Select text first, or click with
  nothing selected to insert a placeholder; click a button again to undo its formatting. `Ctrl`/`Cmd`+`B`,
  `I` and `K` work as shortcuts, and `Enter` continues a list (a second `Enter` on an empty item ends it).
  Checkboxes in a note can be ticked directly in the rendered view. **Minimize** folds a note to a small
  **Show** button; KickPage remembers this in the browser. **Search notes** in the `⋯` menu searches the text
  of all notes; click a result to jump to that note. A minimized note opens when you jump to it.
  See [Note drafts and conflicts](#note-drafts-and-conflicts) if a save fails or another tab changes the note.

## Startup and save recovery

**Before you reload, check for unsaved tasks.** KickPage can recover note drafts from browser
storage, but a failed task submission stays only in the open page.

### Dashboard will not load

If the page opens but cannot load the dashboard, choose **Retry now** or leave the tab open.
KickPage retries after 2, 4, 8 and 16 seconds, then every 30 seconds. It also retries when
the browser comes back online. If the browser itself cannot load the page, start the server
and reload the page manually.

### Failed task submissions

If a task shows **Not saved**, you can keep typing the next task without losing the first one.
Choose **Retry** on the failed entry to send it again. A retry reuses the original request ID
so a lost response does not create a duplicate. **Discard** removes the pending entry from
this page; it does not delete a task the server already received.

### Note drafts and conflicts

While you type, the editor shows **Unsaved changes**, **Saving…** or **Saved**. If a save
fails, keep the tab open and choose **Retry save** once the server is available.

1. **After a reload**, open the same note in the same browser profile. Expand a dated
   **Unsaved draft** to review its text.
2. **Recover draft** opens the text in the editor. Review it and choose **Done** to save.
   **Discard draft** removes that local copy without changing the server note.
3. **If another tab or device changed the note**, saving pauses. Copy any text you want
   to keep from both versions before choosing. **Keep my text** asks you to confirm replacing
   the server copy. **Load the other text** asks you to confirm discarding your unsaved edits.

KickPage stores local drafts in IndexedDB. They can remain after sign-out, so use a separate
browser profile for private notes on a shared device. Clearing site data deletes local drafts.
If you see **Local draft storage unavailable**, keep the tab open until the editor shows
**Saved** or copy your text somewhere safe before closing it.

### Settings and background images

KickPage saves settings and both background images together. If an image is rejected, the
previous settings and images stay in place. Replace or remove the invalid file and choose
**Save** again. If the connection drops during the save, reopen Settings and check what the
server received before trying again.

## Themes

Pick one in the `⋯` menu, or press `t` to switch the retro terminal theme on and off. The choice is saved to
`config.yaml`. Choose **Ember** for a warm dark look: near-black cards, cream ink, an orange accent, a
floating glass header and a faint hairline grid behind the page. **Aurora** is its cool counterpart: midnight
blue with a soft teal and violet glow. **Paper** is a warm light look like a newspaper: cream paper, brick red
and serif headlines in a font of your device. **Neon** is deep purple with a glowing pink header and a faint
grid. The terminal theme uses JetBrains Mono
(bundled), square borders and optional static
scanlines; accent and scanlines are in the settings dialog (top bar **Settings** → toolbar **Settings**). `prefers-reduced-motion` disables the
blinking cursor and drag animation.

In the same settings dialog you can upload your own **Background image (dark themes)** and, if you
want a different one there, **Background image (light themes, optional)** (PNG, JPG, WebP or GIF,
up to 25 MB; large photos are shrunk in the browser before upload, and the stored image is at most
5 MB and 2560 pixels on its longest side). The picture covers the whole page. In light themes (Paper too) the
light image is used when set; otherwise the dark theme image is used in every theme. The images are
stored in `data/background` and are served only to signed-in users.

**Dark layer over the background (%)** sets the layer strength from 0 to 100: 0 shows the picture
clearly, the default 72 keeps it soft, and 100 hides it behind the page color. **Blur of the
background (%)** softens the picture from 0 (sharp) to 100. **Card opacity (%)** sets how solid the
dashboard cards are: 100 hides the picture behind them, lower values let it show through. Upload
another image to replace it, or tick the remove box and save.

## Your data

Everything saved on the server (settings, categories, widgets with their feeds and bookmarks, notes, tasks, read markers)
lives in one folder, **`./data`** (or wherever `CONFIG_DIR` points). It is listed in `.gitignore`, so
`git pull` and rebuilds can never overwrite it and it never causes merge conflicts. The code ships a
starter configuration in `config.example/`; on the first start it is copied into an empty data folder.
That folder is the only thing to back up or move to another machine:

```
data/
  config.yaml  categories.yaml  widgets.yaml   settings, categories, widgets (feeds, bookmarks, search routes, checks)
  notes/<widget id>.md                         your notes
  tasks/<widget id>.json                       your tasks
  state/read.json                              which articles you have read
  state/saved.json                             articles you have saved
  background/                                  your uploaded background image
  cache/                                       fetched feeds, safe to delete
  backups/                                     automatic copies made before an import
```

**Updating from a version that kept this in `./config`** (without Docker): on the first start, if `./data`
does not exist, the old folder is copied to it and left untouched. If `git pull` refuses because you changed
files in `config/`, copy them first, then drop the changes and pull:

```sh
[ -d data ] || cp -R config data     # keep your data
git checkout -- config               # discard the local edits to the old tracked files
git pull
```

With Docker, `CONFIG_DIR` is set explicitly, so nothing is copied for you: see [Run with Docker](#run-with-docker).

## Backup and restore

Before **Export all data** or **Import all data…**, KickPage tries to save edited notes and
waits for task requests in this tab. If it stops, [resolve the failed saves or conflicts](#startup-and-save-recovery)
and try again. Check other tabs and devices separately. **Browser drafts are not in the ZIP**:
recover and save any drafts you want to include before exporting.

- **Data → Export all data** downloads one zip with settings, categories, widgets (feeds and bookmarks),
  notes, tasks, read markers and the custom background image. It does not contain the password, session secret or
  `OPENROUTER_API_KEY` (those are in `.env`), nor the feed cache, nor the secret addresses of
  [Google calendars](#google-calendar) or the [NewsAPI](#news) key.
- **Data → Import all data…** takes such a zip and **replaces** everything with it. The zip is checked
  completely first (an invalid file changes nothing), and what is there now is saved as
  `data/backups/before-restore-<timestamp>-<uuid>.zip` (the newest 5 are kept after a successful restore).
  Importing that file undoes the import.
  Use it to move a setup to another server, or to go back to an earlier state.
- Single items: **Import bookmarks…** merges a browser export into your widgets, and **Export bookmarks** and
  **Export feeds (OPML)** give files other programs can read.

KickPage checks each export and safety copy with its ZIP importer. Limits: 25 MiB compressed,
64 MiB unpacked, 5 MiB per file and 2,000 entries. If the current data cannot be backed up,
KickPage stops before replacing it. For larger datasets, use
the folder backup below instead of importing a ZIP.

Run only one KickPage process per data directory. Avoid external edits during backup or restore.
KickPage pauses other data requests, stages the replacement under `data/.restore-pending` and
keeps the original files there until commit. Leave space for both datasets and the safety ZIP.
If the process stops during replacement, restart it with the same data directory to roll back.
Do not remove the pending directory. Keep the managed folders on the same filesystem.

For a full folder backup, stop KickPage first. The archive can contain private settings excluded
from UI exports. Store it privately, outside the data directory. Example with Docker Compose:

```sh
docker compose down
tar czf kickpage-backup.tgz --exclude=data/cache data
docker compose up -d
```

To restore that archive, stop KickPage, move the existing `data` directory aside, then run
`tar xzf kickpage-backup.tgz` from its parent directory. Check the extracted files before restarting.

Deleting a notes widget keeps its `.md` file in `data/notes`.
