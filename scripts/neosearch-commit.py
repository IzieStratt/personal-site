#!/usr/bin/env python3
"""Commit neosearch changes through GitHub's API, which signs the commit (main wants verified ones)."""

import base64
import json
import os
import subprocess
import sys
import urllib.request

SITE = "website/public/__subdomains/vs/neosearch"


def git(*args):
    return subprocess.check_output(["git", *args], text=True)


def main():
    git("add", "-A", SITE)
    changes = git("diff", "--cached", "--name-status", "--no-renames", "-z").split("\0")[:-1]
    if not changes:
        print("nothing to commit")
        return
    additions, deletions = [], []
    for status, path in zip(changes[::2], changes[1::2]):
        if status == "D":
            deletions.append({"path": path})
        else:
            with open(path, "rb") as f:
                additions.append({"path": path, "contents": base64.b64encode(f.read()).decode()})
    query = "mutation($input: CreateCommitOnBranchInput!) { createCommitOnBranch(input: $input) { commit { url } } }"
    commit = {
        "branch": {"repositoryNameWithOwner": os.environ["GITHUB_REPOSITORY"], "branchName": "main"},
        "message": {"headline": "neosearch: sync emoji", "body": f"{len(additions)} files added or changed, {len(deletions)} removed."},
        "fileChanges": {"additions": additions, "deletions": deletions},
        # fails if main moved since checkout; the next run picks it up
        "expectedHeadOid": git("rev-parse", "HEAD").strip(),
    }
    req = urllib.request.Request(
        "https://api.github.com/graphql",
        json.dumps({"query": query, "variables": {"input": commit}}).encode(),
        {"Authorization": f"bearer {os.environ['GITHUB_TOKEN']}", "Content-Type": "application/json"},
    )
    result = json.load(urllib.request.urlopen(req, timeout=120))
    if result.get("errors"):
        sys.exit(f"commit failed: {result['errors']}")
    print(result["data"]["createCommitOnBranch"]["commit"]["url"])


if __name__ == "__main__":
    main()
