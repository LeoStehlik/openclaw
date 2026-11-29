# Native Codex terminal yield through an isolated OpenClaw Gateway

Reproduction for [openclaw/openclaw#208327](https://github.com/openclaw/openclaw/pull/208327). Linux x86-64, Node 24.22.1, Codex CLI 0.172.0. The revised OpenClaw source is [ae0049d87c](https://github.com/LeoStehlik/openclaw/commit/ae0049d87c375a3e79ce6d016f61829ea3ca7bf8).

| Source and exit | Status reply while original shell was waiting | Automatic replies containing original stdout and exit | Extra shell launches | Failed-turn records |
| --- | --- | --- | --- | --- |
| [Reviewed head c0a006079a](before.jsonl) | None in 19 seconds despite a successful yield receipt | Trial stopped at the foreground assertion | — | — |
| [Revised head, exit 0](exit-0.jsonl) | Yes | 1 | 0 | 0 |
| [Revised head, exit 7](exit-7.jsonl) | Yes | 1 | 0 | 0 |

## What the replay exercises

The test starts the built Gateway with its own state directory, Codex home, workspace and loopback ports. An authenticated client sends exactly two WebChat messages to the same session, one to start the task and one to ask for status. The Responses provider is scripted so model variability cannot decide the outcome. It emits normal tool calls and waits if the foreground turn keeps requesting inference. The real Codex app-server starts a real shell. The script observes the status reply through Gateway chat history before allowing that shell to exit.

The shell creates a random marker after the status reply. The resumed model can learn it from the Gateway's exit receipt. The verifier compares the reply in the chat with the marker the original shell independently recorded. It also counts native launches, automatic wake requests, delivered results and failed-turn records in the temporary Gateway database. After the status message there are no more chat sends. The test has no wake, enqueue or terminal-interrupt fixture. Elapsed milliseconds in the traces are for ordering. They include local startup and polling costs.

The before trace contains selected facts from the earlier isolated run of the reviewed head. Its successful tool receipt and Gateway steering rejection were recorded independently. The two revised traces are the replay's stdout. Live Telegram or Discord delivery, production accounts and restart recovery are outside this experiment.

## Replay

Use a Linux x86-64 checkout of the PR with Node 24, pnpm and OpenSSL. From that checkout, with the evidence directory available on disk, run the following. Replace the example evidence path with your copy of this directory.

```sh
git checkout ae0049d87c375a3e79ce6d016f61829ea3ca7bf8
pnpm install --frozen-lockfile
pnpm build
evidence=/absolute/path/to/evidence
scratch=$(mktemp -d)
node "$evidence/gateway-proof.mjs" "$PWD" "$scratch/exit-0" 0
node "$evidence/gateway-proof.mjs" "$PWD" "$scratch/exit-7" 7
```

The launcher locates the pinned Codex binary in the pnpm installation. Set `PROOF_CODEX_BIN` to its absolute path if it lives elsewhere. Each run needs a fresh output directory. Both processes use generated local TLS certificates and synthetic authentication for the loopback provider. No external model credentials are needed. The final `verified` line indicates success. A failed assertion exits nonzero and leaves private diagnostics in the scratch directory.
