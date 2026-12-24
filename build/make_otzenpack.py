#!/usr/bin/env python3
"""Create the range-readable .otzenpack format used by the plugin's importer.

The file is intentionally uncompressed: Otzaria's internal file server supports
byte ranges, so the plugin reads only the manifest and the work the reader opens.
"""
from __future__ import annotations

import argparse
import json
import os
from pathlib import Path

FOOTER_BYTES = 12


def add_entry(out, data: bytes) -> dict:
    entry = {"offset": out.tell(), "length": len(data)}
    out.write(data)
    out.write(b"\n")
    return entry


def addon_manifest(manifest: dict, excluded: dict) -> dict:
    """Use the same work keys as the reader, not display titles or whole stages."""
    books = {key: book for key, book in manifest["books"].items() if key not in excluded}
    aliases = {}
    for title, candidates in manifest.get("titleIndex", {}).items():
        keys = [key for key in (candidates if isinstance(candidates, list) else [candidates]) if key in books]
        if keys:
            aliases[title] = keys[0] if len(keys) == 1 else keys
    return {
        **manifest,
        "books": books,
        "titleIndex": aliases,
        "stages": [stage for stage in manifest.get("stages", []) if any(book.get("stage") == stage for book in books.values())],
        "stats": {
            "books": len(books),
            "segments": sum(book.get("n", 0) for book in books.values()),
            "missingSegments": sum(book.get("missing", 0) for book in books.values()),
            "alignedUnits": sum(book.get("aligned", 0) for book in books.values()),
            "partialUnits": sum(book.get("partial", 0) for book in books.values()),
            "notes": sum(book.get("notes", 0) for book in books.values()),
        },
    }


def build_otzenpack(pack_dir: str, output_path: str, exclude_manifest: str | None = None) -> tuple[int, int]:
    root = Path(pack_dir)
    manifest_path = root / "manifest.json"
    chunks_dir = root / "chunks"
    if not manifest_path.is_file() or not chunks_dir.is_dir():
        raise SystemExit(f"expected manifest.json and chunks/ in {root}")

    try:
        manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
    except Exception as exc:
        raise SystemExit(f"invalid manifest: {exc}")
    if manifest.get("formatVersion") != 1:
        raise SystemExit("unsupported pack format; expected formatVersion 1")

    output = Path(output_path)
    output.parent.mkdir(parents=True, exist_ok=True)
    index = {"manifest": None, "chunks": {}}
    chunk_files = {chunk.stem: chunk for chunk in sorted(chunks_dir.glob("*.json"))}
    manifest_bytes = manifest_path.read_bytes()
    if exclude_manifest is not None:
        lite = json.loads(Path(exclude_manifest).read_text(encoding="utf-8"))
        if lite.get("formatVersion") != 1 or not isinstance(lite.get("books"), dict):
            raise SystemExit("invalid built-in library manifest for exclusion")
        manifest = addon_manifest(manifest, lite["books"])
        if not manifest["books"]:
            output.unlink(missing_ok=True)
            return 0, 0
        chunk_files = {book["chunk"]: chunk_files[book["chunk"]] for book in manifest["books"].values()}

        # Keep existing source IDs so chunk provenance continues to work, but
        # count only included books and translated segments in the add-on.
        source_books = {}
        source_segments = {}
        for book in manifest["books"].values():
            for sid in set(book.get("src", [])):
                source_books[sid] = source_books.get(sid, 0) + 1
        for chunk in chunk_files.values():
            for unit in json.loads(chunk.read_bytes()).get("units", []):
                for count, sid in unit.get("p", []):
                    if sid >= 0:
                        source_segments[sid] = source_segments.get(sid, 0) + count
        manifest["sources"] = [
            {**source, "books": source_books.get(source["id"], 0), "segments": source_segments.get(source["id"], 0)}
            for source in manifest.get("sources", []) if source["id"] in source_books or source["id"] in source_segments
        ]
        manifest_bytes = json.dumps(manifest, ensure_ascii=False, separators=(",", ":")).encode("utf-8")
    with output.open("wb") as out:
        index["manifest"] = add_entry(out, manifest_bytes)
        for key, chunk in chunk_files.items():
            index["chunks"][key] = add_entry(out, chunk.read_bytes())
        index_bytes = json.dumps(index, ensure_ascii=False, separators=(",", ":")).encode("utf-8")
        out.write(index_bytes)
        out.write(f"{len(index_bytes):0{FOOTER_BYTES}d}".encode("ascii"))

    return output.stat().st_size, len(chunk_files)


def main(argv=None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--pack-dir", required=True, help="directory with manifest.json and chunks/")
    parser.add_argument("--out", required=True, help="output .otzenpack file")
    parser.add_argument("--exclude-manifest", help="omit work keys already in this built-in library manifest")
    args = parser.parse_args(argv)
    size, chunks = build_otzenpack(args.pack_dir, args.out, args.exclude_manifest)
    if chunks:
        print(f"[otzenpack] {args.out}: {chunks} work chunks, {size / 1_000_000:.1f} MB")
    else:
        print(f"[otzenpack] no additional works to attach at {args.out}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
