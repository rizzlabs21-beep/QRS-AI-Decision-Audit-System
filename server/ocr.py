#!/usr/bin/env python3
"""Text recognition for scanned PDFs and document images.

Usage: ocr.py <file> <kind: pdf|image>
Prints JSON: {"pages": [{"n", "lines": [str], "conf": [float]}], "mean_conf": float, "engine": str}
Each page is rasterised (pdftoppm), recognised with Tesseract (TSV output with word
positions), and rebuilt into lines. Wide horizontal gaps become "  |  " so table columns
survive, matching the layout used for text PDFs. Only the standard library is used.
"""
import json
import os
import subprocess
import sys
import tempfile

MAX_PAGES = 30
DPI = 300


def run(cmd, timeout=120):
    return subprocess.run(cmd, capture_output=True, text=True, timeout=timeout, check=False)


def tesseract_version():
    r = run(["tesseract", "--version"], 10)
    first = (r.stdout or r.stderr).splitlines()
    return first[0] if first else "tesseract"


def ocr_image(path):
    # --psm 6: assume a uniform block of text, which works best for statements and tables
    r = run(["tesseract", path, "stdout", "--psm", "6", "-l", "eng", "tsv"], 180)
    if r.returncode != 0:
        raise RuntimeError(r.stderr.strip() or "tesseract failed")
    rows = r.stdout.splitlines()
    if not rows:
        return [], []
    header = rows[0].split("\t")
    idx = {k: i for i, k in enumerate(header)}
    words = []
    for line in rows[1:]:
        p = line.split("\t")
        if len(p) < len(header):
            continue
        text = p[idx["text"]].strip()
        conf = float(p[idx["conf"]]) if p[idx["conf"]] not in ("", "-1") else -1
        if not text or conf < 0:
            continue
        words.append({
            "key": (int(p[idx["block_num"]]), int(p[idx["par_num"]]), int(p[idx["line_num"]])),
            "left": int(p[idx["left"]]), "width": int(p[idx["width"]]),
            "height": int(p[idx["height"]]), "top": int(p[idx["top"]]),
            "text": text, "conf": conf,
        })
    groups = {}
    for w in words:
        groups.setdefault(w["key"], []).append(w)
    ordered = sorted(groups.values(), key=lambda ws: (min(w["top"] for w in ws), min(w["left"] for w in ws)))
    lines, confs = [], []
    for ws in ordered:
        ws.sort(key=lambda w: w["left"])
        h = max(1, sum(w["height"] for w in ws) / len(ws))
        out, last_end = "", None
        for w in ws:
            if last_end is not None:
                gap = w["left"] - last_end
                out += "  |  " if gap > 2.2 * h else " "
            out += w["text"]
            last_end = w["left"] + w["width"]
        text = out.strip()
        if text:
            lines.append(text)
            confs.append(round(sum(w["conf"] for w in ws) / len(ws), 1))
    return lines, confs


def main():
    if len(sys.argv) < 3:
        print(json.dumps({"error": "usage: ocr.py <file> <pdf|image>"}))
        return 2
    path, kind = sys.argv[1], sys.argv[2]
    pages = []
    with tempfile.TemporaryDirectory() as tmp:
        if kind == "pdf":
            r = run(["pdftoppm", "-r", str(DPI), "-gray", "-png", "-l", str(MAX_PAGES), path, os.path.join(tmp, "p")], 240)
            if r.returncode != 0:
                print(json.dumps({"error": f"Could not render the PDF pages: {r.stderr.strip()[:200]}"}))
                return 0
            images = sorted(f for f in os.listdir(tmp) if f.endswith(".png"))
        else:
            images = [None]
        for n, img in enumerate(images, start=1):
            src = os.path.join(tmp, img) if img else path
            try:
                lines, confs = ocr_image(src)
            except Exception as e:  # report per page instead of failing the whole file
                lines, confs = [], []
                pages.append({"n": n, "lines": [], "conf": [], "error": str(e)[:200]})
                continue
            pages.append({"n": n, "lines": lines, "conf": confs})
    all_conf = [c for p in pages for c in p["conf"]]
    print(json.dumps({
        "pages": pages,
        "mean_conf": round(sum(all_conf) / len(all_conf), 1) if all_conf else None,
        "engine": tesseract_version(),
    }))
    return 0


if __name__ == "__main__":
    sys.exit(main())
