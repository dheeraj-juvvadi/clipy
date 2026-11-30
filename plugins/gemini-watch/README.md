# Watch: let Gemini CLI watch any video

This is the [Gemini CLI](https://github.com/google-gemini/gemini-cli) version of
Clipy's `/watch` command. Point it at a YouTube video, a Loom link or a video
file on your machine, ask a question, and Gemini answers with the timestamps
that back it up — the same workflow as the
[Claude Code `watch` plugin](../watch/README.md).

## Install

Gemini CLI installs an extension from a folder, so clone this repository and
install from this one:

```bash
git clone https://github.com/clipy-recorder/clipy
gemini extensions install ./clipy/plugins/gemini-watch
```

Then, in any Gemini CLI session:

```text
/watch https://www.youtube.com/watch?v=<id> what are the three main steps?
/watch https://www.loom.com/share/<id> list every bug the speaker points out
/watch ./demo.mov summarize this
```

If another extension also defines `/watch`, Gemini prefixes this one with the
extension name (`/gemini-watch.watch`).

## How it works

The command runs the Clipy CLI (`@clipy/cli`). If you do not have it installed,
it runs through `npx -y @clipy/cli@0.21.0`, so the only requirement is Node.js
18.17 or later. Each import turns the video into an AREC file — the transcript,
the key moments and timestamps in plain Markdown — which Gemini reads to answer.

AREC is the open format that makes a recording readable by AI agents. The spec
is public domain (CC0); read it at [arecformat.org](https://arecformat.org).

## Privacy

No Clipy account and no login. YouTube captions and Loom transcripts are fetched
on your machine; a `--local` file import transcribes on your machine with an
on-device model. Nothing is uploaded to Clipy unless you add `--sync` (which
needs an account).

## Kept in sync with the Claude skill

`commands/watch.toml` is generated from the Claude skill at
[`plugins/watch/skills/watch/SKILL.md`](../watch/skills/watch/SKILL.md) by
`scripts/gen-gemini-watch.mjs`, so the two never drift. `pnpm test:plugins`
fails if the generated command is out of date, so edit the skill and
regenerate — never edit `watch.toml` by hand.

License: Apache-2.0.
