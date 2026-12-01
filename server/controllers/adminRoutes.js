import mongoose from 'mongoose';
import exifr from 'exifr';
import Photo from '../models/photo.js';
import Program from '../models/programs.js';
import City from '../models/city.js';
import { calculateTotalCarbon } from '../utils/carbonCalc.js';
import { verifyTreePhotoWithGemini } from '../utils/geminiVerifier.js';
import { embedTreeExifMetadata } from '../utils/exifWriter.js';

/**
 * Resolves an image buffer from either a multer upload or a remote photoUrl.
 */
const resolveImageInput = async (file, photoUrl) => {
  if (file?.buffer) {
    return {
      buffer: file.buffer,
      mimeType: file.mimetype || 'image/jpeg',
      originalname: file.originalname || `tree_${Date.now()}.jpg`
    };
  }
  if (photoUrl && photoUrl.trim()) {
    const imgRes = await fetch(photoUrl.trim(), { signal: AbortSignal.timeout(10000) });
    if (!imgRes.ok) {
      throw new Error(`Unable to fetch image URL (HTTP ${imgRes.status}).`);
    }
    const contentType = (imgRes.headers.get('content-type') || 'image/jpeg').split(';')[0].trim();
    if (!contentType.startsWith('image/')) {
      throw new Error('Provided photo URL does not point to a valid image.');
    }
    return {
      buffer: Buffer.from(await imgRes.arrayBuffer()),
      mimeType: contentType,
      originalname: `tree_${Date.now()}.jpg`
    };
  }
  return null;
};

/**
 * Reads GPS coordinates automatically from the uploaded photo's EXIF metadata.
 * If the image lacks EXIF GPS (for example when stripped by an external host),
 * checks the linked Program's matching City record in MongoDB.
 */
const resolvePhotoMetadataLocation = async (imageBuffer, programId) => {
  if (imageBuffer) {
    try {
      const gps = await exifr.gps(imageBuffer);
      if (gps && Number.isFinite(gps.latitude) && Number.isFinite(gps.longitude)) {
        return {
          latitude: gps.latitude,
          longitude: gps.longitude,
          locationSource: 'exif'
        };
      }
    } catch (err) {
      console.warn('[EXIF] GPS read notice:', err.message);
    }
  }

  if (programId && mongoose.Types.ObjectId.isValid(programId)) {
    const program = await Program.findById(programId).lean();
    if (program) {
      const cities = await City.find({ active: { $ne: false } }).lean();
      const locText = `${program.location || ''} ${program.state || ''}`.toLowerCase();
      const matchedCity = cities.find(
        (c) =>
          (c.name && locText.includes(c.name.toLowerCase())) ||
          (c.state && locText.includes(c.state.toLowerCase()))
      );
      if (matchedCity && Number.isFinite(matchedCity.lat) && Number.isFinite(matchedCity.lng)) {
        return {
          latitude: matchedCity.lat,
          longitude: matchedCity.lng,
          locationSource: 'program-city'
        };
      }
    }
  }

  return null;
};

/**
 * Streams a JPEG/image buffer into MongoDB GridFS and resolves its ObjectId.
 * Embeds EXIF metadata when saving JPEG buffers that lacked embedded EXIF GPS.
 */
const saveBufferToGridFS = (buffer, originalname, mimetype, exifMeta = null) =>
  new Promise((resolve, reject) => {
    if (!mongoose.connection.db) {
      return reject(new Error('Database connection unavailable for file storage'));
    }

    let finalBuffer = buffer;
    const isJpeg = buffer && buffer.length > 4 && buffer[0] === 0xff && buffer[1] === 0xd8;
    if (isJpeg && exifMeta && exifMeta.locationSource !== 'exif' && Number.isFinite(exifMeta.latitude) && Number.isFinite(exifMeta.longitude)) {
      try {
        finalBuffer = embedTreeExifMetadata(buffer, exifMeta);
      } catch (e) {
        console.warn('[EXIF] Embed notice:', e.message);
      }
    }

    const bucket = new mongoose.mongo.GridFSBucket(mongoose.connection.db, { bucketName: 'photos' });
    const uploadStream = bucket.openUploadStream(originalname || 'tree_photo.jpg', {
      contentType: mimetype || 'image/jpeg',
      metadata: exifMeta
        ? {
            species: exifMeta.species,
            latitude: exifMeta.latitude,
            longitude: exifMeta.longitude,
            locationSource: exifMeta.locationSource || 'exif',
            artist: exifMeta.artist
          }
        : undefined
    });

    uploadStream.on('error', reject);
    uploadStream.on('finish', () => resolve(uploadStream.id));
    uploadStream.end(finalBuffer);
  });

