# blog

    node blog/server.js     # opens the editor at http://localhost:4747/admin/ (--no-open to skip), preview at http://localhost:4747/
    node blog/build.js      # rebuild the static pages without the editor

Posts live in `blog/posts/*.md` and build into `website/public/__subdomains/blog`.

The editor's **publish** button saves the post, commits only the blog's files (posts, built pages, attachments, archives) with the message `blog: <post title>`, and pushes the current branch. GitHub deploys from `main`. Anything else you have uncommitted is left alone. If a push fails, the commit is kept and the next publish pushes it.

- Attached images/files go to `website/public/cdn/blog/<year>/`.
- Every external link is snapshotted to `website/public/cdn/archives/websites/<site>_<yyyymmdd-hhmmss>/` the first time a post that isn't a draft is saved with it
  (index in `blog/archives.json`), and shown with a superscript "archive" link. Tick "re-archive links" to take a fresh snapshot.
- X links can't be mirrored, because x.com renders in JavaScript. `blog/x.js` is our own small reader instead: no login and no third-party service, just the public endpoints X's embeds use (the same ones yt-dlp reads).
  - `x.com/<user>/status/<id>`: archived as one card with its text, photos, mp4 video, quoted post and avatar. The raw response is kept as `tweet.json`.
  - `x.com/<user>`: archived as a page of the latest 30 posts, each with its media. The raw timeline is kept as `posts.json`.
  - Pages are plain HTML and CSS with no scripts. Videos over 25MB are skipped and listed in `archive.json`.
  - Deleted, suspended or private posts and accounts fail with X's message and get retried on the next build.
- Nutshell: `[:text](#Heading)` or `[:text](https://site/page#Heading)`. The script is self-hosted at `cdn/nutshell/nutshell.js`.
- In a post, `#` is rendered as an h2 (the title is the h1).

## Command line (and coding agents)

    node blog/cli.js help                                            # every command; --json on all of them
    node blog/cli.js new --title "My post" --tags a,b --file post.md # makes a draft
    node blog/cli.js preview my-post --serve
    node blog/cli.js publish my-post                                 # shows the plan; --yes does it

Tests: `node --test blog/cli.test.mjs` (needs wrangler; a few minutes) and `node --test src/blog/blog-drafts.test.mjs` (the online editor). Neither touches the remote database. Agent instructions: `.claude/skills/blog-post/SKILL.md`.

## Drafts

Drafts and their attachments are private. They live in the `izie-blog` D1 database (tables `drafts` and `draft_files`), never in the repo, which is public. The online editor and the CLI (with your `wrangler login`) see the same ones.

- Read a draft as it will look, signed in with the izie account: `https://blog.izie.top/draft/<slug>`. Anyone else gets a 404.
- Publishing puts the post and the attachments it uses into the repo, and only then removes the draft. Attachments it doesn't use are dropped with the draft (the CLI keeps a copy in `blog/drafts/.trash/`).
- A save never overwrites a change made somewhere else: you get a conflict instead.
- `--offline` keeps drafts in `blog/drafts/` (gitignored, one machine, no backup). `node blog/cli.js upload <slug>` moves one to the server.
- Limits: 25MB per attachment; about 270KB of text from the CLI.

Set up the tables once (safe to rerun):

    wrangler d1 execute izie-blog --remote --file blog/schema.sql

Drafts saved before this (`draft: true` files in `blog/posts/`) can still be read and edited; saving one in the online editor moves it to the database. Their old text stays in the public git history, and files already in `cdn/blog` stay public.

## Online editor (blog.izie.top/admin)

Sign in with the izie account, write, and publish from any browser. Saving with **draft** ticked (the default for a new post) stores it privately (`src/blog/blog-drafts.js`). **Publish** commits the post and its attachments to `main` in one commit through the GitHub API (`src/blog/blog-github.js`); saving a published post commits straight away. The `blog-build` workflow then archives new links, rebuilds the pages, and commits them back. GitHub deploys from `main`. Moderation (approve / hide / delete comments, the comment mode) runs against the D1 database directly (`src/blog/blog-admin.js`). `src/blog/blog-passkeys.js` does the sign-in.

