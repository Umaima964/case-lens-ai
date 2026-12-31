const express = require('express');
const router = express.Router();

const { searchCaseLaws, getJudgmentPdf, getSimilarCases } = require('../controllers/caseLawController');

// ─── Case Laws (Pakistani Precedents) Routes ───────────────────────────────────

// GET  /api/case-laws/search  → search judgments (query / court / year / citation)
router.get('/search', searchCaseLaws);

// Open a public case law's attached judgment PDF.
router.get('/:id/pdf', getJudgmentPdf);

// GET  /api/case-laws/similar/:id → related precedents for one case
router.get('/similar/:id', getSimilarCases);

module.exports = router;
