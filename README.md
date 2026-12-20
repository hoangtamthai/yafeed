<p align="center">
  <img alt="yafeed logo" width=192 height=192 src="https://raw.githubusercontent.com/hoangtamthai/yafeed/refs/heads/main/static/icon-512.png"></img>
</p>

# yafeed

Yet Another Feed.

A local unified live timeline reader for **X** and **Threads**, powered by **Bun**, **TypeScript**, and **SQLite** (zero runtime dependencies).

# Self-host / Development

## Self-host

Copy [.env.example](.env.example) to `.env`, then run with the provided [docker-compose.yaml](docker-compose.yaml):

```sh
cp .env.example .env
docker compose up -d --build
```

Or with `docker run`:

```sh
docker build -t yafeed .
docker run -d \
  --name yafeed \
  -p 8787:8787 \
  --env-file .env \
  --volume ./data:/app/data \
  --restart unless-stopped \
  yafeed
```

All values in [.env.example](.env.example) are optional, with the default value written after `|` (e.g. `PORT` defaults to `8787`).

> Note: live fetching requires Ardia or `sq` to be reachable from the server. The web server has no authentication — avoid exposing it on untrusted networks.

## Development

No dependencies to install.

Start the development server (with watch reload):

```sh
bun run dev
```

Run the server:

```sh
bun run start
```

Fetch timelines once from the CLI:

```sh
bun run fetch
bun run src/cli.ts --source x --format markdown
```

To add a new source, see [src/sources/README.md](src/sources/README.md).
