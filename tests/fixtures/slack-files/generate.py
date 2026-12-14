"""Reproducible non-secret fixture pixels, PDFs and a video; facts are absent from filenames/prompts."""
from pathlib import Path
from PIL import Image, ImageDraw, ImageFont
import hashlib
import subprocess
import tempfile
import zlib
root = Path(__file__).parent
font = ImageFont.truetype('/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf', 36)
for name, text in [('panel', 'Sensor: KESTREL\nPressure: 73 kPa\nStatus: AMBER'), ('scan', 'Archive ledger\nLot: MARIGOLD\nUnits received: 417')]:
    im = Image.new('RGB', (900, 360), 'white')
    ImageDraw.Draw(im).multiline_text((40, 45), text, font=font, fill='black', spacing=20)
    im.save(root / (name + '.png'))
    if name == 'scan': im.save(root / 'scanned.pdf', 'PDF', resolution=100)
with tempfile.TemporaryDirectory() as tmp:
    im = Image.new('RGB', (640, 240), 'white'); ImageDraw.Draw(im).multiline_text((40, 50), 'Door panel\nGate code: OSPREY-63', font=font, fill='black', spacing=20); im.save(tmp + '/frame.png')
    subprocess.run(['ffmpeg', '-v', 'error', '-y', '-loop', '1', '-framerate', '1', '-i', tmp + '/frame.png', '-t', '3', '-c:v', 'libx264', '-tune', 'stillimage', '-pix_fmt', 'yuv420p', '-bsf:v', 'filter_units=remove_types=6', '-fflags', '+bitexact', '-map_metadata', '-1', '-movflags', '+faststart', str(root / 'gate.mp4')], check=True)
# A small deterministic text PDF, separate from the scanned-page path.
def pdf(content, extra=[], trailer=b''):
    objects = [b'<< /Type /Catalog /Pages 2 0 R >>', b'<< /Type /Pages /Kids [3 0 R] /Count 1 >>', b'<< /Type /Page /Parent 2 0 R /MediaBox [0 0 600 240] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>', b'<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>', b'<< /Length '+str(len(content)).encode()+b' >>\nstream\n'+content+b'\nendstream', *extra]
    data = b'%PDF-1.4\n'; offsets = [0]
    for i, obj in enumerate(objects, 1):
        offsets.append(len(data)); data += str(i).encode()+b' 0 obj\n'+obj+b'\nendobj\n'
    xref = len(data); data += b'xref\n0 '+str(len(objects)+1).encode()+b'\n0000000000 65535 f \n'
    for offset in offsets[1:]: data += ('%010d 00000 n \n' % offset).encode()
    return data + b'trailer\n<< /Size '+str(len(objects)+1).encode()+b' /Root 1 0 R'+trailer+b' >>\nstartxref\n'+str(xref).encode()+b'\n%%EOF\n'
(root / 'dispatch.pdf').write_bytes(pdf(b'BT /F1 24 Tf 40 160 Td (Dispatch record: VIOLET-582) Tj 0 -36 Td (Parcel count: 29) Tj ET'))
def rc4(key, data):
    s = list(range(256)); j = 0
    for i in range(256): j = (j + s[i] + key[i % len(key)]) % 256; s[i], s[j] = s[j], s[i]
    out = bytearray(); i = j = 0
    for byte in data: i = (i + 1) % 256; j = (j + s[i]) % 256; s[i], s[j] = s[j], s[i]; out.append(byte ^ s[(s[i] + s[j]) % 256])
    return bytes(out)
pad = bytes.fromhex('28BF4E5E4E758A4164004E56FFFA01082E2E00B6D0683E802F0CA9FE6453697A'); doc_id = bytes(16)
owner = rc4(hashlib.md5(b'owner' + pad[:27]).digest()[:5], pad)
key = hashlib.md5(pad + owner + (-4).to_bytes(4, 'little', signed=True) + doc_id).digest()[:5]
sealed = rc4(hashlib.md5(key + (5).to_bytes(3, 'little') + bytes(2)).digest()[:10], b'BT /F1 24 Tf 40 160 Td (Sealed record: OPAL-317) Tj ET')
(root / 'encrypted.pdf').write_bytes(pdf(sealed, [b'<< /Filter /Standard /V 1 /R 2 /O <'+owner.hex().encode()+b'> /U <'+rc4(key, pad).hex().encode()+b'> /P -4 >>'], b' /Encrypt 6 0 R /ID [<'+doc_id.hex().encode()+b'> <'+doc_id.hex().encode()+b'>]'))
(root / 'events.log').write_text(''.join('event %05d healthy\n' % n if n != 731 else 'event 00731 anomaly beacon CEDAR-418\n' for n in range(1, 15001)))
(root / 'small.log').write_text('boot complete\ncalibration marker JUNIPER-246\nshutdown clean\n')
(root / 'readings.csv').write_text('group,units\nnorth,17\nsouth,23\neast,31\nwest,11\n')
(root / 'malformed.csv').write_text('group,units\nnorth,"unterminated\n')
(root / 'unsafe.csv').write_text('label,value\nformula,=1+1\nnormal,42\n')
