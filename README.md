# Doppel – Monthly Payment Reminders

Reminds users to pay household staff (cook, cleaner, driver, dog-walker) and bills (rent, electricity) every month.

**Read the design first: [DESIGN.md](./DESIGN.md)**

## Run it

Needs Node 22+ and Docker.

```bash
npm install
docker compose up -d        # Postgres on localhost:5544
npm run migrate
npm test                    # 13 tests: scheduling maths + full API/scheduler/worker flows

# three processes, three terminals
npm run api                 # http://localhost:3000
npm run scheduler           # every 30s: find due reminders, enqueue them
npm run worker              # every 2s: send queued reminders (console provider)
                            # FAIL_RATE=0.3 npm run worker  -> simulate a flaky vendor
```

## Try it

```bash
# sign up
curl -s -X POST localhost:3000/v1/users -H 'content-type: application/json' \
  -d '{"name":"Mukul","phone":"+919800000001","channels":["push","whatsapp"]}'
# -> copy "id" into U
U=<user-id>

# add the cook's salary, due on the 5th, remind 2 days before and on the day
curl -s -X POST localhost:3000/v1/obligations -H "x-user-id: $U" -H 'content-type: application/json' \
  -H 'idempotency-key: cook-salary-001' \
  -d '{"kind":"cook","label":"Cook salary","payee_name":"Ramesh","amount_minor":800000,"due_day":5,"remind_offsets":[2,0]}'

# this month at a glance
curl -s localhost:3000/v1/cycles -H "x-user-id: $U"

# paid the cook for December -> remaining December reminders are cancelled
curl -s -X PUT localhost:3000/v1/obligations/<id>/cycles/2026-12 -H "x-user-id: $U" \
  -H 'content-type: application/json' -d '{"status":"paid"}'
```

## Layout

```
src/
  schema.sql        tables + indexes
  schedule.ts       pure date maths: next reminder time (timezones, month-end, DST)
  validation.ts     Zod schemas for every input
  app.ts            REST API (CRUD, cycles, dashboard) + error handling
  jobs.ts           scheduler tick + worker tick (the core of the system)
  provider.ts       notification channel interface (console stub)
  run-*.ts          process entrypoints
test/
  schedule.test.ts  date edge cases
  api.test.ts       end-to-end: create -> schedule -> send -> pay -> stop
```
