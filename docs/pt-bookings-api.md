# PT bookings & Stripe Connect API

Server side of the trainer marketplace: availability, paid bookings, refunds, and
the moderation routes behind them. The app-side flow lives in
`oq-agile-athletes/docs/trainer-marketplace-go-live.md`.

## Money split

A session charge is a Stripe **destination charge** created on the platform
account:

```ts
stripe.paymentIntents.create({
  amount: amountPence,
  currency: 'gbp',
  application_fee_amount: platformFeePence,           // our commission
  transfer_data: { destination: connectAccountId },    // the coach
  metadata: { bookingId, trainerId, memberId },
})
```

`platformFeePence` is `PLATFORM_COMMISSION_PERCENT` of the session price, which
comes from the trainer's own `priceFrom`. Stripe splits at capture and pays the
coach out on their own schedule; we never hold their money.

## Routes

### Availability

| Route | Auth | Notes |
| --- | --- | --- |
| `GET /trainers/:id/availability` | public | Free future slots, session price, `acceptsPayments`, cancellation policy |
| `GET /trainers/me/availability` | trainer | All future slots including booked ones, for the editor |
| `PUT /trainers/me/availability` | trainer | Replace bookable slots; booked slots are preserved |
| `POST /trainers/me/availability` | trainer | Append slots without touching existing ones |
| `DELETE /trainers/me/availability/:slotId` | trainer | 409 if the slot is booked |

`PUT /trainers/availability` still works as an alias for older clients.

Slot input is validated: valid ISO timestamps, `endsAt` after `startsAt`, 15
minutes to 8 hours long, not in the past, no overlaps, max 200 per request.

### Bookings

| Route | Auth | Notes |
| --- | --- | --- |
| `GET /bookings/policy` | public | Cancellation terms + commission percent |
| `POST /bookings` | member | Claims the slot, creates the PaymentIntent, returns `clientSecret` |
| `POST /bookings/:id/confirm` | member | Reads the PaymentIntent and confirms; 202 while `processing` |
| `GET /bookings/me` | any | Both sides for a coach: sessions they sell and buy |
| `POST /bookings/:id/cancel` | member or trainer | Applies the refund policy |
| `POST /bookings/:id/abandon` | member | Member closed checkout — cancel intent, reopen slot |

Responses carry both `id` and `bookingId` (and `id`/`slotId` for slots) because
the app keys its lists off `id` while Mongo stores the prefixed names.

### Admin (`x-admin-key: $ADMIN_API_KEY`)

| Route | Purpose |
| --- | --- |
| `GET /admin/trainers` | Moderation queue, filterable by `published`/`verified`/`featured` |
| `PUT /admin/trainers/:trainerId/flags` | Set `verified`, `featured`, `published` |
| `GET /admin/trainers/:trainerId/bookings` | Bookings + gross and commission totals |
| `POST /admin/bookings/sweep` | Force the abandoned-checkout sweep |
| `POST /admin/trainers/purge-seed` | Delete demo trainer listings |
| `GET /admin/marketplace/health` | Stripe mode, webhook config, payable trainer count, seed leftovers |

Routes return 503 while `ADMIN_API_KEY` is unset, so they are closed by default.

## Double-booking

`POST /bookings` claims the slot with a single `findOneAndUpdate` that both
checks `available: true` and flips it false. Two members hitting the same slot
within milliseconds used to both pass a read-then-write check and both get a
PaymentIntent for one session; now the loser gets a 409. If PaymentIntent
creation then fails, the claim is rolled back so the slot isn't stranded.

## Refund policy

`services/bookingPolicy.ts`, driven by env:

| Situation | Refund | `refund_application_fee` |
| --- | --- | --- |
| Unpaid booking | intent cancelled, nothing charged | — |
| Trainer or platform cancels | 100% | true |
| Member cancels ≥ `BOOKING_CANCELLATION_WINDOW_HOURS` ahead | 100% | true |
| Member cancels inside the window | `BOOKING_LATE_CANCELLATION_REFUND_PERCENT` | false |

`refund_application_fee: false` on late cancellations is what keeps our
commission and takes the refund from the coach's balance. Refunds use
`reverse_transfer: true` so the money comes back out of the connected account
rather than the platform float. A failed refund returns 502 and leaves the
booking untouched, so the member is never told they were refunded when they
weren't.

## Webhooks

`POST /webhooks/stripe`, raw body, registered before the JSON parser.

Two webhooks in Stripe point at this URL, each with its own signing secret:

| Listens to | Events | Secret |
| --- | --- | --- |
| Your account | The payment and refund events below | `STRIPE_WEBHOOK_SECRET` |
| Connected accounts | `account.updated` | `STRIPE_CONNECT_WEBHOOK_SECRET` |

| Event | Effect |
| --- | --- |
| `payment_intent.succeeded` | Confirm the booking, unless it was already cancelled and refunded |
| `payment_intent.payment_failed` | Cancel the booking, reopen the slot |
| `payment_intent.canceled` | Same |
| `charge.refunded` | Record the refund; a full refund cancels the booking and reopens the slot, so dashboard refunds behave too |
| `account.updated` | Sync `chargesEnabled` / `payoutsEnabled` onto the trainer profile |

Bookings resolve from `metadata.bookingId` first, falling back to a lookup on
`stripePaymentIntentId`.

## Sweeper

`services/bookingSweeper.ts` runs on an interval from `startServer` — no external
cron needed. It releases abandoned checkouts (re-checking Stripe first so a slow
webhook can't lose a real payment), marks past confirmed sessions `completed`,
and prunes expired unbooked slots.

## Demo trainer data

`isTrainerSeedEnabled()` returns false whenever `NODE_ENV=production` and
otherwise requires `SEED_TRAINERS_ON_STARTUP=true`. The startup call is also
still commented out in `index.ts`. Seeded coaches look real to members —
published, verified, priced — so they must never reach a production database.

Existing seed data is tagged `authProvider: 'seed'` and removable with
`npm run purge:trainers -- --yes` or `POST /admin/trainers/purge-seed`.
