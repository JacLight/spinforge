# The SpinForge partner key (`sfpk_`)

How session-manager is allowed to provision hosting on behalf of AppMint users,
where the key comes from, and how to rotate it.

## What it is

One long-lived secret identifying **AppMint as a partner** of SpinForge. It is
not a user credential and not per-project — it says "this service speaks for
AppMint", nothing about *which* AppMint user is asking.

It lives in `session-manager/.env`:

```
SPINFORGE_PARTNER_URL=https://api.spinforge.dev
SPINFORGE_PARTNER_KEY=sfpk_...
```

Server-side only. It is deliberately kept out of the environment handed to
user-spawned processes (see `runtime-manager.service.ts`) — anything holding it
can provision hosting as any AppMint customer.

## Where it comes from

The SpinForge admin UI, `https://admin.spinforge.dev/partners`. The partner
record for AppMint already exists:

| field | value |
| --- | --- |
| Name | `Appmint` |
| Partner id | `prt_17f3102d4d8eb211` — an identifier, **not** the key |
| Validation URL | `https://appengine.appmint.io/dev-env/get-spinforge/:projectName` |
| Method | `GET` |
| Token TTL | `3600` seconds |
| Status | `active` |

### `prt_` is not `sfpk_`

The two values look interchangeable and are not:

| | |
| --- | --- |
| `prt_17f3102d4d8eb211` | the partner **id** — public, shown in the admin UI, and embedded in every `customerId` |
| `sfpk_...` | the partner **key** — the secret that goes in `X-Partner-Key` |

Sending the id where the key belongs returns `401 Invalid or expired token`,
which reads like a token problem rather than the wrong value entirely.

The key itself is shown **once**, when it is generated. There is no way to read
it back later — the row only offers **Generate new key**, which mints a
replacement and invalidates the old one.

### Creating a partner from scratch

**Add partner** on that page asks for:

- **Name** — display name (`appmint`).
- **Validation URL** — SpinForge calls this to check an end user's token.
  It is called with `Authorization: Bearer <customer's token>` and must return
  `{ customerId, email, name }` to allow the request. Ours is
  `https://appengine.appmint.io/dev-env/get-spinforge/:projectName`; the
  `:projectName` placeholder is filled from the auth call's `projectName`.
- **Method** — `GET` for ours (the form defaults to `POST`).
- **Token TTL (seconds)** — lifetime of the `sfc_` customer tokens minted
  through this partner. `3600`.
- **Static headers (JSON, optional)** — fixed headers added to every validation
  call, e.g. a shared secret. Per-customer values such as `orgid` do **not** go
  here; they travel in the auth request body.

## How it is used

`getCustomerSession()` in `session-manager/src/services/deploy.service.ts`:

```
POST https://api.spinforge.dev/_partners/auth
X-Partner-Key: sfpk_...
Content-Type: application/json

{ "token": "<end user's AppMint JWT>",
  "projectName": "fnforge",
  "headers": { "orgid": "localhost" } }
```

SpinForge then calls the validation URL above with the user's JWT. AppMint
answers with the customer's identity, and SpinForge mints a per-customer
session token:

```
sfc_...   ->  customerId  partner_prt_17f3102d4d8eb211_<orgId>
              expires in  3600s
```

Every subsequent hosting and build call uses that `sfc_` token, never the
partner key. The customer id format is `partner_<partnerId>_<orgId>`, which is
where the partner id above shows up in logs and job displays.

Consequences worth knowing:

- We never see or store a SpinForge password for a user, and users never see a
  SpinForge login.
- A user who is not resolvable by AppMint gets `403 Partner did not allow this
  customer` — that is AppMint's validation URL refusing, not our key being
  wrong.
