const { Router } = require('express');
const path = require('path');
const fs = require('fs');
const { protect } = require('../permissions');
const router = Router();

// Managing server files is admin-only (policies: no rule for `assets` except admins-full-access)
// Files themselves are served by express.static in index.js (/api/assets/...)
const canRead = protect('read', 'assets');

const listDirectory = (dir) => (req, res) => {
  fs.readdir(dir, (err, files) => {
    if (err) {
      console.error('Error reading directory:', err);
      return res.status(500).send('Error reading directory');
    }
    res.json({ files });
  });
};

const assetsDir = path.join(__dirname, '../../assets');

// Show Contents assets
router.get('/api/assets/contents', canRead, listDirectory(assetsDir));

// Show Contents memories
router.get(
  '/api/assets/contents/memories',
  canRead,
  listDirectory(path.join(assetsDir, 'memories')),
);

// Show Contents avatars
router.get(
  '/api/assets/contents/avatars',
  canRead,
  listDirectory(path.join(assetsDir, 'avatars')),
);

// Show Contents covers
router.get(
  '/api/assets/contents/covers',
  canRead,
  listDirectory(path.join(assetsDir, 'covers')),
);

module.exports = router;
