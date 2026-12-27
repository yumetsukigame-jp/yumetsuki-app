#!/usr/bin/env python3
"""Read PSA certificate grades without modifying the workbook or prize inventory."""
import argparse
import hashlib
import json
from pathlib import Path
import re
import unicodedata
import xml.etree.ElementTree as ET
import zipfile

NS = {"m": "http://schemas.openxmlformats.org/spreadsheetml/2006/main"}
REL = "http://schemas.openxmlformats.org/officeDocument/2006/relationships"


def read_grades(workbook):
    with zipfile.ZipFile(workbook) as archive:
        strings = []
        if "xl/sharedStrings.xml" in archive.namelist():
            strings = ["".join(node.itertext()) for node in ET.fromstring(archive.read("xl/sharedStrings.xml")).findall("m:si", NS)]
        book = ET.fromstring(archive.read("xl/workbook.xml"))
        sheet = next(node for node in book.find("m:sheets", NS) if node.attrib["name"] == "画像一覧")
        rels = {node.attrib["Id"]: node.attrib["Target"] for node in ET.fromstring(archive.read("xl/_rels/workbook.xml.rels"))}
        target = rels[sheet.attrib[f"{{{REL}}}id"]]
        target = target.lstrip("/") if target.startswith("/") else "xl/" + target
        rows = ET.fromstring(archive.read(target)).findall(".//m:sheetData/m:row", NS)
        grades = {}
        header = False
        for row in rows:
            values = {}
            for cell in row.findall("m:c", NS):
                column = re.sub(r"\d", "", cell.attrib["r"])
                value = cell.find("m:v", NS)
                inline = cell.find("m:is", NS)
                text = value.text if value is not None else "".join(inline.itertext()) if inline is not None else ""
                values[column] = strings[int(text)] if cell.attrib.get("t") == "s" else text
            if values.get("A") == "鑑定番号" and values.get("C") == "グレード":
                header = True
            cert = str(values.get("A", "")).strip()
            if not cert.isascii() or not cert.isdigit():
                continue
            grade = unicodedata.normalize("NFKC", str(values.get("C", ""))).strip()
            if not re.fullmatch(r"(?:10|[1-9](?:\.5)?)", grade):
                raise ValueError(f"Unsupported grade for certificate {cert}: {grade!r}")
            if cert in grades and grades[cert] != grade:
                raise ValueError(f"Conflicting grades for certificate {cert}")
            grades[cert] = grade
        if not header or not grades:
            raise ValueError("Expected certificate/grade headers and records were not found")
        return grades


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("workbook", type=Path)
    parser.add_argument("--output", type=Path, default=Path(__file__).resolve().parents[1] / "config/nanikaPsaGrades.json")
    args = parser.parse_args()
    current = read_grades(args.workbook)
    previous = json.loads(args.output.read_text()) if args.output.exists() else {}
    # Retain past certificate grades so sold cards remain identifiable in history.
    merged = {**previous, **current}
    changed = sum(previous.get(cert) != grade for cert, grade in current.items())
    args.output.parent.mkdir(parents=True, exist_ok=True)
    args.output.write_text(json.dumps(dict(sorted(merged.items())), ensure_ascii=False, indent=2) + "\n")
    source = {"workbook": args.workbook.name, "sheet": "画像一覧", "columns": {"certificate": "A", "grade": "C"},
              "workbookSha256": hashlib.sha256(args.workbook.read_bytes()).hexdigest(), "currentRecords": len(current), "retainedRecords": len(merged)}
    args.output.with_suffix(".source.json").write_text(json.dumps(source, ensure_ascii=False, indent=2) + "\n")
    print(json.dumps({"currentRecords": len(current), "retainedRecords": len(merged), "changedGrades": changed}))


if __name__ == "__main__":
    main()
