/**
 * Remove GPS location from a photo without re-encoding it.
 *
 * Phones record where a photo was taken. Members share old team photos, not
 * their home address, so by default the worker removes location data from the
 * ORIGINAL as well as from the screen-sized copies (architecture.md section 9).
 * The uploader can opt to keep it.
 *
 * Re-encoding would lose quality, so instead this blanks the location fields in
 * place: every byte keeps its position, the file keeps its length, and the
 * image data is untouched. That works the same way for JPEG, HEIC/HEIF/AVIF,
 * PNG, WebP and TIFF, which all store EXIF as the same "TIFF" structure:
 *   - the GPS directory (EXIF tag 0x8825) is emptied and its values zeroed;
 *   - GPS fields in an XMP packet (exif:GPS...) are blanked with spaces.
 * The caller re-reads the result to confirm no location is left.
 */

const TYPE_SIZES: Record<number, number> = {
  1: 1, // BYTE
  2: 1, // ASCII
  3: 2, // SHORT
  4: 4, // LONG
  5: 8, // RATIONAL
  6: 1, // SBYTE
  7: 1, // UNDEFINED
  8: 2, // SSHORT
  9: 4, // SLONG
  10: 8, // SRATIONAL
  11: 4, // FLOAT
  12: 8, // DOUBLE
};
const GPS_IFD_TAG = 0x8825;

/** Blank the GPS directory of the TIFF structure starting at `start`. Returns true if one was found. */
function scrubTiff(buf: Buffer, start: number): boolean {
  if (start + 8 > buf.length) return false;
  const order = buf.toString("latin1", start, start + 2);
  const le = order === "II";
  if (!le && order !== "MM") return false;
  const u16 = (o: number) => (le ? buf.readUInt16LE(o) : buf.readUInt16BE(o));
  const u32 = (o: number) => (le ? buf.readUInt32LE(o) : buf.readUInt32BE(o));
  const inRange = (o: number, n: number) => o >= start && o + n <= buf.length;
  if (u16(start + 2) !== 42) return false;

  const ifd0 = start + u32(start + 4);
  if (!inRange(ifd0, 2)) return false;
  const count0 = u16(ifd0);
  let gpsIfd = -1;
  for (let i = 0; i < count0; i++) {
    const entry = ifd0 + 2 + i * 12;
    if (!inRange(entry, 12)) return false;
    if (u16(entry) === GPS_IFD_TAG) gpsIfd = start + u32(entry + 8);
  }
  if (gpsIfd < 0 || !inRange(gpsIfd, 2)) return false;

  const count = u16(gpsIfd);
  for (let i = 0; i < count; i++) {
    const entry = gpsIfd + 2 + i * 12;
    if (!inRange(entry, 12)) break;
    const size = (TYPE_SIZES[u16(entry + 2)] ?? 1) * u32(entry + 4);
    if (size > 4) {
      // The value lives elsewhere; zero it there.
      const valueAt = start + u32(entry + 8);
      if (inRange(valueAt, size)) buf.fill(0, valueAt, valueAt + size);
    }
    buf.fill(0, entry, entry + 12);
  }
  // An empty directory. The (now zero) bytes after the count read as
  // "no next directory", so readers stop cleanly.
  if (le) buf.writeUInt16LE(0, gpsIfd);
  else buf.writeUInt16BE(0, gpsIfd);
  return true;
}

function indexesOf(buf: Buffer, needle: Buffer): number[] {
  const found: number[] = [];
  for (let i = buf.indexOf(needle); i >= 0; i = buf.indexOf(needle, i + 1)) found.push(i);
  return found;
}

/** Blank exif:GPS... fields in XMP (attribute and element forms), keeping lengths. */
function scrubXmp(buf: Buffer): boolean {
  let changed = false;
  const start = buf.indexOf("<x:xmpmeta");
  if (start < 0) return false;
  const endTag = buf.indexOf("</x:xmpmeta>", start);
  const end = endTag < 0 ? Math.min(buf.length, start + 1024 * 1024) : endTag;
  const text = buf.toString("latin1", start, end);
  const blank = (from: number, to: number) => {
    buf.fill(0x20, start + from, start + to);
    changed = true;
  };
  for (const m of text.matchAll(/exif:GPS[A-Za-z]*="([^"]*)"/g)) {
    const valueStart = m.index + m[0].indexOf('"') + 1;
    blank(valueStart, valueStart + m[1].length);
  }
  for (const m of text.matchAll(/<exif:GPS([A-Za-z]*)>([\s\S]*?)<\/exif:GPS\1>/g)) {
    const innerStart = m.index + m[0].indexOf(">") + 1;
    blank(innerStart, innerStart + m[2].length);
  }
  return changed;
}

/**
 * Blank location data in place. Returns whether anything was changed. The
 * buffer is modified; its length never changes.
 */
export function scrubLocation(buf: Buffer): boolean {
  let changed = false;
  // JPEG APP1 and the HEIC/AVIF "Exif" item: "Exif\0\0" then the TIFF header.
  for (const i of indexesOf(buf, Buffer.from("Exif\0\0", "latin1"))) {
    if (scrubTiff(buf, i + 6)) changed = true;
  }
  // PNG eXIf chunk: 4-byte type, then the TIFF data.
  for (const i of indexesOf(buf, Buffer.from("eXIf", "latin1"))) {
    if (scrubTiff(buf, i + 4)) changed = true;
  }
  // WebP EXIF chunk: type, 4-byte size, then the TIFF data.
  for (const i of indexesOf(buf, Buffer.from("EXIF", "latin1"))) {
    if (scrubTiff(buf, i + 8)) changed = true;
  }
  // A TIFF file is itself the structure.
  if (scrubTiff(buf, 0)) changed = true;
  if (scrubXmp(buf)) changed = true;
  return changed;
}
