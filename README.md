# QA Orchestrator

An AI-assisted QA tool that tests a website the way a careful manual tester would, and hands you the evidence. You give it the address of a site you are **authorized** to test. It signs up or logs in, walks through the pages, uses every control it finds, fills forms with realistic test data, tries filters, search, the cart and a test-mode checkout, and reports what broke. Each problem comes with a screenshot (the element ringed in red, with an arrow), the network calls and console errors behind it, and a bug report you can download as a PDF or push to Jira.

> **Status:** [docs/ROADMAP.md](docs/ROADMAP.md) records each phase and what was verified. Nothing here claims a feature works unless it was run.

## What it does

**The principle.** Code does the finding, tracking and checking; the AI only chooses, labels and extracts. The AI never invents a selector or test data, and never decides that a check passed. A pass always comes from something the code measured: a page opened, a count went up, the site's own order data says "paid".

**A run, step by step**

1. **Intake.** In the web app you paste a URL and answer a few questions: do you own the site (or have written permission), what to test, which test account to use (or let the run create one), and whether it may place a test order.
2. **Safety checks.** The site must be on the workspace's allow-list. Production hosts, other domains and private addresses are blocked, down to each browser request. Secrets are kept in an encrypted vault and removed from logs, AI prompts and reports.
3. **Login gate.** Signed out, it opens every page that should need an account and checks that each one sends the visitor to sign in. A page that opens without signing in is a defect.
4. **Sign-in, with the Network and Console tabs watched.** It signs up with a generated account (or logs in with yours) and confirms it worked by opening a page behind the login. While signing up it checks what a tester checks in DevTools: a request carries the form's data (only the field names are recorded), the server accepts it, the password is not in any URL, it goes over HTTPS, and the console stays free of errors.
5. **The walk-through (site map → test cases → testing).** Before testing, it walks the site like a manual tester:
   - **Site map.** Every page is opened once and scrolled, and what is on it is recorded: headings, groups of cards (and under which heading), forms with each field (label, type, required), header links, footer links by group (Quick Links, Help & Support…), social and contact links, buttons, images without alt text, console errors. It notes what the profile asks for beyond the sign-up (mobile number, address…) and what checkout asks for, including the payment options. Saved as `site-map.md` / `site-map.json`.
   - **Test cases** written from the map: each page opens for a signed-in user; each link works; social links reach the business's profile; phone and email links are well formed; a card opens its page; forms refuse an empty submit and an invalid email; the profile shows the account's name and email and keeps what is saved after a reload. Saved as `test-cases.md` / `test-cases.json`.
   - **Testing.** Each case runs and is reported pass or fail, with an annotated screenshot for each failure.
   - **Reviewing the cases.** Copy `test-cases.json` to `playbooks/sites/<host>.cases.json` and edit it (remove, add or reword cases); later runs use that list instead of generating one. Forms that pay, place orders, delete or log out are never submitted by these cases.
