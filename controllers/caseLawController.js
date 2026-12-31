const LegalCase = require('../models/LegalCase');
const { checkCredits, deductCredits } = require('../services/creditService');
const { sendJudgmentPdf } = require('../services/caseLawPdfService');

const escapeRegex = (value) => String(value || '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

const SEARCH_FIELDS = [
  'caseTitle', 'citation', 'citations', 'courtName', 'judgeNames', 'caseType', 'summary', 'fullText',
  'keywords', 'verdict', 'facts', 'caseLaws', 'legalIssues', 'lawsApplied', 'legalLaws',
  'precedentComparison', 'supportingContradicting', 'opposingArguments', 'strengthsWeaknesses',
];
const STOP_WORDS = new Set(['the', 'and', 'for', 'with', 'from', 'what', 'which', 'where', 'when', 'does', 'under', 'about', 'case', 'cases', 'law', 'laws', 'legal', 'search', 'find', 'show', 'tell', 'give', 'any', 'all']);
const SEARCH_SYNONYMS = {
  property: ['property', 'properties', 'land', 'immovable', 'ownership', 'title', 'possession', 'transfer', 'lease', 'tenancy', 'mutation', 'evacuee', 'auqaf', 'waqf'],
  land: ['land', 'property', 'immovable', 'ownership', 'title', 'possession', 'transfer', 'mutation', 'revenue'],
  rent: ['rent', 'tenant', 'tenancy', 'lease', 'eviction', 'landlord'],
  inheritance: ['inheritance', 'succession', 'estate', 'heir', 'property'],
  contract: ['contract', 'agreement', 'breach', 'damages', 'performance'],
};
const getSearchTerms = (value) => [...new Set(String(value || '').toLowerCase().match(/[a-z0-9]+/g) || [])]
  .filter((term) => term.length >= 2 && !STOP_WORDS.has(term));
const recordText = (value) => Array.isArray(value)
  ? value.map((item) => String(item || '')).join(' ')
  : String(value || '');
const getPublishedCitation = (value) => {
  const citation = String(value || '').trim();
  return !citation || /^(?:PAK(?:-BULK)?[- ]\w+|Imported Case(?:\s+\d+)?|Case\s+\d+)$/i.test(citation) ? '' : citation;
};
const getDisplayTitle = (item) => {
  const storedTitle = String(item.caseTitle || '').trim();
  if (storedTitle && !/^(?:Supreme Court Case|High Court Case|Imported Case(?:\s+\d+)?|Case\s+\d+)$/i.test(storedTitle)) {
    return { title: storedTitle, source: 'record' };
  }
  const text = `${item.fullText || ''}\n${item.summary || ''}`;
  const docketPattern = /\b(?:suo\s+moto|s\.?\s*m\.?\s*c\.?|civil|criminal|constitutional|constitution|family|rent|first|regular|special|execution|writ)\s+(?:appeal|petition|revision|reference|application|case)s?\s+nos?\.?\s*[\w./(), -]{1,100}/i;
  const line = text.replace(/\r/g, '').split('\n').map((value) => value.replace(/\s+/g, ' ').trim()).find((value) =>
    docketPattern.test(value));
  const docket = line?.match(docketPattern)?.[0];
  return docket
    ? { title: docket.replace(/\s+/g, ' ').replace(/[.,;]+$/, '').slice(0, 160), source: 'docket' }
    : { title: `${item.courtName || 'Court'} judgment`, source: 'unavailable' };
};
const scoreJudgment = (item, terms, rawQuery) => {
  const weights = { caseTitle: 12, keywords: 9, citation: 7, citations: 7, legalLaws: 8, lawsApplied: 8, legalIssues: 8, caseType: 5, facts: 4, verdict: 3, summary: 3, fullText: 1, caseLaws: 2, precedentComparison: 2, supportingContradicting: 1, opposingArguments: 1, strengthsWeaknesses: 1 };
  const expanded = [...new Set(terms.flatMap((term) => SEARCH_SYNONYMS[term] || [term]))];
  let score = 0;
  let originalHits = 0;
  const matchedTerms = [];
  for (const term of terms) {
    const variants = SEARCH_SYNONYMS[term] || [term];
    let matched = false;
    for (const variant of variants) {
      const pattern = new RegExp(`\\b${escapeRegex(variant)}(?:s|es)?\\b`, 'i');
      const directMatch = variant === term;
      for (const [field, weight] of Object.entries(weights)) {
        if (pattern.test(recordText(item[field]))) {
          score += directMatch ? weight : Math.max(1, Math.round(weight * 0.25));
          matched = true;
        }
      }
    }
    if (matched) {
      originalHits += 1;
      const matchingVariants = variants.filter((variant) => {
        const variantPattern = new RegExp(`\\b${escapeRegex(variant)}(?:s|es)?\\b`, 'i');
        return Object.entries(weights).some(([field, weight]) => weight && variantPattern.test(recordText(item[field])));
      });
      matchedTerms.push(...matchingVariants);
    }
  }
  for (const term of expanded.filter((value) => !terms.includes(value))) {
    const pattern = new RegExp(`\\b${escapeRegex(term)}(?:s|es)?\\b`, 'i');
    if (SEARCH_FIELDS.some((field) => pattern.test(recordText(item[field])))) score += 1;
  }
  if (originalHits < (terms.length > 1 ? Math.ceil(terms.length / 2) : 1)) return null;
  if (String(rawQuery || '').trim().length >= 3 && new RegExp(escapeRegex(rawQuery.trim()), 'i').test(SEARCH_FIELDS.map((field) => recordText(item[field])).join(' '))) score += 15;
  return { score, matchedTerms };
};
const getMatchExcerpt = (item, terms) => {
  const sources = [['Summary', item.summary], ['Judgment text', item.fullText], ['Facts', item.facts], ['Legal issues', item.legalIssues], ['Laws applied', item.legalLaws || item.lawsApplied]];
  for (const [field, value] of sources) {
    const text = recordText(value).replace(/\s+/g, ' ').trim();
    for (const term of terms) {
      const variants = SEARCH_SYNONYMS[term] || [term];
      const match = variants.map((variant) => ({ variant, index: text.toLowerCase().indexOf(variant) })).filter((entry) => entry.index >= 0).sort((a, b) => a.index - b.index)[0];
      if (match) {
        const start = Math.max(0, match.index - 110);
        const end = Math.min(text.length, match.index + match.variant.length + 260);
        return { field, text: `${start ? '…' : ''}${text.slice(start, end)}${end < text.length ? '…' : ''}` };
      }
    }
  }
  return { field: '', text: recordText(item.summary || item.fullText || item.facts).replace(/\s+/g, ' ').trim().slice(0, 360) };
};

// ─── @desc    Search Pakistani court judgments (precedents) ──────────────────
// ─── @route   GET /api/case-laws/search?query=<term>&court=<SC|HIGH COURT>&year=<YYYY>&citation=<term>
// ─── @access  Public
const searchCaseLaws = async (req, res) => {
  try {
    const query = String(req.query?.query ?? req.query?.q ?? '').trim();
    const court = String(req.query?.court ?? '').trim();
    const year = String(req.query?.year ?? '').trim();
    const citationQuery = String(req.query?.citation ?? '').trim();
    const terms = getSearchTerms(query);
    const filters = [];

    if (terms.length) {
      const expanded = [...new Set(terms.flatMap((term) => SEARCH_SYNONYMS[term] || [term]))];
      const textFilters = expanded.flatMap((term) => {
        const pattern = new RegExp(`\\b${escapeRegex(term)}(?:s|es)?\\b`, 'i');
        return SEARCH_FIELDS.map((field) => ({ [field]: pattern }));
      });
      filters.push({ $or: textFilters });
    }
    if (court) filters.push({ courtName: { $regex: escapeRegex(court), $options: 'i' } });
    if (year) {
      const yearPattern = new RegExp(`\\b${escapeRegex(year)}\\b`);
      filters.push({ $or: [
        { judgmentDate: { $gte: new Date(`${year}-01-01T00:00:00.000Z`), $lt: new Date(`${Number(year) + 1}-01-01T00:00:00.000Z`) } },
        { decisionDate: { $gte: new Date(`${year}-01-01T00:00:00.000Z`), $lt: new Date(`${Number(year) + 1}-01-01T00:00:00.000Z`) } },
        ...['citation', 'citations', 'summary', 'fullText'].map((field) => ({ [field]: yearPattern })),
      ] });
    }
    if (citationQuery) {
      const pattern = { $regex: escapeRegex(citationQuery), $options: 'i' };
      filters.push({ $or: [{ citation: pattern }, { citations: pattern }, { summary: pattern }, { fullText: pattern }] });
    }

    const filter = { createdBy: null, userId: null, ...(filters.length ? { $and: filters } : {}) };
    const candidates = await LegalCase.find(filter)
      .select('caseTitle citation citations courtName courtType judgeNames caseType summary fullText facts keywords legalIssues legalLaws lawsApplied verdict caseLaws precedentComparison supportingContradicting opposingArguments strengthsWeaknesses judgmentPdfId judgmentPdfName createdAt judgmentDate decisionDate')
      .limit(terms.length ? 1500 : 100)
      .lean();

    const ranked = candidates.map((item) => ({
      item,
      ranking: terms.length ? scoreJudgment(item, terms, query) : { score: 0, matchedTerms: [] },
    })).filter(({ ranking }) => !terms.length || ranking);
    ranked.sort((a, b) => b.ranking.score - a.ranking.score);
    const seenJudgments = new Set();
    const uniqueRanked = ranked.filter(({ item }) => {
      const display = getDisplayTitle(item);
      const normalizedText = recordText(item.fullText || item.summary).replace(/\s+/g, ' ').trim().slice(0, 500).toLowerCase();
      const key = display.source === 'docket'
        ? `${String(item.courtName || '').toLowerCase()}|${display.title.toLowerCase()}`
        : `${display.title.toLowerCase()}|${normalizedText}`;
      if (seenJudgments.has(key)) return false;
      seenJudgments.add(key);
      return true;
    });
    const judgments = uniqueRanked.slice(0, 25).map(({ item, ranking }) => {
      const display = getDisplayTitle(item);
      const excerpt = getMatchExcerpt(item, terms);
      return {
        ...item,
        displayCaseTitle: display.title,
        titleSource: display.source,
        citation: getPublishedCitation(item.citation || item.citations),
        publishedDate: item.judgmentDate || item.decisionDate || null,
        matchExcerpt: excerpt.text,
        matchField: excerpt.field,
        matchedTerms: ranking.matchedTerms,
      };
    });

    const [repositoryTotal, repositoryCourts] = await Promise.all([
      LegalCase.countDocuments({ createdBy: null, userId: null }),
      LegalCase.distinct('courtName', { createdBy: null, userId: null }),
    ]);
    const courtsInRepository = repositoryCourts.filter(Boolean).sort();
    console.log('Case Laws Search:', JSON.stringify({ query, court, year, hasCitation: Boolean(citationQuery), found: judgments.length }));

    return res.status(200).json({
      success: true,
      counts: { judgments: judgments.length, repository: repositoryTotal },
      coverage: { courts: courtsInRepository, totalJudgments: repositoryTotal },
      judgments,
    });
  } catch (error) {
    console.error('Case laws search error:', error?.message || String(error));
    return res.status(500).json({ success: false, message: 'Server error while searching case laws.' });
  }
};

const getJudgmentPdf = async (req, res) => {
  try {
    const judgment = await LegalCase.findOne({
      _id: req.params.id,
      createdBy: null,
      userId: null,
    }).select('judgmentPdfId');
    if (!judgment) return res.status(404).json({ success: false, message: 'Judgment not found.' });
    if (!judgment.judgmentPdfId) return res.status(404).json({ success: false, message: 'No PDF is attached to this judgment.' });
    const sent = await sendJudgmentPdf(judgment.judgmentPdfId, res);
    if (!sent && !res.headersSent) return res.status(404).json({ success: false, message: 'Judgment PDF not found.' });
  } catch (error) {
    console.error('Judgment PDF request failed:', error?.message || error);
    if (!res.headersSent) res.status(500).json({ success: false, message: 'Could not load judgment PDF.' });
  }
};
const getSimilarCases = async (req, res) => {
  try {
    const caseId = req.params.id;
    if (!caseId || caseId === 'undefined' || !/^[a-f\d]{24}$/i.test(caseId)) {
      return res.status(400).json({ success: false, message: 'A valid case id is required.' });
    }
    const source = await LegalCase.findOne({ _id: caseId, createdBy: null, userId: null }).lean();
    if (!source) {
      return res.status(404).json({ success: false, message: 'Case not found.' });
    }

    // Build search keywords from the case's facts, summary and laws applied.
    const sourceText = [
      source.caseTitle,
      source.summary,
      source.facts,
      Array.isArray(source.legalLaws) ? source.legalLaws.join(' ') : String(source.legalLaws || ''),
    ].filter(Boolean).join(' ');

    const commonWords = new Set([
      'the', 'and', 'was', 'were', 'that', 'this', 'with', 'from', 'have', 'has',
      'his', 'her', 'who', 'for', 'not', 'all', 'any', 'are', 'case', 'court',
      'which', 'had', 'their', 'shall', 'under', 'against', 'accused', 'section',
    ]);
    const keywords = [...new Set(
      sourceText.toLowerCase()
        .replace(/[^a-z0-9\u0600-\u06FF\s-]/g, ' ')
        .split(/\s+/)
        .filter((word) => word.length >= 4 && !commonWords.has(word))
    )].slice(0, 12);

    let similarCases = [];
    if (keywords.length > 0) {
      try {
        similarCases = await LegalCase
          .find({ createdBy: null, userId: null, _id: { $ne: source._id }, $text: { $search: keywords.join(' ') } }, { score: { $meta: 'textScore' } })
          .sort({ score: { $meta: 'textScore' } })
          .limit(5)
          .select('caseTitle citation courtName summary facts createdAt judgmentDate')
          .lean();
      } catch (textIndexError) {
        similarCases = [];
      }

      if (similarCases.length === 0) {
        const regexConditions = keywords.flatMap((keyword) => [
          { caseTitle: { $regex: escapeRegex(keyword), $options: 'i' } },
          { summary: { $regex: escapeRegex(keyword), $options: 'i' } },
          { facts: { $regex: escapeRegex(keyword), $options: 'i' } },
        ]);
        similarCases = await LegalCase
          .find({ createdBy: null, userId: null, _id: { $ne: source._id }, $or: regexConditions })
          .limit(5)
          .select('caseTitle citation courtName summary facts createdAt judgmentDate')
          .lean();
      }
    }

    console.log('Similar Cases for', source.caseTitle?.slice(0, 50), '→', similarCases.length);

    return res.status(200).json({
      success: true,
      count: similarCases.length,
      basedOnKeywords: keywords.slice(0, 8),
      similarCases,
    });
  } catch (error) {
    console.error('Similar cases error:', error?.message || String(error));
    return res.status(500).json({
      success: false,
      message: error?.message || 'Server error while finding similar cases.',
    });
  }
};

// ─── POST /api/case-laws/summarize ───────────────────────────────────────────
// @desc   Generate AI summary of a case by caseId
// @access Private (JWT)
const summarizeCase = async (req, res) => {
  try {
    const caseId = req.params.caseId;
    const userId = req.user?._id || req.user?.id;

    if (!caseId) {
      return res.status(400).json({ success: false, message: 'caseId parameter is required.' });
    }
    if (!userId) {
      return res.status(401).json({ success: false, message: 'Unauthorized.' });
    }

    const legalCase = await LegalCase.findById(caseId);
    if (!legalCase) return res.status(404).json({ success: false, message: 'Case not found.' });

    // Use case fullText or fallback to summary + facts
    const sourceText = legalCase.fullText || `${legalCase.caseTitle}\n${legalCase.summary}\n${legalCase.facts || ''}`.trim();
    if (!sourceText) {
      return res.status(400).json({ success: false, message: 'No case text available for summary.' });
    }

    // Cap text length for AI
    const cappedText = sourceText.replace(/\s+/g, ' ').trim().slice(0, 12000);

    const systemPrompt =
      'You are a Pakistani legal analyst. Provide a concise summary of the case in 3-4 paragraphs. Highlight the key facts, the legal issue, the court\'s reasoning, and the outcome. Use professional Pakistani legal tone.';

    const creditCheck = await checkCredits(userId, 2);
    if (!creditCheck.success) {
      return res.status(402).json({
        success: false,
        message: creditCheck.message || 'Insufficient credits. Please subscribe to continue.',
      });
    }

    const summary = await generateAIResponse(
      systemPrompt,
      cappedText,
      { userPrompt: 'Summarize this case', temperature: 0.3, maxTokens: 800 }
    );

    const deduction = await deductCredits(userId, 2);

    return res.status(200).json({
      success: true,
      credits: deduction?.newCredits,
      data: { summary, credits: deduction?.newCredits },
    });
  } catch (error) {
    console.error('Summarize case error:', error?.message || String(error));
    return res.status(500).json({ success: false, message: 'Unable to generate summary.' });
  }
};

// ─── POST /api/case-laws/extract-principles ──────────────────────────────────
// @desc   Extract legal principles from a case by caseId
// @access Private (JWT)
const extractPrinciplesCase = async (req, res) => {
  try {
    const caseId = req.params.caseId;
    const userId = req.user?._id || req.user?.id;

    if (!caseId) {
      return res.status(400).json({ success: false, message: 'caseId parameter is required.' });
    }
    if (!userId) {
      return res.status(401).json({ success: false, message: 'Unauthorized.' });
    }

    const legalCase = await LegalCase.findById(caseId);
    if (!legalCase) return res.status(404).json({ success: false, message: 'Case not found.' });

    const sourceText = legalCase.fullText || `${legalCase.caseTitle}\n${legalCase.summary}\n${legalCase.facts || ''}`.trim();
    if (!sourceText) {
      return res.status(400).json({ success: false, message: 'No case text available for principles extraction.' });
    }

    // Cap text length
    const cappedText = sourceText.replace(/\s+/g, ' ').trim().slice(0, 12000);

    const systemPrompt =
      'You are a Pakistani legal analyst. Extract 5-7 key legal principles from this case text. Each principle should be a concise statement. Focus on: applicable laws/sections, legal reasoning, and the court\'s holding. Use professional Pakistani legal tone. Return as a JSON array of strings, e.g., ["Principle 1: ...", "Principle 2: ..."]. No markdown, no explanations.';

    const creditCheck = await checkCredits(userId, 1);
    if (!creditCheck.success) {
      return res.status(402).json({
        success: false,
        message: creditCheck.message || 'Insufficient credits. Please subscribe to continue.',
      });
    }

    const principlesResp = await generateAIResponse(
      systemPrompt,
      cappedText,
      { userPrompt: 'Extract legal principles', temperature: 0.2, maxTokens: 800 }
    );

    const deduction = await deductCredits(userId, 1);

    let principles = [];
    try {
      principles = JSON.parse(String(principlesResp || '[]'));
      if (!Array.isArray(principles)) principles = [String(principlesResp || '')];
    } catch {
      // Fallback: split by sentences and take first 7
      principles = String(principlesResp || '')
        .split('.')
        .filter((s) => s.trim().length > 10)
        .slice(0, 7)
        .map((s) => s.trim() + '.');
    }

    return res.status(200).json({
      success: true,
      credits: deduction?.newCredits,
      data: { principles, credits: deduction?.newCredits },
    });
  } catch (error) {
    console.error('Extract principles case error:', error?.message || String(error));
    return res.status(500).json({ success: false, message: 'Unable to extract principles.' });
  }
};

module.exports = { searchCaseLaws, getJudgmentPdf, getSimilarCases, summarizeCase, extractPrinciplesCase };
