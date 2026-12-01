import mongoose from 'mongoose';
import Photo from '../models/photo.js';
import { calculateTotalCarbon } from '../utils/carbonCalc.js';
import { verifyTreePhotoWithGemini } from '../utils/geminiVerifier.js';

/**
 * Streams a Multer memory-storage file buffer into MongoDB GridFS and resolves its ObjectId.
 */
const saveBufferToGridFS = (file) => new Promise((resolve, reject) => {
  if (!mongoose.connection.db) {
    return reject(new Error('Database connection unavailable for file storage'));
  }
  const bucket = new mongoose.mongo.GridFSBucket(mongoose.connection.db, { bucketName: 'photos' });
  const uploadStream = bucket.openUploadStream(file.originalname, { contentType: file.mimetype });

  uploadStream.on('error', reject);
  uploadStream.on('finish', () => resolve(uploadStream.id));
  uploadStream.end(file.buffer);
});

const buildVerificationRecord = (verification) => ({
  status: verification.status,
  provider: verification.provider,
  confidence: verification.confidence,
  detectedSubject: verification.detectedSubject || '',
  reason: verification.reason,
  checkedAt: verification.checkedAt
});

// Returns map data of verified tree photos (with optional userEmail filter)
export const getMapData = async (req, res) => {
  try {
    const { userEmail } = req.query;
    let query = { verified: true };

    if (userEmail && userEmail.trim()) {
      const cleanEmail = userEmail.trim().toLowerCase();
      query.userEmail = cleanEmail;
    }

    const photos = await Photo.find(query)
      .populate('programId', 'title location state donationCost')
      .lean();

    const mapData = [];
    for (let i = 0; i < photos.length; i++) {
      const p = photos[i];
      if (p.location && p.location.coordinates && p.location.coordinates.length === 2) {
        const lng = p.location.coordinates[0];
        const lat = p.location.coordinates[1];
        if (lat && lng) {
          mapData.push({
            _id: p._id,
            lat: lat,
            lng: lng,
            species: p.treeSpecies || 'Native Tree',
            uploadedBy: p.userEmail,
            programTitle: p.programId ? p.programId.title : 'Reforestation Site',
            programLocation: p.programId ? p.programId.location : '',
            dedication: p.dedication || '',
            cheers: p.cheers || 0,
            photoUrl: p.photoUrl || (p.imageId ? `/admin/getPhoto/${p.imageId}` : '')
          });
        }
      }
    }

    res.json(mapData);
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
};

// Upload photo handler: verifies via Gemini Vision (when configured) and stores image in GridFS or via URL
export const uploadPhoto = async (req, res) => {
  try {
    const { userEmail, description, treeSpecies, latitude, longitude, dedication, locationSource, programId, photoUrl } = req.body;
    const cleanEmail = userEmail ? userEmail.trim().toLowerCase() : '';

    if (!req.file && !photoUrl) {
      return res.status(400).json({ message: 'Either an image file or a valid photo URL must be provided' });
    }

    const parsedLng = Number.parseFloat(longitude);
    const parsedLat = Number.parseFloat(latitude);
    const resolvedLng = Number.isFinite(parsedLng) ? parsedLng : 78.9629;
    const resolvedLat = Number.isFinite(parsedLat) ? parsedLat : 20.5937;

    const verification = await verifyTreePhotoWithGemini({
      buffer: req.file?.buffer,
      mimeType: req.file?.mimetype,
      photoUrl: photoUrl?.trim(),
      treeSpecies: treeSpecies || 'Native Tree',
      description: description || '',
      latitude: resolvedLat,
      longitude: resolvedLng,
      locationSource: locationSource || 'manual-pin',
      isCheckIn: false
    });

    if (verification.status === 'rejected' || verification.status === 'invalid_image' || verification.status === 'error') {
      return res.status(verification.statusCode || 422).json({
        message: verification.reason,
        verification
      });
    }

    const imageId = req.file ? await saveBufferToGridFS(req.file) : undefined;

    const newPhoto = new Photo({
      userEmail: cleanEmail,
      description: description || '',
      treeSpecies: treeSpecies || 'Native Tree',
      ...(req.file ? { imageId } : { photoUrl: photoUrl.trim() }),
      location: {
        type: 'Point',
        locationSource: locationSource || 'manual-pin',
        coordinates: [resolvedLng, resolvedLat]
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

    const verification = await verifyTreePhotoWithGemini({
      buffer: req.file?.buffer,
      mimeType: req.file?.mimetype,
      photoUrl: photoUrl?.trim(),
      treeSpecies: photo.treeSpecies,
      note: note || '',
      latitude: photo.location?.coordinates?.[1],
      longitude: photo.location?.coordinates?.[0],
      locationSource: photo.location?.locationSource,
      isCheckIn: true
    });

    if (verification.status === 'rejected' || verification.status === 'invalid_image' || verification.status === 'error') {
      return res.status(verification.statusCode || 422).json({
        message: verification.reason,
        verification
      });
    }

    const resolvedPhotoUrl = req.file
      ? `/admin/getPhoto/${await saveBufferToGridFS(req.file)}`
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

// Fetch photos for a specific user or all verified photos
export const getPhoto = async (req, res) => {
  try {
    const { userEmail } = req.query;
    let query = {};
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
    console.error("Mongoose fetch error:", error.message);
    res.status(409).json({ message: error.message });
  }
};

// Stream photo binary from GridFS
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

// Cheer reaction increment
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
