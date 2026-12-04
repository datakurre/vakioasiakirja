#!/usr/bin/env python3
"""Re-pin the Voikko sources in flake.nix to upstream corevoikko release tags.

Usage:
  scripts/voikko-pin.py [--libvoikko TAG] [--voikko-fi TAG]

For each given tag, prefetches the GitHub tarball with `nix store prefetch-file`
(the same hash fetchFromGitHub computes), then rewrites the `rev`, `hash` and
`version` of the matching flake.nix derivation. Comments in flake.nix and the
notice in web/public/voikko/NOTICE.txt still need a manual update.
"""
import argparse
import json
import pathlib
import re
import subprocess
import sys

FLAKE = pathlib.Path(__file__).resolve().parent.parent / "flake.nix"

# derivation name -> (flake rev prefix, tag regex capturing the version)
# option name -> (flake pname of the derivation, tag prefix, tag regex)
TARGETS = {
    "libvoikko": ("libvoikko-wasm", "rel-libvoikko-", r"rel-libvoikko-(\d+(?:\.\d+)*)"),
    "voikko-fi": ("voikko-fi", "rel-voikko-fi-", r"rel-voikko-fi-(\d+(?:\.\d+)*)"),
}


def prefetch(tag: str) -> str:
    url = f"https://github.com/voikko/corevoikko/archive/{tag}.tar.gz"
    out = subprocess.run(
        ["nix", "store", "prefetch-file", "--unpack", "--json", url],
        check=True, capture_output=True, text=True,
    ).stdout
    return json.loads(out)["hash"]


def repin(text: str, name: str, tag: str) -> str:
    pname, prefix, version_re = TARGETS[name]
    m = re.fullmatch(version_re, tag)
    if not m:
        sys.exit(f"{tag!r} is not a {prefix}<version> tag")
    version = m.group(1)
    new_hash = prefetch(tag)
    # Match the derivation by its pname, then its src block.
    pat = re.compile(
        r'(pname = "' + re.escape(pname) + r'";\s*version = ")[^"]*(";.*?rev = ")[^"]*(";\s*hash = ")[^"]*(")',
        re.S,
    )
    hits = pat.findall(text)
    if len(hits) != 1:
        sys.exit(f"{pname}: expected one derivation in flake.nix, found {len(hits)}")
    return pat.sub(lambda g: f'{g.group(1)}{version}{g.group(2)}{tag}{g.group(3)}{new_hash}{g.group(4)}', text, count=1)


def main() -> None:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--libvoikko", metavar="TAG", help="e.g. rel-libvoikko-4.3.3")
    ap.add_argument("--voikko-fi", metavar="TAG", help="e.g. rel-voikko-fi-2.6")
    args = ap.parse_args()
    if not (args.libvoikko or args.voikko_fi):
        ap.error("give --libvoikko and/or --voikko-fi")
    text = FLAKE.read_text(encoding="utf-8")
    if args.libvoikko:
        text = repin(text, "libvoikko", args.libvoikko)
    if args.voikko_fi:
        text = repin(text, "voikko-fi", args.voikko_fi)
    FLAKE.write_text(text, encoding="utf-8")
    print("flake.nix re-pinned; now run `make voikko-update` to rebuild.")


if __name__ == "__main__":
    main()
