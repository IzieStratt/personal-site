---
name: blog-post
description: Write, draft, edit, preview, check, publish or remove posts on blog.izie.top with node blog/cli.js. Use whenever asked to write or change a blog post, add pictures to one, list posts, or put one online or take it down.
---

# blog posts

Use `node blog/cli.js`, from the root of the personal-site repo. `node blog/cli.js help` is the full reference; add `--json` to any command. Don't edit `blog/posts/` or the built pages by hand.

## rules

- **Posts start as drafts.** `new` always makes one. It's private, stored on the server (the D1 database, through the owner's `wrangler login`), and shared with the online editor. The owner can read it at `https://blog.izie.top/draft/<slug>`.
- **`show` a draft right before rewriting it.** The owner may be editing it online. On a `conflict` error, `show` again, redo your change on the new text, and save; never paste your old copy over theirs.
- If it says you're not logged in, tell the owner to run `wrangler login`. Only use `--offline` (local drafts in `blog/drafts/`, not backed up) if they agree; `upload <slug>` moves one to the server later.
- **Never run `publish`, `unpublish` or `delete` with `--yes` unless the owner explicitly said to, for that post.** "Write a post about X" is not permission to publish it. Run it without `--yes`, show the owner the plan, and wait.
- The repo is public and pushing `main` deploys. Don't `git add` anything under `blog/drafts/`, don't copy draft text or draft files into `blog/posts/` or `website/public/`, and don't put draft contents in commit messages. Don't use the local editor (`blog/server.js`) for private drafts.
- Don't query or change the `drafts` tables with `wrangler` yourself.
- Write in the owner's words. Don't invent facts, opinions or experiences for them.
- Don't use `--force` or `--allow-branch` without being asked.

## writing a post

    node blog/cli.js list
    node blog/cli.js new --title "My post" --tags rust,web --description "one line" --file /path/to/draft.md
    node blog/cli.js attach my-post /path/to/shot.png --alt "the settings screen"    # paste the printed markdown into the body
    node blog/cli.js show my-post
    node blog/cli.js edit my-post --file /path/to/draft.md                           # replaces the body, keeps the other fields (show first)
    node blog/cli.js check my-post
    node blog/cli.js preview my-post --serve                                         # run in the background, give the owner the URL, stop it after
    node blog/cli.js publish my-post                                                 # dry run (exit code 2), changes nothing

Keep your working markdown file outside the repo. Every image needs real alt text.

Markdown: `#` headings (shown as h2), lists, quotes, code fences, links, `![alt](url)`, `[:text](#Heading)` for a Nutshell expander. No raw HTML, no tables.

## publishing (after the owner's OK)

    node blog/cli.js publish my-post --yes

Read the dry run first: `alsoCommits` and `alsoPushes` are other pending blog changes and commits that will go out too. Tell the owner about them. It needs to run on an up to date `main`; if the push fails the commit is kept and the error says what to do. Commit signing may prompt the owner (1Password).

To change a published post: `edit`, then `publish <slug> --yes` again (same OK needed).
