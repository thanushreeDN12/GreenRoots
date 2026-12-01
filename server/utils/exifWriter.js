/**
 * Pure-JavaScript JPEG EXIF APP1 writer.
 * Embeds GPS coordinates, ImageDescription, Artist, DateTime, and DateTimeOriginal
 * directly into JPEG buffers without native dependencies.
 */

const toAsciiBuffer = (str) => Buffer.from(`${str}\0`, 'ascii');

const decimalToDms = (decimal) => {
  const abs = Math.abs(Number(decimal) || 0);
  const deg = Math.floor(abs);
  const minFloat = (abs - deg) * 60;
  const min = Math.floor(minFloat);
  const sec = Math.round((minFloat - min) * 60 * 10000);
  return [
    [deg, 1],
    [min, 1],
    [sec, 10000]
  ];
};

const formatExifDateTime = (date) => {
  const d = date instanceof Date && !Number.isNaN(date.getTime()) ? date : new Date();
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getUTCFullYear()}:${pad(d.getUTCMonth() + 1)}:${pad(d.getUTCDate())} ${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}:${pad(d.getUTCSeconds())}`;
};

const formatGpsDateStamp = (date) => {
  const d = date instanceof Date && !Number.isNaN(date.getTime()) ? date : new Date();
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getUTCFullYear()}:${pad(d.getUTCMonth() + 1)}:${pad(d.getUTCDate())}`;
};

const buildIfd = (entries, startOffset, nextIfdOffset = 0) => {
  // Sort entries by tag ID ascending per TIFF/EXIF specification
  const sorted = [...entries].sort((a, b) => a.tag - b.tag);
  const tableSize = 2 + sorted.length * 12 + 4;
  let dataCursor = startOffset + tableSize;

  const tableBuf = Buffer.alloc(tableSize);
  tableBuf.writeUInt16BE(sorted.length, 0);

  const extraBuffers = [];

  sorted.forEach((entry, index) => {
    const pos = 2 + index * 12;
    tableBuf.writeUInt16BE(entry.tag, pos);
    tableBuf.writeUInt16BE(entry.type, pos + 2);
    tableBuf.writeUInt32BE(entry.count, pos + 4);

    if (entry.data.length <= 4) {
      entry.data.copy(tableBuf, pos + 8);
    } else {
      tableBuf.writeUInt32BE(dataCursor, pos + 8);
      extraBuffers.push(entry.data);
      dataCursor += entry.data.length;
    }
  });

  tableBuf.writeUInt32BE(nextIfdOffset, 2 + sorted.length * 12);

  return {
    buffer: Buffer.concat([tableBuf, ...extraBuffers]),
    endOffset: dataCursor
  };
};

const encodeRationals = (pairs) => {
  const buf = Buffer.alloc(pairs.length * 8);
  pairs.forEach(([num, den], i) => {
    buf.writeUInt32BE(Math.max(0, Math.round(num)), i * 8);
    buf.writeUInt32BE(Math.max(1, Math.round(den)), i * 8 + 4);
  });
  return buf;
};

const stripExistingApp1 = (jpegBuffer) => {
  if (!jpegBuffer || jpegBuffer.length < 4 || jpegBuffer[0] !== 0xff || jpegBuffer[1] !== 0xd8) {
    throw new Error('Input buffer is not a valid JPEG image');
  }
  const chunks = [jpegBuffer.subarray(0, 2)];
  let offset = 2;

  while (offset < jpegBuffer.length) {
    if (jpegBuffer[offset] !== 0xff) {
      chunks.push(jpegBuffer.subarray(offset));
      break;
    }
    const marker = jpegBuffer[offset + 1];
    // SOS (0xDA) or EOI (0xD9) -> copy remainder verbatim
    if (marker === 0xda || marker === 0xd9) {
      chunks.push(jpegBuffer.subarray(offset));
      break;
    }
    if (marker === 0x00 || (marker >= 0xd0 && marker <= 0xd7)) {
      chunks.push(jpegBuffer.subarray(offset, offset + 2));
      offset += 2;
      continue;
    }
    if (offset + 4 > jpegBuffer.length) {
      chunks.push(jpegBuffer.subarray(offset));
      break;
    }
    const segLen = jpegBuffer.readUInt16BE(offset + 2);
    const segEnd = offset + 2 + segLen;
    if (marker !== 0xe1) {
      chunks.push(jpegBuffer.subarray(offset, segEnd));
    }
    offset = segEnd;
  }

  return Buffer.concat(chunks);
};

/**
 * Returns a new JPEG buffer with embedded EXIF GPS & botanical metadata.
 */
