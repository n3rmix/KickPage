# KickPage

Self-hosted start page with bookmarks, notes, search and an RSS/Atom reader.
No database: everything lives in readable files under `./config`.

Stack: Node (Fastify, TypeScript run directly by Node), vanilla TypeScript + Tailwind built with Vite.

## Run with Docker

```sh
docker compose up -d --build
```

Open http://localhost:8080.

The container runs as `1000:1000` and needs write access to `./config`. If your user differs:

```sh
PUID=$(id -u) PGID=$(id -g) docker compose up -d --build
```

## Run without Docker

Needs Node 22.18 or newer. To run in the background:

```sh
./start.sh             # port 8080, reachable from your network
./start.sh --port 9000 # another port
./stop.sh
```

**`start.sh` listens on all IP addresses**, so other devices on your network can open KickPage, and,
because there is no login, change it too (see [Security](#security)). `HOST=127.0.0.1 ./start.sh` keeps it
to this machine.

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
Checks: `npm test` and `npm run typecheck`.

## Environment variables

| Variable | Default | Meaning |
| --- | --- | --- |
| `PORT` | `8080` | Listen port |
| `HOST` | `::` (all) with `start.sh`, `0.0.0.0` in Docker, else `127.0.0.1` | Listen address |
| `CONFIG_DIR` | `./config` | Where all state lives |
| `ALLOW_PRIVATE_RSS_URLS` | `false` | `true` lets feeds point at loopback/private/link-local addresses |
| `ALLOWED_HOSTS` | unset | Comma-separated `Host` header allow-list, e.g. `localhost:8080,kickpage.lan` |

## Security

**There is no login.** Anyone who can reach the port can read and change everything. `start.sh` listens
on all addresses, so use it only on networks you trust, or restrict access with a firewall. Compose and
`npm start` stay on `127.0.0.1`. Do not expose the port to the internet without a reverse proxy that
adds authentication; `ALLOWED_HOSTS` additionally limits which host names are accepted.

Built in:

- Feed URLs must be `http(s)`. Every resolved address and every redirect hop is checked, and the checked
  address is the one connected to (no DNS rebinding).
- Feed responses are capped at 5 MB (after decompression) with a configurable timeout (default 10 s).
- Feed content is reduced to plain text on the server and inserted as text in the browser.
  DTD entities are never expanded. Notes markdown is sanitized with DOMPurify. A CSP blocks inline scripts.
- Writes require a custom header, so other websites cannot post to your instance.

Site favicons are loaded by your browser straight from each bookmarked site. Set `show_favicons: false`
to turn that off. Note images in markdown are loaded from wherever they point.

## Configuration

Edit in the UI (**Edit** button, or `e`) or edit the files directly. Disk edits are picked up within a few
seconds, or immediately with **Reload config**.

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
| `theme` | `dark` | `dark`, `light`, `system`, `retro-terminal` |
| `terminal_accent` | `green` | `green`, `amber`, `cyan` |
| `scanlines` | `true` | CRT overlay in the terminal theme |
| `show_favicons` | `true` | boolean |
| `default_category` | `all` | `all` or a category id |
| `rss_refresh_minutes` | `30` | 1 to 10080 |
| `http_timeout_seconds` | `10` | 1 to 120 |

### `categories.yaml`

```yaml
categories:
  - { id: home, name: Home, icon: "🏠", order: 0 }   # "all" is reserved
```

### `widgets.yaml`

```yaml
widgets:
  - id: news-security
    type: rss              # bookmarks | rss | search | notes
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
| `rss` | `feeds: [{ name, feed_url, max_items?, refresh_interval_override? }]` |
| `search` | `url_template` (contains `%s`), `placeholder?` |
| `notes` | none; text is in `notes/<widget_id>.md` |

`config/cache/` holds fetched feeds. It is safe to delete.

## Using it

- **Add RSS feed**: one or many URLs (one per line) and/or an OPML file, into a new or existing widget.
  Each URL is fetched and verified first; failures are listed.
- **Edit mode**: add, edit and delete categories, widgets, links and feeds. Drag a widget by its title bar
  to reorder it, or drop it on a category tab to move it. `↑`/`↓` do the same from the keyboard, and the
  `1×` button cycles the width.
- **Shortcuts**: `/` search, `e` edit mode, `t` terminal theme, `0`–`9` categories.

## Themes

Pick one in the header, or press `>_` to switch the retro terminal theme on and off. The choice is saved to
`config.yaml`. The terminal theme uses JetBrains Mono (bundled), square borders and optional static
scanlines; accent and scanlines are under **Edit → Settings**. `prefers-reduced-motion` disables the
blinking cursor and drag animation.

## Backup and restore

Back up the `config` directory (the cache is optional):

```sh
tar czf kickpage-backup.tgz --exclude=config/cache config
```

Restore by stopping the app, extracting the archive in the project directory and starting it again:

```sh
docker compose down && tar xzf kickpage-backup.tgz && docker compose up -d
```

Deleting a notes widget keeps its `.md` file in `config/notes`.
