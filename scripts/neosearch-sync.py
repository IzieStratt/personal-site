#!/usr/bin/env python3
"""Rebuild vs/neosearch from the Hack Club workspace's custom emoji.

Writes website/public/__subdomains/vs/neosearch/emoji.json, downloads images that are
missing from img/, and deletes images of neo emoji that are gone, excluded or duplicates.

The emoji list comes from Cachet (cachet.dunkirk.sh), Hack Club's public emoji cache, so
no Slack login is needed. To read Slack directly, set SLACK_XOXC + SLACK_XOXD or pass
--tokens path/to/tokens.json (the izie-tokens format).

Names to leave out go in scripts/neosearch-exclude.txt. Images with identical pixels are
listed once (stretch tiles are left alone, the stretch page needs every one).

Runs every other day from .github/workflows/neosearch-sync.yml.

  python3 scripts/neosearch-sync.py --dry-run
  python3 scripts/neosearch-sync.py        # needs Pillow
"""

import argparse
import fnmatch
import hashlib
import json
import os
import re
import sys
import time
import urllib.parse
import urllib.request

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
SITE = os.path.join(ROOT, "website/public/__subdomains/vs/neosearch")
IMG = os.path.join(SITE, "img")
API = "https://hackclub.slack.com/api/"
CACHET = "https://cachet.dunkirk.sh/emojis"
EXCLUDE = os.path.join(ROOT, "scripts/neosearch-exclude.txt")
UA = {"User-Agent": "neosearch-sync (https://vs.izie.top/neosearch)"}
TEAM = "T0266FRGM"
# longest first, so neobotter isn't filed under neobot
FAMILIES = ["neoboykisser", "neobotter", "neopossum", "neobread", "neocat", "neodog", "neofox", "neobot"]
FAMILY_RE = re.compile(rf"^({'|'.join(FAMILIES)})(?=$|[_\-0-9])")


def creds(args):
    if args.tokens:
        data = json.load(open(os.path.expanduser(args.tokens)))
        team = next((t for t in data.get("teams", []) if t.get("teamId") == TEAM), None)
        if not team:
            sys.exit(f"no {TEAM} token in {args.tokens}")
        return team["token"], data["xoxd"]
    token, xoxd = os.environ.get("SLACK_XOXC"), os.environ.get("SLACK_XOXD")
    if not token or not xoxd:
        sys.exit("set SLACK_XOXC and SLACK_XOXD, or pass --tokens")
    return token, xoxd


def emoji_list(token, xoxd):
    body = urllib.parse.urlencode({"token": token}).encode()
    req = urllib.request.Request(API + "emoji.list", body, headers={"Cookie": f"d={xoxd}", "Origin": "https://app.slack.com"})
    data = json.load(urllib.request.urlopen(req, timeout=60))
    if not data.get("ok"):
        sys.exit(f"emoji.list failed: {data.get('error')}")
    return data["emoji"]


def cachet_list():
    req = urllib.request.Request(CACHET, headers=UA)
    data = json.load(urllib.request.urlopen(req, timeout=120))
    return {e["name"]: f"alias:{e['alias']}" if e.get("alias") else e["imageUrl"] for e in data}


def excluded():
    with open(EXCLUDE) as f:
        return [line.strip() for line in f if line.strip() and not line.startswith("#")]


def pixels(path):
    """Hash of what an image looks like, every frame and its timing."""
    from PIL import Image, ImageSequence

    h = hashlib.sha256()
    with Image.open(path) as image:
        for frame in ImageSequence.Iterator(image):
            rgba = frame.convert("RGBA")
            clear = Image.new("RGBA", rgba.size)
            solid = rgba.getchannel("A").point(lambda a: 255 if a else 0)
            clear.paste(rgba, (0, 0), solid)
            h.update(repr((rgba.size, frame.info.get("duration"))).encode() + clear.tobytes())
    return h.hexdigest()


