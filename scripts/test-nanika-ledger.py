"""Exercise external ledger tools against a synthetic workbook, never the original."""
import hashlib
import io
import json
from pathlib import Path
import subprocess
import sys
import zipfile
from xml.sax.saxutils import escape


def main():
    tools, root = map(Path, sys.argv[1:])
    sys.path.insert(0, str(tools))
    from prepare import TIERS, read_rows

    assert TIERS['宇宙級'] == 'universe' and TIERS['プレゼント'] == 'present'
    images, out = root / 'カード画像', root / 'output'
    images.mkdir()
    manifest = []
    for image in root.glob('*_front.jpg'):
        raw = image.read_bytes()
        (images / image.name).write_bytes(raw)
        manifest.append({'cert': image.name.split('_')[0], 'files': [
            {'file': image.name, 'sha256': hashlib.sha256(raw).hexdigest()}]})
    (images / 'manifest.json').write_text(json.dumps(manifest))
    cards = [
        ('700001', 'New universe one', '保有中', '宇宙級', ''),
        ('700002', 'New universe two', '保有中', '宇宙級', ''),
        ('700003', 'Old star', '保有中', '宇宙級', '反映済み'),
        ('700004', 'Transferred universe', '譲渡済み', '宇宙級', '反映済み'),
        ('700005', 'Manual transferred', '譲渡済み', '宇宙級', '反映済み'),
        ('700006', 'Manual universe', '保有中', '宇宙級', '反映済み'),
        ('700007', 'Present', '保有中', 'プレゼント', '反映済み'),
        ('700008', 'Unknown category', '保有中', '未対応', '反映済み'),
    ]

    def cell(column, number, value):
        return f'<c r="{column}{number}" t="inlineStr"><is><t>{escape(value)}</t></is></c>' if value else f'<c r="{column}{number}"/>'

    gallery, ledger_rows = [], []
    for index, (cert, name, status, category, marked) in enumerate(cards):
        number = index + 5
        gallery.append(f'<row r="{number}">' + ''.join(cell(column, number, value) for column, value in
            [('A', cert), ('B', name), ('D', status), ('J', category), ('K', marked)]) +
            f'<c r="L{number}"><f>1+2</f><v>3</v></c></row>')
        number = index + 2
        ledger_rows.append(f'<row r="{number}">' + ''.join(cell(column, number, value) for column, value in
            [('A', cert), ('B', status), ('G', name)]) + '</row>')
    namespace = 'http://schemas.openxmlformats.org/spreadsheetml/2006/main'
    def sheet(rows):
        return f'<worksheet xmlns="{namespace}"><sheetData>{"".join(rows)}</sheetData></worksheet>'.encode()
    members = {
        'xl/workbook.xml': f'<workbook xmlns="{namespace}" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="画像一覧" sheetId="1" r:id="rId1"/><sheet name="カード台帳" sheetId="2" r:id="rId2"/></sheets></workbook>'.encode(),
        'xl/_rels/workbook.xml.rels': b'<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Target="worksheets/sheet1.xml"/><Relationship Id="rId2" Target="worksheets/sheet2.xml"/></Relationships>',
        'xl/worksheets/sheet1.xml': sheet(gallery),
        'xl/worksheets/sheet2.xml': sheet(ledger_rows),
        'xl/media/image1.jpg': (images / '700001_front.jpg').read_bytes(),
        'xl/styles.xml': b'<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"/>',
        'xl/drawings/drawing1.xml': b'<fixture>Preserve original drawing bytes</fixture>',
    }

    def workbook(contents):
        target = io.BytesIO()
        with zipfile.ZipFile(target, 'w') as archive:
            for member, raw in contents.items():
                archive.writestr(member, raw)
        return target.getvalue()

    original = workbook(members)
    ledger = root / 'PSA_カード管理台帳.xlsx'
    ledger.write_bytes(original)
    old_batch = out / 'batches' / 'previous'
    old_batch.mkdir(parents=True)
    historical = {'batchId': 'previous', 'items': [
        {'cert': cert, 'id': 'psa-cert-' + cert, 'name': name, 'tier': tier} for cert, name, tier in [
            ('700003', 'Old star', 'star'), ('700004', 'Transferred universe', 'universe')]]}
    historical_bytes = json.dumps(historical).encode()
    (old_batch / 'manifest.json').write_bytes(historical_bytes)

    def run(tool, *arguments, success=True):
        result = subprocess.run([sys.executable, str(tools / tool), *map(str, arguments), '--root', str(root)],
                                capture_output=True, text=True)
        assert (result.returncode == 0) == success, result.stdout + result.stderr
        assert not (root / '.psa_inventory.lock').exists()
        return result

    run('prepare.py', '--out', out)
    assert ledger.read_bytes() == original
    batches = list((out / 'batches').iterdir())
    assert len(batches) == 2
    batch = next(path for path in batches if path != old_batch)
    prepared_bytes = (batch / 'manifest.json').read_bytes()
    prepared = json.loads(prepared_bytes)
    assert [item['id'] for item in prepared['items']] == ['psa-cert-700001', 'psa-cert-700002']
    assert all(item['tier'] == 'universe' for item in prepared['items'])
    receipt = json.loads((batch / 'receipt.example.json').read_bytes())
    receipt['results'][0]['status'] = 'imported'
    receipt['results'][0]['tier'] = 'star'
    receipt_path = batch / 'receipt.json'
    receipt_path.write_text(json.dumps(receipt))
    run('acknowledge.py', batch, receipt_path, success=False)
    assert ledger.read_bytes() == original
    receipt['results'][0]['tier'] = 'universe'
    receipt_path.write_text(json.dumps(receipt))
    run('acknowledge.py', batch, receipt_path)
    acknowledged = ledger.read_bytes()
    with zipfile.ZipFile(io.BytesIO(acknowledged)) as archive:
        assert archive.namelist() == list(members)
        for member, raw in members.items():
            expected = raw if member != 'xl/worksheets/sheet1.xml' else raw.replace(
                b'<c r="K5"/>', cell('K', 5, '反映済み').encode())
            assert archive.read(member) == expected, member
    rows, _ = read_rows(acknowledged)
    assert rows[0]['K'] == '反映済み' and rows[1]['K'] == ''
    backups = list((root / '管理ツール/backups').iterdir())
    assert len(backups) == 1 and (backups[0] / ledger.name).read_bytes() == original
    run('acknowledge.py', batch, receipt_path)
    assert ledger.read_bytes() == acknowledged
    run('prepare.py', '--out', out)
    assert len(list((out / 'batches').iterdir())) == 2
    assert (old_batch / 'manifest.json').read_bytes() == historical_bytes
    assert (batch / 'manifest.json').read_bytes() == prepared_bytes
    report = json.loads((out / 'reconciliation' / ('transferred-' + hashlib.sha256(acknowledged).hexdigest()[:16] + '.json')).read_bytes())
    removals = {item['cert']: item for item in report['items']}
    assert set(removals) == {'700004', '700005'}
    assert not removals['700004']['identityResolutionRequired']
    assert removals['700005']['identityResolutionRequired']
    assert [(item['cert'], item['previousTier'], item['tier']) for item in report['categoryChanges']] == [('700003', 'star', 'universe')]
    targets = {item['cert']: item for item in report['categoryTargets']}
    assert targets['700006']['identityResolutionRequired'] and targets['700006']['tier'] == 'universe'
    assert targets['700007']['tier'] == 'present'
    assert any(item['cert'] == '700008' for item in report['needsReview'])
    unknown = {**members, 'xl/worksheets/sheet1.xml': members['xl/worksheets/sheet1.xml'].replace(
        cell('J', 5, '宇宙級').encode(), cell('J', 5, '未対応').encode())}
    ledger.write_bytes(workbook(unknown))
    run('prepare.py', '--out', out, success=False)
    assert len(list((out / 'batches').iterdir())) == 2


if __name__ == '__main__':
    main()
