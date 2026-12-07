# Abralo relay

The relay lets two people's Abralos talk to each other: messages between friends, and requests to
the agents they share. Each Abralo connects out to it, so it works behind any home router.

It is deliberately small. For each link between two Abralos (a *space*) it:

1. checks that the sender is a member, using the device key that signed the request;
2. numbers each event, so both sides see the same order;
3. stores the encrypted event, so whoever was offline catches up later;
4. passes events on live, plus short-lived signals such as streaming text that it never stores.

**It cannot read anything.** Every event is encrypted with a key that only the two members hold; the
key travels in the invite link after the `#`, which browsers never send to servers. Every event is
also signed by the device that wrote it, so the relay cannot forge or alter one. What the relay can
see is metadata: which devices are in a space, when they send, and how much.

## Limits

- An invite works once, for one person, for up to 7 days (30 at most).
- Events are kept for 30 days (`RELAY_RETENTION_DAYS`), and at most 20,000 per space.
- Each device may write 600 events a minute; an event is at most 64 KB.
- Spaces nobody has used for six months are removed.

## Run your own

```sh
pnpm build
RELAY_DATABASE=./relay.db PORT=8080 node dist/service/packages/relay/src/main.js
```

or with Docker, from the repository root after `pnpm build`:

```sh
docker build -f packages/relay/Dockerfile -t abralo-relay .
docker run -p 8080:8080 -v relay-data:/data abralo-relay
```

Put it behind HTTPS, then start Abralo with `WORKSPACE_RELAY_URL=https://your-relay.example`.
Invite links carry the relay's address, so a friend joins your relay automatically.

## Protocol

See `src/protocol.ts`. Requests carry `abralo-device`, `abralo-time` and `abralo-signature` headers
(Ed25519 over the method, path, time and body hash). Events are AES-256-GCM sealed with the space
key and signed by their author.

| Method | Path | Purpose |
| --- | --- | --- |
| `POST` | `/v1/spaces` | Create a space; the signer is its first member |
| `POST` | `/v1/spaces/:id/invites` | Set the single-use invite (hash of the token) |
| `POST` | `/v1/spaces/:id/join` | Join with the invite token |
| `POST` | `/v1/spaces/:id/events` | Store an event; retrying the same id is safe |
| `POST` | `/v1/spaces/:id/signals` | Pass a short-lived signal to the other member |
| `GET` | `/v1/spaces/:id/events?after=N` | Catch up after event number N |
| `GET` | `/v1/spaces/:id/stream?after=N` | Catch up, then stay connected (server-sent events) |
| `DELETE` | `/v1/spaces/:id/members/me` | Leave; the space is removed when nobody is left |
