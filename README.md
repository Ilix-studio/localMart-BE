# localMart-BE

Express 5 + TypeScript API for the Local Mart customer, merchant and driver apps. Data lives in PostgreSQL, accessed through Prisma 7.

## Database setup (macOS)

```bash
brew install postgresql@17
brew services start postgresql@17
createdb localmart            # Homebrew's superuser is your macOS user
```

In `.env`:

```
DATABASE_URL_LOCAL=postgresql://<your-mac-username>@localhost:5432/localmart?schema=public
```

Then:

```bash
npm install            # also runs `prisma generate`
npm run db:migrate     # apply migrations (creates the tables)
npm run db:seed        # admin accounts (SEED_* in .env) + demo catalogue
npm run dev
```

| Script | What it does |
| --- | --- |
| `npm run db:studio` | Opens Prisma Studio, a browser GUI to browse and edit rows |
| `npm run db:migrate` | Creates and applies a migration after you edit `prisma/schema.prisma` |
| `npm run db:seed` | Idempotent seed of admins and the demo catalogue (local) |
| `npm run db:generate` | Regenerates the Prisma client into `src/generated/` (git-ignored) |

Rules the database enforces itself (Rx only in medicine, non-negative prices and stock, rating 0–5, valid status values) are `CHECK` constraints at the end of the init migration.

## Code layout

The tables are declared in `prisma/schema.prisma`. The catalog, cart, checkout and payment code is layered:

| Layer | Folder | Does |
| --- | --- | --- |
| Routes | `src/routes/` | Paths, and who may call them (`protect`, `authorize`, `requireWmsKey`) |
| Controllers | `src/controllers/` | Parse the request with a Zod schema from `src/validators/`, call a service, send the reply |
| Services | `src/services/` | Business rules: ownership, stock, pricing, payment state |
| Models | `src/models/` | Every database query, one file per table group. Each function takes an optional transaction (`db.ts`), so a service can make several commit together |

The older controllers (orders, merchant, driver, partner, customer) still query Prisma directly.

### Catalogue and sellers

- `Product` is the shared catalogue. An admin creates, edits and retires products (`/api/products`). The price and stock on a product's rows are Local Mart's own, fed by the warehouse (`/api/catalog/wms/stock`).
- A shop sells a catalogue product through its own `Listing`, at its own price and stock (`ListingVariant` per size). Merchants browse `GET /api/products/merchant/catalog`, then list, change, adjust and remove their offers under `/api/products/merchant/stock/:productId`.
- A merchant can propose a product the catalogue lacks (`/api/products/merchant/proposals`). It stays `pending`, hidden from shoppers and other shops, until an admin approves it (`PATCH /api/products/:productId/approval`; the queue is `GET /api/products/admin/proposals`). Approved, any shop may list it.
- `GET /api/products/:productId` returns `sellers`; the shopper picks one, and `POST /api/cart/items` takes its `sellerId` (`null` for Local Mart). Without one, the only seller with stock is used, or the reply asks the shopper to pick. Checkout holds each line's stock from its seller and makes one order per seller.

### Images (Cloudinary)

Product images and partner documents are hosted on Cloudinary. Set `CLOUDINARY_CLOUD_NAME`, `CLOUDINARY_API_KEY` and `CLOUDINARY_API_SECRET` in `.env` (Cloudinary dashboard, Product Environment Credentials); without them uploads return 503. Files go through `multer` in memory and are streamed up, never written to disk (`src/config/multerConfig.ts`, `helperUpload.ts`).

- `POST /api/products/images` (admin, multipart field `images`, up to 5 JPG/PNG/WebP under 5 MB) returns `[{ url, publicId }]`. Put the `url` in a product's `image`.
- `DELETE /api/products/images?publicId=…` (admin) removes one.

## Tests

`npm test` runs the integration tests in `test/` with Node's test runner: the real app (middleware, routes, error handling) on a throwaway port, against a real Postgres database. Point them at a disposable one; they migrate it and empty it between tests, and refuse to run unless its name contains `test`:

```bash
DATABASE_URL_TEST=postgresql://USER:PASS@localhost:5432/localmart_test npm test
```

Razorpay is mocked; nothing leaves the machine. `npm run typecheck` type-checks `src/` and `test/` together.

## Local vs production database

`src/config/database.ts` picks the database for the server **and** the Prisma CLI.

| | Local | Production |
| --- | --- | --- |
| Selected by | default, or `DB_TARGET=local` | `NODE_ENV=production`, or `DB_TARGET=production` |
| URL variable | `DATABASE_URL_LOCAL` | `DATABASE_URL_PRODUCTION` |
| Fallback | `DATABASE_URL` | `DATABASE_URL` (what Cloud Run sets) |

Production refuses a `localhost` URL, so a laptop can't run production commands against the wrong database. The server logs `[local]` or `[production]` plus the host on startup.

Run against production from your Mac (put the hosted URL in `.env` as `DATABASE_URL_PRODUCTION`):

```bash
npm run db:deploy:prod     # apply migrations
npm run db:seed:prod       # seed once (needs the explicit confirm built into the script)
npm run db:studio:prod     # browse production data (be careful, edits are live)
```

Cloud SQL from Cloud Run uses a socket URL:
`postgresql://USER:PASS@localhost/DB?host=/cloudsql/PROJECT:REGION:INSTANCE`

### Neon (production database)

The Neon project is linked through `neon.ts`. `neon env pull` writes `DATABASE_URL` (pooled) and `DATABASE_URL_UNPOOLED` (direct) into `.env`.

- The server uses the **pooled** URL (`DATABASE_URL_PRODUCTION`, else `DATABASE_URL`) over `pg` via the Prisma adapter.
- Migrations, seeding and Studio use the **direct** URL (`DATABASE_URL_UNPOOLED`) in production, because the pooler can't run migrations.
- On Cloud Run set `DATABASE_URL` to the pooled Neon URL.
- A free Neon compute suspends when idle, so the first request or migration after a pause can fail once with `P1001`. Retry it.
