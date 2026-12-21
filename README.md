# mc

Personal Minecraft servers on AWS EC2. Put one up in about a minute, move it between regions, and delete it when you are done so it stops costing money.

```
mc new survival --allow player1,player2
mc deploy survival --region canada --size normal
mc ls
mc shell survival
mc logs survival
mc pull survival
mc move survival india
mc stop survival
mc rm survival
```

Servers use your own AWS account, and AWS bills you for them. `mc` only runs on macOS and needs [Bun](https://bun.sh).

## Setup

1. `bun install`, then `bun link` in this folder to get `mc` on your PATH.
2. Install AWS CLI 2.32 or newer and run `aws login`. Use `--profile` or `AWS_PROFILE` for a named profile.
3. If you sign in as an IAM user, attach `iam-policy.json` and the AWS managed policy `SignInLocalDevelopmentAccess`.
4. Create a Cloudflare token for your domain with Zone Read and DNS Edit, then run
   `security add-generic-password -s mc-cloudflare -a mc -w` and paste it at the prompt.
5. Create `~/.config/mc/config.json`:

   ```json
   { "domain": "mc.example.com", "home": "~/.mc" }
   ```

   A server named `survival` gets the address `survival.mc.example.com`. `mc` refuses to touch any DNS record that is not directly under `domain`. `home` is where worlds and SSH keys are kept. Keep it outside this repository, because `git clean -fdx` would delete them.

## How it works

Paths below are inside `home`.

- `servers/<name>` is the local copy, `servers/.old/<name>` holds the last 3 older copies, and `state/<name>` holds the SSH key.
- While a server is deployed, the cloud copy is the real one. Deploying a stopped server starts it again and never uploads local files.
- A server stops itself after 15 minutes with no players, and never in the first 20 minutes after boot. A stopped server still pays for its disk until `mc rm`.
- `mc pull` on a stopped server starts it, copies the world, and stops it again.
- `mc move` starts a server in the new region and copies almost everything across through this Mac while people keep playing. It then stops the old server, copies what changed, and starts the new one. The old server is deleted only once the new one is running and reachable. If anything fails before that, the old one starts again.
- A server gets a new IP when it moves or starts again. The record's TTL is 60 seconds, but some networks remember the old IP for 5 minutes or more. Until then, join the IP that `mc` prints.
- `mc stop` copies the world to this Mac, then turns the server off. If the copy fails it still turns the server off, and the world stays on its disk.
- `mc rm` deletes nothing unless the world was pulled and every checksum matched.
- AWS tags are the source of truth. If `state/<name>` is lost, this Mac can no longer log in to that server.

## Console

```
mc shell survival                          live log, and a prompt for Minecraft commands
mc shell survival whitelist add player1    run one command, print the reply and exit
mc logs survival --lines 200               print the last 200 log lines and exit
```

`mc shell survival` needs a terminal. Scripts and AI agents should use the other two, which never ask for input.

- Everything after the server name goes to Minecraft as it is, so options such as `--profile` go before it. Put the whole command in single quotes if it contains quotes or other characters your shell would change.
- Leaving with Ctrl-C, Ctrl-D or `exit` keeps the server running.
- None of these start a stopped server or count as activity, so the server still stops itself after 15 minutes with no players.
- `stop` and `restart` are refused, because Minecraft would go down while AWS keeps billing. Use `mc stop`.

SSH is only allowed from the IP address `mc` last connected from. These commands and `mc pull` update it.

## Development

`bun run typecheck` and `bun test`. The tests use fake AWS and Cloudflare clients and never touch a real account. They run the server's Python script with [uv](https://docs.astral.sh/uv/): `brew install uv`.

`bun install` turns on a pre-commit hook that blocks commits containing secrets. It needs [gitleaks](https://github.com/gitleaks/gitleaks): `brew install gitleaks`.

## License

[MIT](LICENSE). Not affiliated with Mojang, Microsoft, PaperMC or Amazon.