const buildVerificationRecord = (verification) => ({
  status: verification.status,
  provider: verification.provider,
  confidence: verification.confidence,
  detectedSubject: verification.detectedSubject || '',
  reason: verification.reason,
  checkedAt: verification.checkedAt
});

// Standalone verification handler: tests geotagged tree photo with Gemini Vision without saving
export const verifyPhoto = async (req, res) => {
  try {
    const { description, treeSpecies, photoUrl, programId, isCheckIn, note } = req.body;

    if (!req.file && !photoUrl) {
      return res.status(400).json({ message: 'Either an image file or a valid photo URL must be provided' });
    }

    const imageInput = await resolveImageInput(req.file, photoUrl);
    const metaLocation = await resolvePhotoMetadataLocation(imageInput?.buffer, programId);

    const verification = await verifyTreePhotoWithGemini({
      buffer: imageInput?.buffer,
      mimeType: imageInput?.mimeType,
      photoUrl: !imageInput?.buffer ? photoUrl?.trim() : undefined,
      treeSpecies: treeSpecies || 'Native Tree',
      description: description || '',
      note: note || '',
      latitude: metaLocation?.latitude,
      longitude: metaLocation?.longitude,
      locationSource: metaLocation?.locationSource,
      isCheckIn: Boolean(isCheckIn === true || isCheckIn === 'true')
    });

    const statusCode = verification.status === 'verified' || verification.status === 'pending'
      ? 200
      : (verification.statusCode || 422);

    return res.status(statusCode).json({ verification });
  } catch (error) {
    console.error('Verify handler error:', error);
    return res.status(500).json({ message: error.message });
  }
};

// Upload photo handler: reads location from photo EXIF metadata, verifies via Gemini Vision, and stores in MongoDB GridFS
export const uploadPhoto = async (req, res) => {
  try {
    const { userEmail, description, treeSpecies, dedication, programId, photoUrl } = req.body;
    const cleanEmail = userEmail ? userEmail.trim().toLowerCase() : '';

    if (!req.file && !photoUrl) {
      return res.status(400).json({ message: 'Either an image file or a valid photo URL must be provided' });
    }

    const imageInput = await resolveImageInput(req.file, photoUrl);
    if (!imageInput?.buffer) {
      return res.status(400).json({ message: 'Unable to read uploaded image data.' });
    }

    const metaLocation = await resolvePhotoMetadataLocation(imageInput.buffer, programId);
    if (!metaLocation) {
      return res.status(400).json({
        message: 'No GPS location found in photo EXIF metadata. Please upload a geotagged tree photo with location metadata.'
      });
    }

    const resolvedSpecies = treeSpecies || 'Native Tree';

    const verification = await verifyTreePhotoWithGemini({
      buffer: imageInput.buffer,
      mimeType: imageInput.mimeType,
      treeSpecies: resolvedSpecies,
      description: description || '',
      latitude: metaLocation.latitude,
      longitude: metaLocation.longitude,
      locationSource: metaLocation.locationSource,
      isCheckIn: false
    });

    if (verification.status === 'rejected' || verification.status === 'invalid_image' || verification.status === 'error') {
      return res.status(verification.statusCode || 422).json({
        message: verification.reason,
        verification
      });
    }

    const exifMeta = {
      latitude: metaLocation.latitude,
      longitude: metaLocation.longitude,
      species: resolvedSpecies,
      description: description || '',
      artist: cleanEmail || 'GreenRoots Field Verification',
      locationSource: metaLocation.locationSource
    };

    const imageId = await saveBufferToGridFS(
      imageInput.buffer,
      imageInput.originalname,
      imageInput.mimeType,
      exifMeta
    );

    const newPhoto = new Photo({
      userEmail: cleanEmail,
      description: description || '',
      treeSpecies: resolvedSpecies,
      imageId,
      photoUrl: `/admin/getPhoto/${imageId}`,
      location: {
        type: 'Point',
        locationSource: 'exif',
        coordinates: [metaLocation.longitude, metaLocation.latitude]
      },
      programId: programId || null,
      verified: verification.verified,
      verification: buildVerificationRecord(verification),
      dedication: dedication || ''
    });

    const savedPhoto = await newPhoto.save();
    return res.status(201).json(savedPhoto);
  } catch (error) {
    console.error('Upload handler error:', error);
    return res.status(500).json({ message: error.message });
  }
};