6. **The journey.** For a site with a profile (see [Site profiles](#site-profiles-the-journey)), it follows the walk a person would take, for example:
   - Open each page once, scroll it, list its controls, and check its layout on a phone and on a desktop (nothing wider than the screen, no controls on top of each other).
   - Open products from the home page's sections.
   - Try every filter on a phone, a tablet and a desktop, and sort by price.
   - Search from the header, open the result, add it to the cart, and add a second item.
   - In the cart, press **+** and **−** and check that the quantity and the total follow.
   - Check out with the sign-up's name and email, and pay with a **test-mode** gateway (see [Payments](#payments-test-mode-only)).
   - Check the orders page, Track order and Need help, every footer link, the profile menu, then log out.
7. **Exploring the rest.** On any site (with or without a profile) it can act on every link, button, tab, menu and form once, including hidden ones (hover menus, three-dot menus, shadow DOM, iframes). Each control is labeled with what it does (login, add to cart, filter, logout…) by rules first, the model only when needed, and lessons from earlier runs.
8. **Checks after every action.** HTTP errors, console errors, error messages on screen, pages that do not open, and site-specific rules (playbooks for sign-up, login and shops).
9. **Cross-browser grid.** The pages the run visited are opened in Chromium, Firefox and WebKit at several screen sizes at the same time, each in its own sandbox.
10. **Results.** Defects, reports and the state graph are saved, and what the run learned about the site is stored for the next run.

**What you get**

| Result | Where |
|---|---|
| Live view of the browser, every step, network calls with payloads | Web app, while the run is going |
| Each defect with an annotated screenshot, expected vs actual, steps, network and console evidence | Web app → **Bug report** tab |
| One PDF with every defect, the security findings and the UI review | **Download full report (PDF)**. A red dot on the button means a new report is ready; it goes away once you download it. |
| Jira tickets | **Push to Jira** (Settings → Jira) |
| `site-map.md` (what is on each page), `test-cases.md` (each case with its steps, expected result and outcome) | next to the report |
| `report.md`, `report.json`, `graph.json` (every page, its controls and what was done with each), `decisions.jsonl` | `runs-web/<session>/explore/` (web) or `runs/explore-<time>/` (command line) |
| HAR, screenshots, network log | `runs-web/<session>/` |
| What the run learned (element labels, verified results, findings) | Postgres (`app_kn_*` tables); reused by the next run on the same site |

**Runs recover instead of failing.** Pages are retried when a host is waking up, a covered button gets the click delivered directly, a step that cannot be done is skipped with the reason, and the time limit ends with a report of everything checked so far.

## What kinds of websites it works on

| Site | What to expect |
|---|---|
| Online shops (like the beta site it was built on) | Full journey: sign-up, catalogue, filters, search, cart, test-mode checkout, orders, footer, profile |
| Any site with a sign-up or login (SaaS, portals, booking, transport, education…) | Login gate, sign-up / login, every page and control explored, forms filled with generated data, HTTP and console errors, layout on phone and desktop, cross-browser grid. A journey made for that site can be added as a site profile. |
| Very large public sites (Amazon, Flipkart…) | Only with the owner's permission. They block automated browsers and have thousands of pages, so a run covers a bounded part (limits on steps, depth and minutes). |
| Production sites with real payments | Refused. Card details are typed only when the site's own code proves Razorpay test mode. |

## Set it up on your computer

These steps are for Windows (PowerShell). On macOS or Linux the commands are the same except where noted.

### 1. Install the tools

| Tool | Version | Why |
|---|---|---|
| [Git](https://git-scm.com/downloads) | any | to get the code |
| [Node.js](https://nodejs.org/) | **24 or newer** (`node -v`) | runs everything (TypeScript through `tsx`) |
| [Docker Desktop](https://www.docker.com/products/docker-desktop/) | recent | Postgres, Redis, the evidence store and the run sandboxes |
| An AI model (optional) | | [Ollama](https://ollama.com/) locally, or any OpenAI-compatible API (Gemini free tier works). Without one, rules do the labeling. |

### 2. Get the code and install the packages

```powershell
git clone https://github.com/AreenSharma8/QA-Orchestrator.git
cd QA-Orchestrator
npm install
npx playwright install chromium firefox webkit
```

`npm install` installs every workspace at once (`apps/*`, `packages/*`, `demo-app`). The main packages: Playwright (browsers), Fastify (API), Next.js and Tailwind (web app), BullMQ and ioredis (run queue), pg (Postgres), `@faker-js/faker` (test data), `yaml` (site profiles), and `tsx` with TypeScript.

### 3. Start the databases

Start Docker Desktop first, then:

```powershell
docker compose up -d
docker compose ps
```

This starts Postgres on `127.0.0.1:15432` (database `qa`), Redis on `127.0.0.1:6379` and the S3 evidence store on `127.0.0.1:8333`. The database tables are created by the API on its first start. Postgres keeps its data in the Docker volume `pgdata`, so it survives restarts. There is no database folder in the repository.

### 4. Create your settings file

```powershell
Copy-Item .env.example .env
node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"
```

Open `.env` and set at least:

```ini
DATABASE_URL=postgres://postgres:qa_local_only@127.0.0.1:15432/qa
REDIS_URL=redis://127.0.0.1:6379
APP_ORIGIN=http://localhost:3000
QA_VAULT_KEY=<the 64 characters printed above>
QA_WEB_RUN_LIMIT_S=1800
```

Then the AI model (`QA_LLM_BASE_URL`, `QA_LLM_MODEL`, `QA_LLM_API_KEY`; examples are in `.env.example`) and check it:

```powershell
npm run ai:check
```

`.env` is git-ignored: never commit it. `QA_WEB_RUN_LIMIT_S=1800` gives a run 30 minutes, which a full journey with sign-up and payment needs.

### 5. Build the sandbox image and check the code

```powershell
npm run build:runner
npm run typecheck
```

### 6. Run the web app

Open two terminals in the project folder.

**Terminal 1: the API server** (also runs the browser jobs). It reads `.env`:

```powershell
npm run serve -- --port 8080
```

**Terminal 2: the web app:**

```powershell
npm run web:dev
```

Open **http://localhost:3000**. The first visit creates the owner account; later visitors can sign up (`QA_SIGNUP=off` allows invites only). To run browser jobs in a separate process instead, set `QA_WEB_WORKER=0` for the API and start `npm run worker` in a third terminal.

### 7. Your first run

1. Click **+ New session** and paste the site's address.
2. Tick **Yes, I confirm** (you own the site or have written permission).
3. Choose what to test, for example **Explore every control (AI QA engine)**.
4. Test account: **Skip** lets the run create its own account; **Add account** uses yours (stored encrypted).
5. Checkout: **No**, **Cash on Delivery only**, or **a payment gateway in test mode**.
6. **Send answers**, check the plan, and click **Start run**.
7. Watch the **Browser** and **Network** tabs. When it finishes, open **Bug report** and download the PDF.

## Command line

Explore a site from the terminal (reports go to `runs/explore-<time>/`):

```powershell
npx tsx apps/cli/src/cli.ts explore https://your-site.example --authorized-by "Owner of your-site.example" --sign-in signup --orders test --max-minutes 25
```

Add `--survey` for the walk-through (site map, test cases, testing; the web app always does it). Useful options: `--sign-in account --login-email <email> --login-password-env <VARIABLE>` (log in with your account; the password is read from that environment variable), `--orders off|cod|test|auto`, `--no-ai`, `--no-logout`, `--max-steps`, `--max-depth`, `--replay <run folder>`. Ctrl+C stops at the next step and still writes the reports. `qa knowledge sites | labels <domain> | label … | export` shows and corrects what was learned.

Other commands: `run` (repository pipelines), `pr` (only the checks a pull request can affect), `discover` and `catalog` (approved test catalogs), `visual approve` (screenshot baselines), `browsers` (which browsers are usable here). Run `npx tsx apps/cli/src/cli.ts` with no command to see them all.

A demo app with seeded bugs (local, not isolated):

```powershell
npm run demo -- --start --allow-private --authorized-by "my local demo"
```

## Site profiles (the journey)

A site profile is a YAML file in `playbooks/sites/<host>.yaml`, used automatically for runs on that host. It says which pages must need sign-in, and the walk to take. Example (see `playbooks/sites/foreverfrontend-sigma.vercel.app.yaml`):

```yaml
site: shop.example.com
# survey: false         # skip the walk-through for this site
require_sign_in: [/, /collection, /cart, /orders, /profile]
journey:
  - visit: [/, /collection, /about, /contact]
  - open_items: { section: "latest collection", count: 2 }
  - filters: { path: /collection, sizes: [phone, tablet, desktop] }
  - sort: { path: /collection }
  - search: { open_result: true, add_to_cart: true }
  - add_to_cart: { from: /collection, another: true }
  - cart: { quantity: true }
  - checkout: { payment: [razorpay], phone: "9999999999" }
  - orders: {}
  - footer: {}
  - profile: { links: ["my profile", "orders"] }
explore_rest: false
```

Each step type is generic: it finds what it needs from the page's structure and names, so the same steps work on other shops. A site without a profile is still explored control by control.

## Payments: test mode only

- A card is typed only when the site's own code contains a Razorpay **test** key (`rzp_test_`) and no live key. Otherwise the payment step is skipped with the reason.
- It chooses **Cards** and types Razorpay's domestic test cards: Visa `4386 2894 0766 0153` first, then Mastercard `5267 3181 8797 5449`. It checks the card box holds that number, and uses a future expiry, CVV `123`, and the sign-up's name and email.
- Test mode sends no SMS: the run clicks **Skip OTP** when offered, otherwise enters `123456`.
- A confirmation screen never counts as a pass. The step passes only when the site's own order data shows the new order as **paid**. An order shown as "placed" while unpaid is reported as a defect of the site.
- Change the values with `QA_RAZORPAY_TEST_*` and `QA_TEST_PHONE` in `.env`.

## Tests

```powershell
$env:TEST_DATABASE_URL="postgres://postgres:qa_local_only@127.0.0.1:15432/qa_test"; npm test
```

Tests use their own database (`qa_test`), **never** the dev database `qa`. The explore engine's tests (`tests/explore-*.test.ts`) run against a local fixture shop with sign-up, filters, a cart with + and −, and a fake Razorpay window. Tests that need Docker, Redis or installed browsers skip with the reason when those are missing.

## Main settings (`.env`)

| Setting | Purpose |
|---|---|
| `QA_LLM_BASE_URL`, `QA_LLM_MODEL`, `QA_LLM_API_KEY` | Vision model (OpenAI-compatible). `QA_LLM_FAST_*` for the optional text model; `QA_LLM_RPM` / `_TPM` / `_RPD` for free-tier limits |
| `DATABASE_URL`, `REDIS_URL`, `QA_VAULT_KEY`, `APP_ORIGIN` | Web app database, queue and live stream, vault key, UI origin |
| `QA_WEB_RUN_LIMIT_S` | Time limit per web run (default 900; 1800 recommended for full journeys) |
| `QA_PRODUCTION_HOSTS` | Production sites every run refuses |
| `QA_TEST_PHONE`, `QA_RAZORPAY_TEST_*` | Phone number for delivery forms and Razorpay; test card values |
| `QA_KNOWLEDGE_DB` | Knowledge file for command-line runs without `DATABASE_URL` (SQLite) |
| `QA_SIGNUP=off` | Turn self-service sign-up off (invites only) |
| `QA_GRID=0` | Turn the cross-browser grid off for every workspace |
| `QA_SCHEDULER=0`, `QA_SCHEDULE_TICK_S` | Turn monitoring schedules off; how often due schedules are checked |
| `QA_BROWSER_SERVERS`, `QA_BROWSERSTACK_*`, `QA_LT_*` | Remote browsers and cloud device providers |
| `OIDC_ISSUER`, `OIDC_CLIENT_ID`, `OIDC_CLIENT_SECRET` | Single sign-on |

## Troubleshooting

| Problem | Fix |
|---|---|
| `ECONNREFUSED 127.0.0.1:15432` | Docker is not running: start Docker Desktop, then `docker compose up -d` |
| Port 8080 or 3000 already in use | Stop the old server (`Get-NetTCPConnection -LocalPort 8080` shows its process), then start again |
| A run stops before the last steps | Raise `QA_WEB_RUN_LIMIT_S` |
| Every page "sends the user to /login" | Sign-in did not work; the journey's steps are skipped with that reason. Check the account or use **Skip** so the run creates one. |
| AI check fails | Check `QA_LLM_*` with `npm run ai:check`; runs still work with rules only |

## Repository layout

| Path | Purpose |
|---|---|
| `apps/web/` | Next.js UI: workspace (chat, live browser and grid, network, bug reports), run history, exported tickets, knowledge, settings |
| `apps/api/` | Fastify API: accounts, workspaces, SSO, vault, intake, chat, runs and live stream, schedules, Jira, PDFs |
| `apps/worker/` | Run worker: queued runs, the cross-browser grid, alerts, recovery of stalled runs |
| `apps/cli/` | Command line: `explore`, `knowledge`, `run`, `pr`, `discover`, `catalog`, `visual`, `browsers`, `serve`, `worker` |
| `packages/runner/src/explore/` | The explore engine: listing controls, page fingerprints, the state graph, labeling, test data, playbooks, site journeys, learning, reports |
| `packages/runner/` | Browser runs, AI agent, resilient navigation, browser targets, cross-browser grid, sandboxes, annotated screenshots |
| `packages/core/` | Domain model: scope and production guard, action policy, run states, redaction, scoring |
| `packages/data/` | Postgres migrations and stores (including the knowledge store), Redis queue, vault, evidence storage |
| `packages/ai/` | Model client with tiers and free-tier limits |
| `packages/reports/` | Jira drafts and export, HTML and PDF reports |
| `playbooks/` | Checks for sign-up/login and shops; `sites/` holds site profiles |
| `docker/`, `docker-compose.yml` | Runner image; Postgres, Redis and the S3 store |
| `tests/` | Unit, integration and end-to-end tests with a fixture site |
| `docs/` | Roadmap, status, architecture notes, tech stack |