- Two distinct failures, distinguished by `errorKind` in `DeployResult`:
  `auth-rejected` (our partner key is bad — no user re-login fixes it) and
  `validation-failed` (AppMint refused the user's token — signing in again does).

## Rotating

1. **Generate new key** on the partner row.
2. Copy the value shown — it is not retrievable afterwards.
3. Set `SPINFORGE_PARTNER_KEY` in `session-manager/.env`.
4. Restart session-manager. It reads the key once at module load.

The old key stops working immediately, so deploys fail between step 1 and
step 4.

## Using it by hand

Replace the bracketed parts. The partner key is `SPINFORGE_PARTNER_KEY` in
`session-manager/.env`; the JWT is the signed-in user's AppMint token.

Get a customer token:

```bash
curl -s -X POST https://api.spinforge.dev/_partners/auth -H "X-Partner-Key: <PARTNER KEY>" -H 'Content-Type: application/json' -d '{"token":"<APPMINT JWT>","projectName":"fnforge","headers":{"orgid":"localhost"}}'
```

It answers with `{"token":"sfc_...","customerId":"partner_prt_17f3102d4d8eb211_localhost","expiresAt":...}`.
Paste that `sfc_` value straight into the calls below.

Hosting — sites, domains, readiness:

```bash
curl -s https://api.spinforge.dev/_api/customer/sites -H "Authorization: Bearer <SFC TOKEN>"

curl -s https://api.spinforge.dev/_api/customer/sites/fnforge-localhost-appmint.spinforge.dev -H "Authorization: Bearer <SFC TOKEN>"

curl -s https://api.spinforge.dev/_api/customer/sites/fnforge-localhost-appmint.spinforge.dev/readiness -H "Authorization: Bearer <SFC TOKEN>"
```

Attach domains. This replaces the whole alias set, so send every domain you
want kept — anything omitted is detached:

```bash
curl -s -X PUT https://api.spinforge.dev/_api/customer/sites/fnforge-localhost-appmint.spinforge.dev -H "Authorization: Bearer <SFC TOKEN>" -H 'Content-Type: application/json' -d '{"aliases":["example.com","www.example.com"]}'
```

Build plane — pipelines, builds, artifacts:

```bash
curl -s https://build.spinforge.dev/_api/customer/pipelines -H "Authorization: Bearer <SFC TOKEN>"

curl -s 'https://build.spinforge.dev/_api/customer/builds?limit=50' -H "Authorization: Bearer <SFC TOKEN>"

curl -s https://build.spinforge.dev/_api/customer/builds/<BUILD ID> -H "Authorization: Bearer <SFC TOKEN>"

curl -s 'https://build.spinforge.dev/_api/customer/builds/<BUILD ID>/events?limit=200' -H "Authorization: Bearer <SFC TOKEN>"
```

Download an artifact. `<STAGE ID>` and `<OUTPUT KEY>` come from the build's
stage outputs — `deploy`/`artifactPath` for a static site, `build`/`apkPath`
for an Android build:

```bash
curl -sL -o artifact.zip https://build.spinforge.dev/_api/customer/builds/<BUILD ID>/artifacts/<STAGE ID>/<OUTPUT KEY> -H "Authorization: Bearer <SFC TOKEN>"
```

Redeploy a retained artifact (rollback, or promote preview to live). The stage
re-runs with its original inputs unless overridden, so the domain must be given
explicitly or it redeploys to preview and reports success:

```bash
curl -s -X POST https://build.spinforge.dev/_api/customer/builds/<BUILD ID>/stages/deploy/retry -H "Authorization: Bearer <SFC TOKEN>" -H 'Content-Type: application/json' -d '{"with":{"domain":"fnforge-localhost-appmint.spinforge.dev"}}'
```

Delete:

```bash
curl -s -X DELETE https://build.spinforge.dev/_api/customer/apps/<APP ID> -H "Authorization: Bearer <SFC TOKEN>"

curl -s -X DELETE 'https://build.spinforge.dev/_api/customer/pipelines/<PIPELINE ID>?purgeBuilds=true' -H "Authorization: Bearer <SFC TOKEN>"
```

Two hosts, one token. Sites live on `api.spinforge.dev`, everything about
builds lives on `build.spinforge.dev`. Calling the wrong one returns 404, not
401, so it looks like the resource is missing rather than misaddressed.