export const embedTreeExifMetadata = (
  jpegBuffer,
  { latitude, longitude, description = '', species = '', artist = 'GreenRoots Field Verification', date = new Date() }
) => {
  const cleanJpeg = stripExistingApp1(jpegBuffer);

  const dateTimeBuf = toAsciiBuffer(formatExifDateTime(date));
  const descText = [species, description].filter(Boolean).join(' - ') || 'Verified planted tree';
  const descBuf = toAsciiBuffer(descText);
  const artistBuf = toAsciiBuffer(artist);
  const softwareBuf = toAsciiBuffer('GreenRoots Geotagged Pipeline');

  const latNum = Number(latitude);
  const lngNum = Number(longitude);
  const latRefBuf = toAsciiBuffer(latNum >= 0 ? 'N' : 'S');
  const lngRefBuf = toAsciiBuffer(lngNum >= 0 ? 'E' : 'W');
  const latRationals = encodeRationals(decimalToDms(latNum));
  const lngRationals = encodeRationals(decimalToDms(lngNum));
  const gpsDateBuf = toAsciiBuffer(formatGpsDateStamp(date));

  // TIFF Header: "MM" (4D4D), 0x002A, offset to IFD0 = 8
  const tiffHeader = Buffer.from([0x4d, 0x4d, 0x00, 0x2a, 0x00, 0x00, 0x00, 0x08]);

  // First pass on IFD0 to measure exact byte size and compute ExifIFD / GPSIFD offsets
  const makeIfd0Entries = (exifOffset, gpsOffset) => {
    const exifPtr = Buffer.alloc(4);
    exifPtr.writeUInt32BE(exifOffset, 0);
    const gpsPtr = Buffer.alloc(4);
    gpsPtr.writeUInt32BE(gpsOffset, 0);
    return [
      { tag: 0x010e, type: 2, count: descBuf.length, data: descBuf },       // ImageDescription
      { tag: 0x0131, type: 2, count: softwareBuf.length, data: softwareBuf }, // Software
      { tag: 0x0132, type: 2, count: dateTimeBuf.length, data: dateTimeBuf }, // DateTime
      { tag: 0x013b, type: 2, count: artistBuf.length, data: artistBuf },   // Artist
      { tag: 0x8769, type: 4, count: 1, data: exifPtr },                    // ExifIFDPointer
      { tag: 0x8825, type: 4, count: 1, data: gpsPtr }                      // GPSInfoIFDPointer
    ];
  };

  const dummyIfd0 = buildIfd(makeIfd0Entries(0, 0), 8);
  const exifIfdStart = dummyIfd0.endOffset;

  const exifEntries = [
    { tag: 0x9003, type: 2, count: dateTimeBuf.length, data: dateTimeBuf }, // DateTimeOriginal
    { tag: 0x9004, type: 2, count: dateTimeBuf.length, data: dateTimeBuf }  // DateTimeDigitized
  ];
  const exifIfd = buildIfd(exifEntries, exifIfdStart);
  const gpsIfdStart = exifIfd.endOffset;

  const gpsEntries = [
    { tag: 0x0000, type: 1, count: 4, data: Buffer.from([2, 3, 0, 0]) },    // GPSVersionID
    { tag: 0x0001, type: 2, count: latRefBuf.length, data: latRefBuf },     // GPSLatitudeRef
    { tag: 0x0002, type: 5, count: 3, data: latRationals },                 // GPSLatitude
    { tag: 0x0003, type: 2, count: lngRefBuf.length, data: lngRefBuf },     // GPSLongitudeRef
    { tag: 0x0004, type: 5, count: 3, data: lngRationals },                 // GPSLongitude
    { tag: 0x001d, type: 2, count: gpsDateBuf.length, data: gpsDateBuf }    // GPSDateStamp
  ];
  const gpsIfd = buildIfd(gpsEntries, gpsIfdStart);

  const finalIfd0 = buildIfd(makeIfd0Entries(exifIfdStart, gpsIfdStart), 8);

  const tiffPayload = Buffer.concat([
    tiffHeader,
    finalIfd0.buffer,
    exifIfd.buffer,
    gpsIfd.buffer
  ]);

  const app1Header = Buffer.from('Exif\0\0', 'ascii');
  const app1Length = 2 + app1Header.length + tiffPayload.length;
  const app1Marker = Buffer.alloc(4);
  app1Marker[0] = 0xff;
  app1Marker[1] = 0xe1;
  app1Marker.writeUInt16BE(app1Length, 2);

  return Buffer.concat([
    cleanJpeg.subarray(0, 2),
    app1Marker,
    app1Header,
    tiffPayload,
    cleanJpeg.subarray(2)
  ]);
};
