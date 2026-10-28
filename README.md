# localMart-BE

Express 5 + TypeScript API for the Local Mart customer, merchant, driver, farmer and admin apps. Data lives in MongoDB, accessed through Mongoose 9.

## Database setup (local)

MongoDB runs in Docker (Docker Desktop must be running):

```bash
npm install
npm run db:up          # starts MongoDB on 127.0.0.1:27017 (docker-compose.mongo.yml)
npm run db:seed        # admin accounts (SEED_* in .env) + demo catalogue + starter banners
npm run dev
```

In `.env`:

```
MONGODB_URI_LOCAL=mongodb://127.0.0.1:27017/localmart?directConnection=true
```

The container is a single-node **replica set**, because checkout runs in transactions and MongoDB only has transactions on a replica set. `directConnection=true` tells the driver to talk to that one node. To browse the data, connect [MongoDB Compass](https://www.mongodb.com/products/compass) to the same URL.

| Script | What it does |
| --- | --- |
| `npm run db:up` | Starts the local MongoDB container and waits until it takes writes |
| `npm run db:down` | Stops it. The data stays in the `mongo-data` volume; add `-v` to the compose command to wipe it |
| `npm run db:seed` | Idempotent seed of admins, the demo catalogue and banners (local) |

There are no migrations. The collections and their indexes are declared one file per model in `src/models/` (`Product.ts`, `Order.ts`, …), and the server builds any missing index when it starts. The schema holds the field rules (allowed status values, non-negative prices and stock, rating 0–5), on creates and updates alike; rules that span fields (Rx only in medicine, a banner's picture or design) are checked by the services.

## Code layout

The layout follows `honda_site/server3`: routes wire controllers, controllers call services or query a model, and each collection is one model file.

| Layer | Folder | Does |
| --- | --- | --- |
| Routes | `src/routes/` | Paths, and who may call them (`protect`, `authorize`, `requireWmsKey`). They only wire controllers; no handler is written in a route file |
| Controllers | `src/controllers/` | One `asyncHandler` per endpoint, under a `@desc` / `@route` / `@access` comment. Check the input (a Zod schema from `src/validators/` through `parseRequest`, or plain checks), call a service or query a model, and reply with `res.status(n).json({ success: true, message?, count?, data, meta? })` (`count` on lists, `meta` on paged ones) |
| Services | `src/services/` | Business rules (ownership, stock, pricing, payment state) and the queries behind them, run on the models directly. The service that owns a collection holds the queries others share: stock takes in `product.service` and `listing.service`, order reads in `order.service`, payment reads in `checkout.service`. A query that can run inside a transaction takes the session as its last argument (`db?: Db`) |
| Models | `src/models/` | One file per collection: the row interface (`IProduct`, what the code reads, with `id`), the schema, its indexes, and the model as the default export (`import Product from "../models/Product"`). Shared field definitions are in `shared/`, the list of models (indexes at start-up, emptying the test database) in `index.ts`, and `toRow` / `transaction` in `db.ts` |

Errors are thrown, never written by hand: `throw ErrorResponse.notFound("Order not found")`, or `new ErrorResponse(message, status, ERROR_CODES.X)` for a status and code without a helper (`src/utils/errorResponse.ts`). `src/middleware/errorMiddleware.ts` turns every error, including Zod, Mongoose and MongoDB ones, into `{ success: false, message, code, details?, requestId, stack }`. The apps branch on `code`, so keep it when changing a message.

Ids are UUID strings kept in `_id`, as they were in Postgres, so the apps see no difference. Reads use `.lean()` and `toRow` turns `_id` into `id`.

### How the data is kept consistent

- A product's sizes, a listing's sizes and an order's items live inside their document, so changing them is one atomic write.
- Stock is taken with a conditional update (`stockCount >= quantity` in the filter, `$inc` to take it), so two buyers can never both take the last one.
- Checkout, payment and stock syncs that touch several documents run in a transaction (`transaction()` in `src/models/db.ts`). When two transactions write the same document, MongoDB aborts one and Mongoose re-runs it, so a transaction's body must only touch the database.
- Order numbers (`#1039`) come from a `counters` collection, reserved outside the checkout transaction; a failed checkout can leave a gap, as a Postgres sequence did.
- Prices are stored in rupees and always summed in whole paise (`src/utils/money.ts`).

### Catalogue and sellers

- `Product` is the shared catalogue. An admin creates, edits and retires products (`/api/products`). The price and stock on a product's rows are Local Mart's own, fed by the warehouse (`/api/catalog/wms/stock`).
- A shop sells a catalogue product through its own `Listing`, at its own price and stock (`ListingVariant` per size). Merchants browse `GET /api/products/merchant/catalog`, then list, change, adjust and remove their offers under `/api/products/merchant/stock/:productId`.
- A merchant can propose a product the catalogue lacks (`/api/products/merchant/proposals`). It stays `pending`, hidden from shoppers and other shops, until an admin approves it (`PATCH /api/products/:productId/approval`; the queue is `GET /api/products/admin/proposals`). Approved, any shop may list it.
- `GET /api/products/:productId` returns `sellers`; the shopper picks one, and `POST /api/cart/items` takes its `sellerId` (`null` for Local Mart). Without one, the only seller with stock is used, or the reply asks the shopper to pick. Checkout holds each line's stock from its seller and makes one order per seller.

### Images (Cloudinary)

Product images and partner documents are hosted on Cloudinary. Set `CLOUDINARY_CLOUD_NAME`, `CLOUDINARY_API_KEY` and `CLOUDINARY_API_SECRET` in `.env` (Cloudinary dashboard, Product Environment Credentials); without them uploads return 503. Files go through `multer` in memory and are streamed up, never written to disk (`src/config/multerConfig.ts`, `helperUpload.ts`).

- `POST /api/products/images` (admin, multipart field `images`, up to 5 JPG/PNG/WebP under 5 MB) returns `[{ url, publicId }]`. Put the `url` in a product's `image`.
- `DELETE /api/products/images?publicId=…` (admin) removes one.
- `POST /api/banners/images` (admin) is the same for banner pictures, in their own folder.

### Banners

The promotional banners on the customer app's home screen (`Banner`: `image` or `design`, `title`, `description`, `offerText`, `position`, `isActive`). Shoppers see the active ones, lowest `position` first. To take one down for a while, set `isActive: false` rather than deleting it.

A banner shows exactly one of a picture (`image`, an http(s) URL) or a **design** (`design: { theme, art }`), which the customer and admin apps draw in code for when there is no picture. `theme` is one of `BANNER_THEMES` (colours) and `art` one of `BANNER_ARTS` (an icon set), both in `src/validators/banner.validator.ts`. They are a closed set, so whatever fills them in (an admin, or Claude through `POST /api/banners/generate`) can't send anything the apps can't draw. A new key also needs a line in `THEME_HINTS` / `ART_HINTS` (`src/services/bannerWriter.service.ts`) so Claude knows what it looks like. Adding a key means adding its colours or icons to both apps too (CustomerApp `bannerThemes` and `banner-art.tsx`, localMart-Admin `src/lib/banner-design.ts`); until they have it, they draw the defaults. `npm run db:seed` adds four starter designed banners outside production.

| Route | Who | Does |
| --- | --- | --- |
| `GET /api/banners` | Public | Active banners, in order (paged, `limit` ≤ 50) |
| `GET /api/banners/:bannerId` | Public | One active banner; a hidden one is 404 |
| `GET /api/banners/admin?isActive=` | Admin | Every banner, or only shown or hidden ones |
| `GET /api/banners/admin/:bannerId` | Admin | Any banner, to edit |
| `POST /api/banners` | Admin | Create (`title` and one of `image` or `design` required) |
| `PATCH /api/banners/:bannerId` | Admin | Change any field; `null` clears `description` or `offerText`. To switch between a picture and a design, send the new one and `null` for the other |
| `DELETE /api/banners/:bannerId` | Admin | Delete for good (the Cloudinary picture stays) |
| `GET /api/banners/festivals` | Admin | Indian festivals with a ready-made banner each (`src/data/festivals.ts`) |
| `POST /api/banners/generate` | Admin | Claude writes a draft `{ title, description?, offerText?, design }` from `{ prompt, festival?, draft? }`. Nothing is saved |

**Writing banners with Claude.** `POST /api/banners/generate` sends the admin's request to the Claude API, with the festival's details (when, where, what people buy) and the current form, and gets back a draft as structured output. The draft goes through the same rules as a create, so it can always be saved. Set `ANTHROPIC_API_KEY` in `.env` (Claude Console, API keys); without it the route answers 503. The model is `claude-opus-5-5` unless `ANTHROPIC_MODEL` names another (for example `claude-sonnet-5-5`, cheaper). Each draft is one paid API call, so the route has its own rate limit (30 per 15 minutes per IP). The prompt and the theme and art descriptions Claude chooses from are in `src/services/bannerWriter.service.ts`; the tests run against a fake Claude server, never the real API.

## Tests

`npm test` runs the integration tests in `test/` with Node's test runner: the real app (middleware, routes, error handling) on a throwaway port, against a real MongoDB database. Point them at a disposable one; they empty it between tests, and refuse to run unless its name contains `test`. With `npm run db:up` running:

```bash
MONGODB_URI_TEST="mongodb://127.0.0.1:27017/localmart_test?directConnection=true" npm test
```

Razorpay is mocked; nothing leaves the machine. `npm run typecheck` type-checks `src/` and `test/` together.

## Local vs production database

`src/config/database.ts` picks the database for the server and the seed script.

| | Local | Production |
| --- | --- | --- |
| Selected by | default, or `DB_TARGET=local` | `NODE_ENV=production`, or `DB_TARGET=production` |
| URL variable | `MONGODB_URI_LOCAL` | `MONGODB_URI_PRODUCTION` |
| Fallback | `MONGODB_URI` | `MONGODB_URI` (what Cloud Run sets) |

Production refuses a `localhost` URL, so a laptop can't run production commands against the wrong database. The server logs `[local]` or `[production]` plus the host on startup.

### MongoDB Atlas (production database)

1. Create a cluster in [MongoDB Atlas](https://cloud.mongodb.com) (the free M0 tier works). Every Atlas cluster is a replica set, so transactions work.
2. Under Database Access, add a database user; under Network Access, allow the server's IP (or Cloud Run's egress).
3. Copy the connection string (Connect → Drivers) and add the database name, e.g. `mongodb+srv://USER:PASS@cluster0.xxxxx.mongodb.net/localmart?retryWrites=true&w=majority`.
4. Put it in `.env` as `MONGODB_URI_PRODUCTION` to work on production from your Mac, and set `MONGODB_URI` to it on the host (Cloud Run).

```bash
npm run db:seed:prod       # seed once (needs the explicit confirm built into the script)
```

The server builds the indexes itself on its first start; there is nothing to migrate.
