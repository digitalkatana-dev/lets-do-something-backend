const { Router } = require('express');
const { model } = require('mongoose');
const multer = require('multer');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const { authorize, protect } = require('../permissions');

const Memory = model('Memory');
const router = Router();

// Rules live in src/abac/policies.json
const canRead = authorize('read', 'memories', { anonymous: true });
const canCreate = protect('create', 'memories');
const canUpdate = protect('update', 'memories', { load: { model: Memory } });
const canDelete = protect('delete', 'memories', { load: { model: Memory } });

// Memories are public, so only expose safe fields of the documents they link to.
const publicEvent = { path: 'event', select: '-invitedGuests -attendees' };
const publicAuthor = {
  path: 'createdBy',
  select: 'firstName lastName profilePic',
};

// ---- Local image storage ----
// Resolve from the project root (not process.cwd()) so it's the same folder
// no matter where the server is started from.
const MEMORIES_DIR = path.resolve(__dirname, '../../assets/memories'); // adjust to your layout
const MEMORIES_URL =
  'https://dosomething-backend.onrender.com/api/assets/memories';

fs.mkdirSync(MEMORIES_DIR, { recursive: true });
const ALLOWED_TYPES = {
  'image/jpeg': '.jpg',
  'image/png': '.png',
  'image/webp': '.webp',
  'image/gif': '.gif',
};

const storage = multer.diskStorage({
  destination: (req, file, cb) => cb(null, MEMORIES_DIR),
  // Random name; never trust the client's filename or extension
  filename: (req, file, cb) => {
    const ext = ALLOWED_TYPES[file.mimetype];
    cb(null, `${crypto.randomUUID()}${ext}`);
  },
});

const fileFilter = (req, file, cb) => {
  ALLOWED_TYPES[file.mimetype]
    ? cb(null, true)
    : cb({ message: 'Unsupported file format.' }, false);
};

const upload = multer({
  storage,
  fileFilter,
  limits: { fileSize: 10 * 1024 * 1024, fieldSize: 1 * 1024 * 1024 }, // 10 MB
});

// Only touches files inside MEMORIES_DIR (old Cloudinary URLs are ignored)
const removeImageFile = async (imageUrl) => {
  if (
    typeof imageUrl !== 'string' ||
    !imageUrl.startsWith(`${MEMORIES_URL}/`)
  ) {
    return;
  }
  const filePath = path.join(MEMORIES_DIR, path.basename(imageUrl));
  try {
    await fs.promises.unlink(filePath);
  } catch (err) {
    if (err.code !== 'ENOENT') console.error('Error removing image:', err);
  }
};

// Create
router.post(
  '/api/memories',
  canCreate,
  upload.single('memory'),
  async (req, res) => {
    let errors = {};

    if (!req?.file) {
      errors.message = 'An image is required!';
      return res.status(400).json(errors);
    }

    try {
      const memoryData = {
        date: req?.body?.date,
        location: req?.body?.location,
        image: `${MEMORIES_URL}/${req.file.filename}`,
        event: req?.body?.eventId,
        createdBy: req?.profile?._id,
      };

      const newMemory = new Memory(memoryData);
      await newMemory?.save();

      const memories = await Memory.find({}).populate(publicAuthor);

      res.status(201).json({
        newMemory,
        memories,
        success: 'Memory created successfully!',
      });
    } catch (err) {
      console.log(err);
      // Don't leave an orphaned file if the DB save failed
      await removeImageFile(`${MEMORIES_URL}/${req.file.filename}`);
      errors.message = 'Error creating memory!';
      return res.status(400).json(errors);
    }
  },
);

// Read
router.get('/api/memories', canRead, async (req, res) => {
  let errors = {};
  const hasId = req?.query?.id;

  try {
    let memories;

    if (hasId) {
      memories = await Memory.findById(hasId)
        .populate(publicEvent)
        .populate(publicAuthor);

      if (!memories) {
        errors.message = 'Error, memory not found!';
        return res.status(404).json(errors);
      }
    } else {
      memories = await Memory.find({}).populate(publicAuthor);
    }

    res.json(memories);
  } catch (err) {
    console.log(err);
    errors.message = 'Error getting memories!';
    return res.status(400).json(errors);
  }
});

// Update
router.put('/api/memories/:id', canUpdate, async (req, res) => {
  let errors = {};
  const { id } = req?.params;
  // Creator and image path can't be changed through this route
  const { createdBy, _id, image, ...changes } = req?.body ?? {};

  try {
    const updated = await Memory.findByIdAndUpdate(
      id,
      {
        $set: changes,
      },
      {
        new: true,
      },
    );

    if (!updated) {
      errors.message = 'Error, memory not found!';
      return res.status(404).json(errors);
    }

    res.json({ message: 'Memory updated successfully!' });
  } catch (err) {
    console.log(err);
    errors.message = 'Error updating memory!';
    return res.status(400).json(errors);
  }
});

// Delete
router.delete('/api/memories/:id/delete', canDelete, async (req, res) => {
  let errors = {};
  const { id } = req?.params;

  try {
    const deleted = await Memory.findByIdAndDelete(id);

    if (!deleted) {
      errors.message = 'Error, memory not found!';
      return res.status(404).json(errors);
    }

    await removeImageFile(deleted.image);

    const allMemories = await Memory.find({}).populate(publicAuthor);

    res.json({
      deleted,
      allMemories,
      success: 'Memory forgotten successfully!',
    });
  } catch (err) {
    console.log(err);
    errors.message = 'Error forgetting memory!';
    return res.status(400).json(errors);
  }
});

module.exports = router;