One-time setup (the site fails closed until these exist: no passkey can be created without the setup code):

    # 1. the database tables for passkeys and sessions (safe to rerun)
    wrangler d1 execute izie-blog --remote --file blog/schema.sql
    # 2. a fine-grained GitHub token: this repo only, Contents: read and write
    wrangler secret put GITHUB_TOKEN
    # 3. a one-time setup code (24+ characters). use it once, for your first passkey, then it does nothing
    head -c 36 /dev/urandom | base64 | tr -dc 'A-Za-z0-9' | head -c 32 | wrangler secret put BLOG_ADMIN_SETUP
    # 4. push to main (deploys the worker), then open https://blog.izie.top/admin/ and create the passkey

Limits: a save writes one file per commit (uploads are capped at 25MB). Listing posts reads each file, so the post list works well up to a few dozen posts on the free Workers plan. Passkeys are per device; add a second device from the signed-in editor. Sessions last 12 hours.

The local editor (`node blog/server.js`) still works for previewing and uses `wrangler d1` for moderation. It doesn't see server drafts: its drafts are still `draft: true` files in `blog/posts/`, which become public once committed, and its publish button does commit them. Use the online editor or the CLI for anything private.

## Comments

Visitors comment with a name plus a website domain *or* an email, in markdown, with replies (threads, 4 levels deep). Emails are stored in the database but never sent to browsers. No reply emails are sent.

- API: `src/blog/comments.js` (in the site worker), storage: Cloudflare D1, schema: `blog/schema.sql`. The client is `blog/comments-client.js`, copied to the blog as `comments.js` on build.
- Authors can delete their own comments. Each comment gets a random one-time deletion capability, stored only as a hash on the server and kept in that browser's local storage. Account comments can also be deleted while signed in to that same account. Deletion removes the body and contact details but leaves a small placeholder so replies stay attached. An anonymous commenter who loses browser storage has no recovery route; anyone who gets the capability can delete that one comment.
- Spam: honeypot field, same-origin only, comments only on posts that exist, 3/minute and 20/day per visitor (hashed IP), and the mode below.
- Mode (set in the editor's "comments" section): `review` holds new comments until you approve them (default), `open` shows them right away, `off` stops new ones.
- Per post (the "comments on this post" pills in the editor, or `comments:` in the post's front matter): `on` takes comments even when the blog-wide mode is off (they wait for approval), `locked` keeps the existing ones but takes no more, `off` hides the comment section. Blank follows the blog-wide mode. The worker reads this from the built post page, so rebuild and deploy after changing it.
- Moderation lives in the online editor (passkey sign-in), or in the local editor (`wrangler d1`, your own login).

One-time setup (until it's done the comment box says comments aren't available):

    wrangler d1 create izie-blog
    # paste the printed block into wrangler.jsonc as:
    #   "d1_databases": [{ "binding": "COMMENTS", "database_name": "izie-blog", "database_id": "<id>" }]
    wrangler d1 execute izie-blog --remote --file blog/schema.sql
    wrangler d1 execute izie-blog --remote --file src/account/migrate-comment-delete.sql
    scripts/deploy.fish
    # COMMENT_SALT (random secret for the hashed IPs) is already set on the worker; check with `wrangler secret list` after deploying.
    # on a fresh account:  head -c 96 /dev/urandom | base64 | tr -dc 'A-Za-z0-9' | head -c 25 | wrangler secret put COMMENT_SALT

To try it locally without touching Cloudflare, see `COMMENTS_LOCAL`, `COMMENTS_WRANGLER_CONFIG` and `COMMENTS_API` in `comments-admin.js` and `server.js`.

## Agent access (MCP, read-only)

`https://blog.izie.top/mcp` lists and reads drafts (`list_drafts`, `read_draft`). It needs a bearer token; see `src/blog/blog-mcp.js`.

    claude mcp add --transport http izie-blog https://blog.izie.top/mcp --header "Authorization: Bearer $BLOG_MCP_TOKEN"