def dedupe(entries, listed):
    """Keep one name per picture. Returns (kept, {dropped name: kept name})."""
    kept, seen, dropped = [], {}, {}
    # a name already on the page wins, then underscores over hyphens, then the shortest
    for e in sorted(entries, key=lambda e: (e["name"] not in listed, "-" in e["name"], len(e["name"]), e["name"])):
        if "_stretch_" not in e["name"]:
            key = pixels(os.path.join(SITE, e["file"]))
            if key in seen:
                dropped[e["name"]] = seen[key]
                continue
            seen[key] = e["name"]
        kept.append(e)
    return kept, dropped


def family(name):
    m = FAMILY_RE.match(name)
    return m.group(1) if m else None


def ext(url):
    e = os.path.splitext(urllib.parse.urlparse(url).path)[1].lower()
    return e if e in {".png", ".gif", ".jpg", ".jpeg", ".webp"} else ".png"


def build(emoji, skip=()):
    entries, aliases = [], []
    for name, value in sorted(emoji.items()):
        fam = family(name)
        if not fam or any(fnmatch.fnmatchcase(name, pattern) for pattern in skip):
            continue
        if value.startswith("alias:"):
            target = value[len("alias:"):]
            aliases.append({"name": name, "alias": target, "family": fam})
        else:
            entries.append({"name": name, "file": f"img/{name}{ext(value)}", "family": fam, "url": value})
    names = {e["name"] for e in entries}
    aliases = [a for a in aliases if a["alias"] in names]  # aliases of non-neo emoji are dropped
    return entries, aliases


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--tokens", help="izie-tokens tokens.json")
    ap.add_argument("--dry-run", action="store_true", help="report changes without writing anything")
    args = ap.parse_args()

    use_slack = args.tokens or os.environ.get("SLACK_XOXC")
    emoji = emoji_list(*creds(args)) if use_slack else cachet_list()
    entries, aliases = build(emoji, excluded())

    with open(os.path.join(SITE, "emoji.json")) as f:
        old = json.load(f)
    old_names = {e["name"] for e in old}
    # a half-empty answer from the source must not wipe the page
    if len(entries) + len(aliases) < 0.9 * len(old):
        sys.exit(f"only {len(entries) + len(aliases)} neo emoji returned, page has {len(old)}; not touching anything")

    have = set(os.listdir(IMG))
    missing = [e for e in entries if os.path.basename(e["file"]) not in have]
    new_names = {e["name"] for e in entries} | {a["name"] for a in aliases}
    print(f"{len(entries)} emoji, {len(aliases)} aliases; +{len(new_names - old_names)} -{len(old_names - new_names)} names "
          f"(before removing duplicates); {len(missing)} images to download")
    if args.dry_run:
        for n in sorted(new_names - old_names):
            print("  +", n)
        for n in sorted(old_names - new_names):
            print("  -", n)
        return

    failed = []
    for e in missing:
        try:
            with urllib.request.urlopen(urllib.request.Request(e["url"], headers=UA), timeout=60) as r:
                data = r.read()
            with open(os.path.join(SITE, e["file"]), "wb") as f:
                f.write(data)
        except OSError as error:
            failed.append((e["name"], str(error)))
        time.sleep(0.05)

    ok = [e for e in entries if os.path.exists(os.path.join(SITE, e["file"]))]
    ok, dupes = dedupe(ok, old_names)
    names = {e["name"] for e in ok}
    for a in aliases:
        a["alias"] = dupes.get(a["alias"], a["alias"])
    aliases = [a for a in aliases if a["alias"] in names]

    wanted = {os.path.basename(e["file"]) for e in entries if e["name"] not in dupes}
    stale = sorted(f for f in os.listdir(IMG) if family(os.path.splitext(f)[0]) and f not in wanted)
    for f in stale:
        os.remove(os.path.join(IMG, f))

    out = [{k: e[k] for k in ("name", "file", "family")} for e in ok] + aliases
    out.sort(key=lambda e: e["name"])
    with open(os.path.join(SITE, "emoji.json"), "w") as f:
        json.dump(out, f)
    print(f"wrote {len(out)} entries, {len(dupes)} duplicates left out, {len(stale)} images deleted")
    for n, k in sorted(dupes.items()):
        print(f"  duplicate: {n} = {k}")
    if failed:
        print(f"{len(failed)} downloads failed: {failed[:5]}")


if __name__ == "__main__":
    main()
