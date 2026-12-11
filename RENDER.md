# Render background lead sourcing

Render runs the hourly lead search while the client's computer is off. It is a Render **cron job** built from this repository's `Dockerfile`. Each firing starts the container, runs one bounded piece of sourcing work, prints one JSON line, and exits. The job is the same one Railway runs. `RAILWAY.md` explains it in depth, from "What the scheduled job does" to "Reading the result". Only the host differs.

Convex holds all campaign progress between firings. A killed or repeated firing loses no work and never pays twice for the same provider request.

## What the client sets up (SOP Part 3)

1. Sign up at Render with GitHub. Give Render access to the client's private campaign repository when Render asks.
2. Add a card in **Billing**. Render has no free plan for cron jobs. Each cron job has a $1 monthly minimum and is billed per second while it runs.
3. Create an API key in **Account Settings → API Keys** and save it as `RENDER_API_KEY` in `.env`.

After the credential check, run `npm run render -- check`. It confirms that Render accepts the key and shows whether the cron job exists. It creates nothing.

## Commands

All commands read `RENDER_API_KEY` and the other keys from `.env`, send them to Render, and never print a value.

| Command | What it does |
| --- | --- |
| `npm run render -- check` | Confirms the API key works. Changes nothing. |
| `npm run render -- deploy --campaign <slug>` | Creates the `lead-sourcing` cron job from the pushed GitHub repository, or refreshes its keys and campaign if it exists. Then it deploys and waits until the deploy is live. |
| `npm run render -- deploy --campaign <slug> --include-instantly` | The same, and also adds `INSTANTLY_API_KEY` for approved lead upload. |
| `npm run render -- switch schedule on` / `off` | Turns the hourly search on or off, then redeploys. |
| `npm run render -- switch upload on` / `off` | Turns lead upload to the paused Instantly campaign on or off, then redeploys. |
| `npm run render -- run` | Starts one firing now instead of waiting for the next hour. |
| `npm run render -- logs` | Shows the latest log lines, including each firing's one-line result. |
| `npm run render -- status` | Shows the schedule, plan, region, switches, saved key names and the latest deploy. |

`deploy` options: `--branch <name>` (default `main`), `--region <name>` (default `oregon`), and `--workspace <name or id>` when the API key sees more than one Render workspace.

A new cron job starts with both switches off. A later `deploy` keeps the switches as they are, so refreshing a rotated key never starts or stops background work by itself.

## Service settings

The `deploy` command creates the cron job with these settings:

- Name `lead-sourcing`, runtime Docker, `./Dockerfile`, empty Docker command, so the image's `CMD` runs one firing.
- Schedule `0 * * * *`, which is hourly in UTC.
- Auto-deploy on every push to the connected branch.
- Render's default instance type. `status` shows the plan Render chose.

Render never runs two firings of the same cron job at once. A firing that is still running when the next hour arrives delays that next firing. A manual `run` cancels a running firing first. That is safe, because Convex records each paid request before it starts and the next firing collects it.

## Variables

`deploy` sets the same variables as Railway: `TECHIFY_CAMPAIGN_SLUG`, `PIPELINE_ENVIRONMENT`, `PIPELINE_SCHEDULE_ENABLED`, `PIPELINE_UPLOAD_ENABLED`, `CONVEX_URL`, `PIPELINE_SERVICE_TOKEN`, `CONVEX_DEPLOY_KEY` and `APIFY_API_TOKEN`. `INSTANTLY_API_KEY` is added only with `--include-instantly`. `PIPELINE_ENVIRONMENT` comes from the campaign config and must match the Convex deploy key. The command stops if they disagree.

When the client rotates a key, update `.env` and run `deploy` again. Render then gets the new value.

## When something fails

- **`deploy` says Render cannot read the repository:** the Render GitHub app has no access to this private repository. Render's own message says "invalid or unfetchable". In Render, open **Account settings → Git Deployment Credentials → GitHub → Options → Configure on GitHub**. On GitHub, add this repository under **Repository access** and click **Save**. Then run `deploy` again. When the GitHub row in Render says "No repositories found", Render can see no repository yet. If it still says so after GitHub shows the repository under **Repository access**, Render's saved GitHub login is old. Click **Options → Disconnect credential** on that row, then **Add credential → GitHub** and approve it. This happened on an account that had connected GitHub long before.
- **The build fails:** open the deploy log from the dashboard link that `status` prints. The image is the same one Railway builds, so a failure usually means the pushed code does not build.
- **A firing exits `1`:** read `npm run render -- logs`. The JSON line names the reason, as described in `RAILWAY.md` under "Reading the result".

The agent may change this setup, the commands in `scripts/render/render-cli.ts`, or the schedule when the client asks or when it is needed to fix a problem. Tell the client what changed and whether it costs money.
