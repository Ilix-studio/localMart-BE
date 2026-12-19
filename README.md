# localMart-BE

Express 5 + TypeScript API for the Local Mart customer, merchant, driver, farmer and admin apps. Data lives in MongoDB, accessed through Mongoose 9.

## Database setup (local)

There is no local database: development uses MongoDB Atlas. In `.env`, with the database name after the host:

```
MONGODB_URI=mongodb+srv://USER:PASS@cluster0.xxxxx.mongodb.net/localmart
```

```bash
npm install
npm run db:seed        # admin accounts (SEED_* in .env) + demo catalogue + starter banners
npm run dev
```

Atlas must allow your IP (Network Access). Every Atlas cluster is a **replica set**, which checkout needs: it runs in transactions, and MongoDB only has transactions on a replica set. Without a database name in the URL, Atlas uses one called `test`. To browse the data, connect [MongoDB Compass](https://www.mongodb.com/products/compass) to the same URL.

| Script | What it does |
| --- | --- |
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

- `Product` is the shared catalogue. An admin creates, edits and retires products (`/api/products`), and lists every product on sale, out-of-stock ones too, with `GET /api/products/admin/catalog` (the public list hides those in live mode unless asked with `includeSoldOut=true`, which the customer app's coming-soon grocery shelf uses). The price and stock on a product's rows are Local Mart's own, fed by the warehouse (`/api/catalog/wms/stock`).
- A shop sells a catalogue product through its own `Listing`, at its own price and stock (`ListingVariant` per size). Merchants browse `GET /api/products/merchant/catalog`, then list, change, adjust and remove their offers under `/api/products/merchant/stock/:productId`.
- A merchant can propose a product the catalogue lacks (`/api/products/merchant/proposals`). It stays `pending`, hidden from shoppers and other shops, until an admin approves it (`PATCH /api/products/:productId/approval`; the queue is `GET /api/products/admin/proposals`). Approved, any shop may list it.
- `GET /api/products/:productId` returns `sellers`; the shopper picks one, and `POST /api/cart/items` takes its `sellerId` (`null` for Local Mart). Without one, the only seller with stock is used, or the reply asks the shopper to pick. Checkout holds each line's stock from its seller and makes one order per seller.

### Images (Cloudinary)

Product images and partner documents are hosted on Cloudinary. Set `CLOUDINARY_CLOUD_NAME`, `CLOUDINARY_API_KEY` and `CLOUDINARY_API_SECRET` in `.env` (Cloudinary dashboard, Product Environment Credentials); without them uploads return 503. Files go through `multer` in memory and are streamed up, never written to disk (`src/config/multerConfig.ts`, `helperUpload.ts`).

- `POST /api/products/images` (admin, multipart field `images`, up to 5 JPG/PNG/WebP under 5 MB) returns `[{ url, publicId }]`. Put the `url` in a product's `image`.
- `DELETE /api/products/images?publicId=…` (admin) removes one.
- `POST /api/banners/images` (admin) is the same for banner pictures, in their own folder.

### Email (Resend)

Email goes out through [Resend](https://resend.com), from the `localmart.live` domain (verified in Resend > Domains). Set `RESEND_API_KEY` in `.env` (Resend > API Keys); without it sending answers 503. The sender is `Local Mart <noreply@localmart.live>` unless `EMAIL_FROM` names another address on a verified domain.

- `sendEmail({ to, subject, html, text?, replyTo? })` in `src/services/email.service.ts` sends one and returns Resend's id. It throws 503 when email isn't set up and 502 when Resend refuses it, so when the email is a side effect of a request (an order confirmation, say), catch and log rather than failing the request.
- **Favourite shops and routing**: `GET /api/customers/shops?q=&lat=&lng=` searches shops, `GET /api/customers/me/favourites`, `PUT|DELETE /api/customers/me/favourites/:merchantId`. In `cart.service`, adding an item with no `sellerId` that several shops stock goes to a favourite, else the nearest open shop to the customer's door (`addressId` or the newest pinned address), else the shopper is asked to pick (400 with the choices).
- **Driver dispatch** (`src/services/dispatch.service.ts`): when a merchant marks an order `ready`, it is offered to one online, free driver at a time, nearest to the shop first (position stored from `GET /drivers/me/deliveries?lat=&lng=`), for `OFFER_SECONDS` (30). `POST /api/drivers/me/deliveries/:id/reject` (an offer, an open delivery, or one accepted but not collected) or a timeout (swept every 5 s by `startDispatchSweeper`) adds the driver to the order's `rejectedDriverIds` and offers it to the next. With no one left it opens to every online driver not in that list. Offers and pushes go to `DeviceToken`s of merchants and drivers (`POST /api/notifications/token`, FCM, Android channel `orders`). `POST /api/notifications/test` sends the caller's own phones a test alert and answers with what FCM did (`devices`, `sent`, `failed`, `errors`), and each app has a button for it; `test/order-journey.test.ts` runs one order from checkout to delivered and checks every phone's alerts.
- Merchant password reset: `POST /api/merchants/password/forgot` `{ email }` emails a 6-digit code (always answers 200, so it can't reveal which emails have accounts; 503 when `RESEND_API_KEY` is unset), and `POST /api/merchants/password/reset` `{ email, code, newPassword }` sets the password. Only an HMAC of the code is stored (`passwordReset` on the merchant); it lasts 15 minutes, allows 5 wrong guesses and is single-use. Existing sessions stay signed in until their token expires. Drivers and farmers get it by passing `passwordReset: true` to `createPartnerRouter`.
- `npm run email:test -- you@example.com` sends a test email, to check the key and the domain.
- The client is in `src/config/resend.ts`. It reads `RESEND_BASE_URL`, so tests can point it at a fake server instead of the real API.

### Banners

The promotional banners on the customer app's home screen (`Banner`: `image` (with its `color`) or `design`, `title`, `description`, `offerText`, the optional `titleColor` / `descriptionColor` / `buttonColor` ("#RRGGBB" the admin chose; null leaves the apps' automatic colours), `position`, `isActive`). Shoppers see the active ones, lowest `position` first. To take one down for a while, set `isActive: false` rather than deleting it.

A banner shows exactly one of a picture (`image`, an http(s) URL) or a **design**. A picture carries its `color` ("#RRGGBB", the average colour of its left side, where the text sits), which the admin app reads from the picture and sends with it; the customer app picks dark or light text for it and tints its category boxes with it. A colour can't go with a design, and a new picture sent without one drops the old picture's. The **design** (`design: { theme, art }`) is what the customer and admin apps draw in code when there is no picture. `theme` is one of `BANNER_THEMES` (colours) and `art` one of `BANNER_ARTS` (an icon set), both in `src/validators/banner.validator.ts`. They are a closed set, so whatever fills them in (an admin, or Claude through `POST /api/banners/generate`) can't send anything the apps can't draw. A new key also needs a line in `THEME_HINTS` / `ART_HINTS` (`src/services/bannerWriter.service.ts`) so Claude knows what it looks like. Adding a key means adding its colours or icons to both apps too (CustomerApp `bannerThemes` and `banner-art.tsx`, localMart-Admin `src/lib/banner-design.ts`); until they have it, they draw the defaults. `npm run db:seed` adds four starter designed banners outside production.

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

### Locations and delivery trips

Shops and doors carry GPS positions, stored as GeoJSON points (`[longitude, latitude]`, `geoPoint` in `src/models/shared/fields.ts`) with the accuracy the phone reported:

- **Shop** (`Merchant.location`): set only by the shop photo. The merchant app takes the photo in its own camera (no gallery) and reads GPS at the shutter. `POST /api/merchants/me/shop/photo` (approved merchant, multipart: `photo` plus `lat`, `lng`, `accuracy`, `mocked`) is refused outside 10:00 to 17:00 India time by the server's clock (`requireShopPhotoHours`, before the file is read), and refuses a fix that is outside India, less precise than 50 m or from a mock-location app (`checkFix` in `src/utils/geo.ts`). The photo goes to Cloudinary (503 without it) and replaces the old one. `GET /api/merchants/me/shop` returns `photoUrl`, `photoTakenAt` and `location`. The rules are in `src/services/shop.service.ts`.
- **Account deletion** (`DELETE /api/customers/me`): removes the customer, their addresses and cart, and the Firebase sign-in, in one transaction (`deleteCustomerAccount`, `customer.service.ts`). Orders and payments stay for accounting, with the address snapshot (label, street, door pin) overwritten; unpaid checkouts are cancelled. Answers 409 while an order is with a shop or a driver.
- **Door** (`Address.location`): the customer pins it standing there, either when adding the address (`lat`, `lng`, `accuracy`, `mocked` with `POST /api/customers/me/addresses`) or later (`PATCH /api/customers/me/addresses/:id/location`). Indoors GPS is weaker, so the limit is 100 m. Checkout copies it onto each order (`Order.addressLocation`), like the rest of the address.
- **Trips** (`src/services/route.service.ts`): `GET /api/drivers/me/deliveries?lat=&lng=` (the driver's position, optional) gives each delivery its `pickup` (and `shopPhotoUrl`), its `trip` (`toShop`, `toCustomer` as `{ km, minutes }`, and `etaMinutes` to the door) and Google Maps `navigation` links. With the driver's position, waiting deliveries come quickest-to-finish first. The door's exact position and link go only to the driver carrying the delivery.

There is no road-routing service. A leg's road distance is the straight line (haversine) times a detour factor (1.45 under 1 km, 1.35 under 5 km, 1.25 beyond), and its time is that at the average two-wheeler speed for the hour in India (16 km/h in the morning rush, 15 in the evening, 20 at midday, up to 28 at night). A trip adds 3 minutes at the shop, 4 at the door, and a wait at the shop while the order is still being packed (15 minutes from `placed`, 10 from `accepted`, 5 from `packing`). The actual shortest road is left to Google Maps, which the driver opens with the exact coordinates (`travelmode=two-wheeler`). To use real road data (Google Routes, a self-hosted OSRM), replace `estimateLeg` and keep its shape. `test/route.test.ts` covers the arithmetic without a database.

## Tests

`npm test` runs the integration tests in `test/` with Node's test runner: the real app (middleware, routes, error handling) on a throwaway port, against a real MongoDB database. Point them at a disposable one; they empty it between tests, and refuse to run unless its name contains `test`. Use a separate database on the Atlas cluster, never the `localmart` one:

```bash
MONGODB_URI_TEST="mongodb+srv://USER:PASS@cluster0.xxxxx.mongodb.net/localmart_test" npm test
```

Razorpay, Cloudinary (in `test/delivery-location.test.ts`) and the shop photo hours are mocked; nothing leaves the machine. A local MongoDB replica set works too, e.g. `MONGODB_URI_TEST="mongodb://127.0.0.1:27017/localmart_test?directConnection=true"`. `npm run typecheck` type-checks `src/` and `test/` together.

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
