import Photo from '../models/photo.js';
import User from '../models/users.js';
import Donation from '../models/donation.js';
import City from '../models/city.js';
import Species from '../models/species.js';
import Testimonial from '../models/testimonial.js';
import { calculateTotalCarbon } from '../utils/carbonCalc.js';

// -----------------------------------------------------------------------------
// 1. Overall Impact Summary (Trees, Users, Funds, Carbon) from MongoDB
// -----------------------------------------------------------------------------
export const getImpactSummary = async (req, res) => {
  try {
    const [totalTrees, totalUsers, donations, photos] = await Promise.all([
      Photo.countDocuments({ verified: true }),
      User.countDocuments(),
      Donation.find({}, 'amount').lean(),
      Photo.find({ verified: true }, 'treeSpecies checkIns verified').lean()
    ]);

    const totalFunds = donations.reduce((sum, d) => sum + (d.amount || 0), 0);
    const totalCarbon = calculateTotalCarbon(photos);

    res.status(200).json({
      totalTrees,
      totalUsers,
      totalFunds,
      totalCarbon: Math.round(totalCarbon)
    });
  } catch (error) {
    console.error('Impact summary error:', error.message);
    res.status(500).json({ error: error.message });
  }
};

// -----------------------------------------------------------------------------
// 2. Recent Live Activity Feed from MongoDB
// -----------------------------------------------------------------------------
export const getRecentActivity = async (req, res) => {
  try {
    const recentPhotos = await Photo.find({ verified: true })
      .populate('programId', 'location state')
      .sort({ uploadDate: -1 })
      .limit(10)
      .lean();

    const activity = recentPhotos.map((p) => ({
      _id: p._id,
      username: p.userEmail ? p.userEmail.split('@')[0] : 'Green Donor',
      species: p.treeSpecies || 'Native Tree',
      city: p.programId?.location || p.programId?.state || 'India',
      uploadDate: p.uploadDate || new Date(),
      dedication: p.dedication || ''
    }));

    res.status(200).json(activity);
  } catch (error) {
    console.error('Recent activity error:', error.message);
    res.status(500).json({ error: error.message });
  }
};

// -----------------------------------------------------------------------------
// 3. Get Indian Cities Catalog from MongoDB
// -----------------------------------------------------------------------------
export const getCities = async (req, res) => {
  try {
    const cities = await City.find({ active: { $ne: false } }).sort({ name: 1 }).lean();
    res.status(200).json(cities);
  } catch (error) {
    console.error('Error fetching cities:', error.message);
    res.status(500).json({ error: error.message });
  }
};

// -----------------------------------------------------------------------------
// 4. Get Tree Species Catalog from MongoDB
// -----------------------------------------------------------------------------
export const getSpecies = async (req, res) => {
  try {
    const species = await Species.find().sort({ commonName: 1 }).lean();
    res.status(200).json(species);
  } catch (error) {
    console.error('Error fetching species:', error.message);
    res.status(500).json({ error: error.message });
  }
};

// -----------------------------------------------------------------------------
// 5. Get Community Testimonials from MongoDB
// -----------------------------------------------------------------------------
export const getTestimonials = async (req, res) => {
  try {
    const testimonials = await Testimonial.find().sort({ createdAt: -1 }).lean();
    res.status(200).json(testimonials);
  } catch (error) {
    console.error('Error fetching testimonials:', error.message);
    res.status(500).json({ error: error.message });
  }
};

// -----------------------------------------------------------------------------
// 6. Public Verified Tree Photos for Homepage Gallery from MongoDB
// -----------------------------------------------------------------------------
export const getPublicPhotos = async (req, res) => {
  try {
    const photos = await Photo.find({ verified: true })
      .populate('programId', 'title location state donationCost')
      .sort({ uploadDate: -1 })
      .lean();

    const formatted = photos.map((p) => ({
      _id: p._id,
      photoUrl: p.imageId ? `/admin/getPhoto/${p.imageId}` : (p.photoUrl || ''),
      imageId: p.imageId,
      treeSpecies: p.treeSpecies || 'Native Tree',
      description: p.description || '',
      dedication: p.dedication || '',
      cheers: p.cheers || 0,
      location: p.location,
      verification: p.verification || null,
      program: p.programId ? {
        id: p.programId._id,
        title: p.programId.title,
        location: p.programId.location,
        state: p.programId.state,
        donationCost: p.programId.donationCost
      } : null,
      donorUsername: p.userEmail ? p.userEmail.split('@')[0] : 'Green Donor',
      donorEmail: p.userEmail,
      uploadDate: p.uploadDate,
      checkIns: p.checkIns || []
    }));

    res.status(200).json(formatted);
  } catch (error) {
    console.error('Error fetching public photos:', error.message);
    res.status(500).json({ error: error.message });
  }
};
