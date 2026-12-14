"""
make-node-runtime.py - build step: compress a Node runtime for embedding.

The CategoryHopper launcher embeds a Node runtime so the shipped exe runs on a
PC with no Node.js installed. This script produces the compressed blob it
embeds:

    python hopper-rs/make-node-runtime.py [path\to\node.exe]
    -> hopper-rs\node.xz

Default input is the Node on this machine's PATH. The output is a single
LZMA2 (.xz) stream; the launcher decodes it with the `lzma-rs` crate, which is
pure Rust, so the exe needs no external decompressor.

Reproducibility notes:
  - the input must be an official node.exe (nodejs.org win-x64 zip, or the
    MSI/installer install). No trimming, no re-signing: it is the same binary
    RNGesus ships, just compressed.
  - preset 9 | PRESET_EXTREME, FORMAT_XZ. Measured: 89,953,280 -> ~22.3 MB.
"""

import lzma
import os
import shutil
import sys

HERE = os.path.dirname(os.path.abspath(__file__))


def main():
    src = sys.argv[1] if len(sys.argv) > 1 else shutil.which("node")
    if not src or not os.path.isfile(src):
        sys.exit("no node.exe given and none on PATH")

    with open(src, "rb") as f:
        raw = f.read()

    blob = lzma.compress(raw, format=lzma.FORMAT_XZ, preset=9 | lzma.PRESET_EXTREME)

    out = os.path.join(HERE, "node.xz")
    with open(out, "wb") as f:
        f.write(blob)

    print("input : %s (%d bytes)" % (src, len(raw)))
    print("output: %s (%d bytes, %.1f%% of input)" % (out, len(blob), 100.0 * len(blob) / len(raw)))


if __name__ == "__main__":
    main()