// Periodic tree growth check-in by admin
export const checkInPhoto = async (req, res) => {
  try {
    const { photoId, note, photoUrl } = req.body;

    if (!req.file && !photoUrl) {
      return res.status(400).json({ message: 'Either an image file or a photo URL must be provided for check-in' });
    }

    const photo = await Photo.findById(photoId);
    if (!photo) {
      return res.status(404).json({ message: 'Tree photo not found' });
    }

    const imageInput = await resolveImageInput(req.file, photoUrl);
    const metaFromImage = await resolvePhotoMetadataLocation(imageInput?.buffer, photo.programId);

    const lat = metaFromImage?.latitude ?? photo.location?.coordinates?.[1];
    const lng = metaFromImage?.longitude ?? photo.location?.coordinates?.[0];
    const resolvedSource = metaFromImage?.locationSource || photo.location?.locationSource || 'exif';

    const verification = await verifyTreePhotoWithGemini({
      buffer: imageInput?.buffer,
      mimeType: imageInput?.mimeType,
      photoUrl: !imageInput?.buffer ? photoUrl?.trim() : undefined,
      treeSpecies: photo.treeSpecies,
      note: note || '',
      latitude: lat,
      longitude: lng,
      locationSource: resolvedSource,
      isCheckIn: true
    });

    if (verification.status === 'rejected' || verification.status === 'invalid_image' || verification.status === 'error') {
      return res.status(verification.statusCode || 422).json({
        message: verification.reason,
        verification
      });
    }

    const exifMeta = {
      latitude: lat,
      longitude: lng,
      species: photo.treeSpecies || 'Native Tree',
      description: note || 'Growth check-in',
      artist: photo.userEmail || 'GreenRoots Field Verification',
      locationSource: resolvedSource
    };

    const resolvedPhotoUrl = imageInput?.buffer
      ? `/admin/getPhoto/${await saveBufferToGridFS(imageInput.buffer, imageInput.originalname, imageInput.mimeType, exifMeta)}`
      : photoUrl.trim();

    photo.checkIns.push({
      photoUrl: resolvedPhotoUrl,
      note: note || '',
      verified: verification.verified,
      verification: buildVerificationRecord(verification),
      date: new Date()
    });

    await photo.save();
    return res.status(201).json(photo);
  } catch (error) {
    console.error('Check-in error:', error);
    return res.status(500).json({ message: error.message });
  }
};

// Fetch photos for a specific user or all verified photos from MongoDB
export const getPhoto = async (req, res) => {
  try {
    const { userEmail } = req.query;
    const query = {};
    if (userEmail && userEmail.trim()) {
      const escaped = userEmail.trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      query.userEmail = { $regex: new RegExp(`^${escaped}$`, 'i') };
    } else {
      query.verified = true;
    }

    const photos = await Photo.find(query)
      .populate('programId', 'title location state donationCost')
      .select('-__v')
      .sort({ uploadDate: -1 })
      .lean();

    const totalCarbon = calculateTotalCarbon(photos);

    res.json({ photos, totalCarbon });
  } catch (error) {
    console.error('Mongoose fetch error:', error.message);
    res.status(500).json({ message: error.message });
  }
};

// Stream photo binary from MongoDB GridFS
export const servePhoto = async (req, res) => {
  try {
    const { id } = req.params;
    const fileId = new mongoose.Types.ObjectId(id);

    const bucket = new mongoose.mongo.GridFSBucket(mongoose.connection.db, {
      bucketName: 'photos',
    });

    const files = await bucket.find({ _id: fileId }).toArray();

    if (!files || files.length === 0) {
      return res.status(404).json({ message: 'File not found' });
    }

    const file = files[0];
    const mimeType = file.contentType && file.contentType !== 'false' ? file.contentType : 'image/jpeg';
    res.set('Content-Type', mimeType);

    const downloadStream = bucket.openDownloadStream(fileId);
    downloadStream.pipe(res);

    downloadStream.on('error', (err) => {
      console.error('Error streaming file:', err);
      res.status(500).json({ message: 'Error streaming file' });
    });
  } catch (error) {
    console.error('Invalid file id:', error);
    res.status(400).json({ message: 'Invalid file id' });
  }
};

// Cheer reaction increment in MongoDB
export const cheerPhoto = async (req, res) => {
  try {
    const { id } = req.params;
    const photo = await Photo.findByIdAndUpdate(
      id,
      { $inc: { cheers: 1 } },
      { new: true }
    );
    if (!photo) {
      return res.status(404).json({ message: 'Tree photo not found' });
    }
    res.json(photo);
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
};
