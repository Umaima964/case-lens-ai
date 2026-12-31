const mongoose = require('mongoose');
const LegalCase = require('../models/LegalCase');
const Statute = require('../models/Statute');
const LegalTerm = require('../models/LegalTerm');
const ChatSession = require('../models/ChatSession');
// const { MAX_MESSAGES_PER_SESSION } = require('./chatSessionController');
const { generateAIResponse } = require('../services/aiService');
const { checkCredits, deductCredits } = require('../services/creditService');

const CREDIT_COSTS = {
  chat: 1,
  caseAnalysis: 5,
  drafting: 3,
  summary: 2,
  explain: 1,
  dictionaryAI: 1,
};

// ─── In-Memory Case Store (fallback when MongoDB is unavailable) ────────────
let inMemoryCases = [];

// Helper: find case by ID in memory
const findCaseByIdInMemory = (id) => {
  return inMemoryCases.find((c) => c._id === id);
};

// Helper: escape regex special characters
const escapeRegex = (value) => String(value || '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

const CASE_TEXT_FIELDS = [
  'caseTitle', 'citation', 'citations', 'courtName', 'judgeNames', 'caseType',
  'summary', 'fullText', 'keywords', 'verdict', 'facts', 'caseLaws',
  'precedentComparison', 'supportingContradicting', 'opposingArguments',
  'strengthsWeaknesses', 'legalIssues', 'lawsApplied', 'legalLaws',
];

const LEGAL_TOPIC_PATTERN = /\b(?:law|legal|case\s+law|legal\s+case|section|article|act|statute|court|judg(?:e)?ment|precedent|citation|property|land|tenant|rent|lease|inheritance|succession|contract|agreement|consideration|estoppel|tort|injunction|jurisdiction|easement|mortgage|probate|fiduciary|divorce|custody|marriage|bail|crime|criminal|civil|murder|theft|fraud|constitution|rights|plaint|petition|appeal|fir|police|evidence|punishment|liability|damages|notice|eviction|ownership|title deed|registry|transfer|possession|qabza|jaidad)\b/i;

const SEARCH_STOP_WORDS = new Set([
  'what', 'when', 'where', 'which', 'with', 'from', 'that', 'this', 'have', 'does',
  'under', 'about', 'into', 'your', 'please', 'explain', 'define', 'how', 'tell',
  'me', 'the', 'and', 'for', 'are', 'was', 'were', 'can', 'you', 'case', 'cases',
  'law', 'laws', 'legal', 'old', 'past', 'search', 'find', 'any', 'some', 'give',
]);

const getSearchTerms = (message) => [...new Set(
  String(message || '').toLowerCase().match(/[a-z0-9]+/g) || []
)].filter((term) => term.length >= 3 && !SEARCH_STOP_WORDS.has(term)).slice(0, 8);

const fieldText = (value) => Array.isArray(value)
  ? value.map((item) => (typeof item === 'string' ? item : JSON.stringify(item))).join(' ')
  : String(value || '');

const cleanText = (value, max = 2000) => String(value || '').replace(/\s+/g, ' ').trim().slice(0, max);

const answerText = (result) => (typeof result === 'string' ? result : String(result?.text || ''));
const answerCanContinue = (result) => typeof result === 'object' && result?.canContinue === true;
const cleanLegalAnswer = (value) => String(value || '')
  .replace(/\bPAK-\d+\b/gi, '')
  .split('\n')
  .flatMap((line) => {
    const trimmed = line.trim();
    if (!trimmed) return [''];
    if (/^\s*\|?\s*:?-{2,}(?:\s*\|\s*:?-{2,})+\s*\|?\s*$/.test(trimmed)) return [];
    if (/^\s*\|?\s*case\s*\(citation\)\s*\|.*core\s+holding.*\|\s*$/i.test(trimmed)) return [];
    if (trimmed.includes('|')) {
      const cells = trimmed.replace(/^\|/, '').replace(/\|$/, '').split('|').map((cell) => cell.trim()).filter(Boolean);
      if (cells.length >= 2) return [`- **${cells[0]}** — ${cells.slice(1).join(' — ')}`];
      return cells.length ? [cells[0]] : [];
    }
    return [line.replace(/\s{2,}/g, ' ')];
  })
  .join('\n')
  .replace(/\n{3,}/g, '\n\n')
  .trim();
const publicCitation = (value) => /^PAK-\d+$/i.test(String(value || '').trim()) ? '' : String(value || '').trim();

const scoreCaseMatch = (legalCase, terms, message) => {
  const weights = { caseTitle: 7, legalLaws: 6, lawsApplied: 6, legalIssues: 5, keywords: 5, facts: 4, summary: 3, fullText: 1 };
  let score = 0;
  let matchedTerms = 0;
  for (const term of terms) {
    const pattern = new RegExp(`\\b${escapeRegex(term)}(?:s|es)?\\b`, 'i');
    let found = false;
    for (const [field, weight] of Object.entries(weights)) {
      if (pattern.test(fieldText(legalCase?.[field]))) {
        score += weight;
        found = true;
      }
    }
    if (found) matchedTerms += 1;
  }
  const requiredTerms = terms.length <= 2 ? 1 : 2;
  if (matchedTerms < requiredTerms) return 0;
  if (new RegExp(escapeRegex(String(message || '').trim()), 'i').test(fieldText(legalCase?.caseTitle))) score += 12;
  return score + matchedTerms * 3;
};

const getSectionQuery = (message) => {
  const match = String(message || '').match(/\b(?:section|sec\.?|s\.?)\s*(\d+[a-z]?(?:\([^)]+\))?)\b/i)
    || String(message || '').match(/\bPPC\s*(\d+[a-z]?)\b/i);
  return match ? match[1] : null;
};

const scoreSectionCase = (legalCase, sectionNumber) => {
  const numberRegex = new RegExp(`\\b${escapeRegex(sectionNumber)}\\b`, 'i');
  const contextRegex = /\b(?:section|sec\.?|ppc)\b|pakistan\s+penal\s+code/i;
  const fields = CASE_TEXT_FIELDS.map((field) => {
    const value = legalCase?.[field];
    return [field, Array.isArray(value) ? value.join(' ') : String(value || '')];
  });
  const numberFields = fields.filter(([, value]) => numberRegex.test(value));
  const coLocated = fields.filter(([, value]) => numberRegex.test(value) && contextRegex.test(value));
  if (!numberFields.length || !fields.some(([, value]) => contextRegex.test(value))) return 0;
  const structuredMatch = fields.some(([field, value]) =>
    ['legalLaws', 'lawsApplied', 'legalIssues'].includes(field) && numberRegex.test(value) && contextRegex.test(value));
  return (structuredMatch ? 100 : 0) + (coLocated.length ? 50 : 0) + coLocated.length * 5 + numberFields.length;
};

// Helper: search cases in memory
const searchCasesInMemory = (queryOrKeywords) => {
  const rawTerm = Array.isArray(queryOrKeywords)
    ? queryOrKeywords.join(' ').trim()
    : String(queryOrKeywords || '').trim();
  if (!rawTerm) return [];

  const searchRegex = new RegExp(escapeRegex(rawTerm), 'i');
  const pool = [
    ...inMemoryCases,
    ...(Array.isArray(global.memoryDB?.cases) ? global.memoryDB.cases : []),
  ];

  return pool
    .filter((c) => {
      if (!c || !c.caseTitle) return false;
      const legalLawsText = Array.isArray(c.legalLaws)
        ? c.legalLaws.join(' ')
        : String(c.legalLaws || '');
      const keywordsText = Array.isArray(c.keywords)
        ? c.keywords.join(' ')
        : String(c.keywords || '');
      const fields = [
        c.caseTitle,
        c.summary,
        c.facts,
        legalLawsText,
        c.citation,
        keywordsText,
      ];
      return fields.some((field) => field && searchRegex.test(String(field)));
    })
    .slice(0, 5);
};

// Mock ChatSession model for in-memory fallback (stored in memory)
const inMemoryChatSession = {
  findOne: async (filter) => {
    if (filter?.userId && filter?.caseId) {
      return {
        _id: Date.now().toString(),
        userId: filter.userId,
        caseId: filter.caseId,
        title: 'New Chat',
        messages: [],
      };
    }
    return null;
  },
  create: async (data) => {
    const session = {
      _id: Date.now().toString(),
      userId: data.userId,
      caseId: data.caseId,
      title: data.title || 'New Chat',
      messages: [],
    };
    inMemoryCases.push(session); // reuse inMemoryCases as session store
    return session;
  },
  find: () => [],
  findById: () => null,
};

// ─── chatWithAI ────────────────────────────────────────────────────────────

// Real implementation uses MongoDB LegalCase search + AI. Fallback uses in-memory.

const chatWithAI = async (req, res) => {
  try {
    const continuation = req.body?.continuation && typeof req.body.continuation === 'object'
      ? req.body.continuation
      : null;
    const raw =
      continuation?.question ?? req.body?.message ?? req.body?.question ?? req.body?.prompt ?? req.body?.query ?? '';
    const message = String(raw).trim();
    const previousAnswer = String(continuation?.previousAnswer || '').trim();

    if (!message) {
      return res.status(400).json({
        success: false,
        message: 'A message is required to process the AI request.',
      });
    }

    if (message.length > 4000) {
      return res.status(400).json({
        success: false,
        message: 'The message is too long. Please limit it to 4000 characters.',
      });
    }

    if (continuation && (!previousAnswer || previousAnswer.length > 12000)) {
      return res.status(400).json({
        success: false,
        message: 'The earlier answer is missing or too long to continue safely.',
      });
    }

    // Too-short input — ask for a complete question (allow 3+ char terms like "bail")
    if (message.length < 3) {
      return res.status(200).json({
        success: true,
        data: {
          question: message,
          answer: 'Please ask a complete question so I can search the case repository effectively.',
          citedCases: [],
        },
      });
    }

    if (!LEGAL_TOPIC_PATTERN.test(message)) {
      return res.status(200).json({
        success: true,
        data: {
          question: message,
          answer: 'I can help with Pakistani legal terms, statutes, case law, and legal research. Please ask a question related to law.',
          citedCases: [],
        },
      });
    }

    const userId = req.user?._id || req.user?.id;
    if (userId) {
      const creditCheck = await checkCredits(userId, CREDIT_COSTS.chat);
      if (!creditCheck.success) {
        return res.status(402).json({
          success: false,
          message: creditCheck.message || 'Insufficient credits. Please subscribe to continue.',
        });
      }
    }

    // ── 1. Search MongoDB using keywords & case-insensitive Regex ────────────
    const effectiveKeywords = getSearchTerms(message);
    const sectionNumber = getSectionQuery(message);
    const isDbConnected = Boolean(global.dbConnected || mongoose.connection.readyState === 1);
    let relevantCases = [];

    if (isDbConnected) {
      try {
        if (sectionNumber) {
          const numberPattern = new RegExp(`\\b${escapeRegex(sectionNumber)}\\b`, 'i');
          const contextPattern = /\b(?:section|sec\.?|ppc)\b|pakistan\s+penal\s+code/i;
          relevantCases = await LegalCase.find({
            createdBy: null,
            userId: null,
            $and: [
              { $or: CASE_TEXT_FIELDS.map((field) => ({ [field]: numberPattern })) },
              { $or: CASE_TEXT_FIELDS.map((field) => ({ [field]: contextPattern })) },
            ],
          }).limit(500).lean();
          relevantCases = relevantCases
            .map((legalCase) => ({ legalCase, score: scoreSectionCase(legalCase, sectionNumber) }))
            .filter((item) => item.score > 0)
            .sort((a, b) => b.score - a.score)
            .slice(0, 5)
            .map((item) => item.legalCase);
        } else {
          if (effectiveKeywords.length) {
            const keywordQueries = effectiveKeywords.flatMap((keyword) => {
              const pattern = new RegExp(`\\b${escapeRegex(keyword)}(?:s|es)?\\b`, 'i');
              return CASE_TEXT_FIELDS.map((field) => ({ [field]: pattern }));
            });
            const candidates = await LegalCase.find({
              createdBy: null,
              userId: null,
              $or: keywordQueries,
            }).limit(400).lean();
            relevantCases = candidates
              .map((legalCase) => ({ legalCase, score: scoreCaseMatch(legalCase, effectiveKeywords, message) }))
              .filter((item) => item.score > 0)
              .sort((a, b) => b.score - a.score)
              .slice(0, 5)
              .map((item) => item.legalCase);
          }
        }
      } catch (dbError) {
        console.error('MongoDB case search error, falling back to in-memory:', dbError?.message || String(dbError));
        relevantCases = [];
      }
    }

    // ── 2. Fall back to inMemoryCases if MongoDB returned nothing ─────────────
    if (relevantCases.length === 0 && sectionNumber) {
      const inMemoryPool = [
        ...inMemoryCases,
        ...(Array.isArray(global.memoryDB?.cases) ? global.memoryDB.cases : []),
      ];
      relevantCases = inMemoryPool
        .map((legalCase) => ({ legalCase, score: scoreSectionCase(legalCase, sectionNumber) }))
        .filter((item) => item.score > 0)
        .sort((a, b) => b.score - a.score)
        .slice(0, 5)
        .map((item) => item.legalCase);
    } else if (relevantCases.length === 0) {
      const memoryPool = [
        ...inMemoryCases,
        ...(Array.isArray(global.memoryDB?.cases) ? global.memoryDB.cases : []),
      ];
      relevantCases = memoryPool
        .map((legalCase) => ({ legalCase, score: scoreCaseMatch(legalCase, effectiveKeywords, message) }))
        .filter((item) => item.score > 0)
        .sort((a, b) => b.score - a.score)
        .slice(0, 5)
        .map((item) => item.legalCase);
    }

    let relevantStatutes = [];
    if (isDbConnected && effectiveKeywords.length) {
      try {
        const statuteTerms = sectionNumber ? [sectionNumber, ...effectiveKeywords] : effectiveKeywords;
        const statuteQueries = statuteTerms.flatMap((term) => {
          const pattern = new RegExp(`\\b${escapeRegex(term)}(?:s|es)?\\b`, 'i');
          return ['sectionNumber', 'actName', 'title', 'sectionText', 'keywords'].map((field) => ({ [field]: pattern }));
        });
        const statuteCandidates = await Statute.find({ $or: statuteQueries }).limit(150).lean();
        relevantStatutes = statuteCandidates
          .map((statute) => {
            const content = ['sectionNumber', 'actName', 'title', 'sectionText', 'keywords']
              .map((field) => fieldText(statute[field])).join(' ');
            const score = statuteTerms.reduce((total, term) => total + (new RegExp(`\\b${escapeRegex(term)}(?:s|es)?\\b`, 'i').test(content) ? 1 : 0), 0);
            return { statute, score };
          })
          .filter((item) => item.score > 0)
          .sort((a, b) => b.score - a.score)
          .slice(0, 5)
          .map((item) => item.statute);
      } catch (statuteError) {
        console.error('MongoDB statute search error:', statuteError?.message || String(statuteError));
      }
    }

    const statuteContextForQuery = relevantStatutes.map((statute) => [
      `Section: ${cleanText(statute.sectionNumber, 100)}`,
      `Act: ${cleanText(statute.actName, 150)}`,
      `Title: ${cleanText(statute.title, 200)}`,
      `Text: ${cleanText(statute.sectionText, 1800)}`,
    ].join('\n')).join('\n\n');

    let relevantTerms = [];
    if (isDbConnected && effectiveKeywords.length) {
      try {
        const termQueries = effectiveKeywords.flatMap((term) => {
          const pattern = new RegExp(`\\b${escapeRegex(term)}(?:s|es)?\\b`, 'i');
          return ['term', 'englishDefinition', 'urduExplanation', 'example', 'relatedTerms'].map((field) => ({ [field]: pattern }));
        });
        relevantTerms = await LegalTerm.find({ $or: termQueries }).limit(3).lean();
      } catch (termError) {
        console.error('MongoDB legal term search error:', termError?.message || String(termError));
      }
    }
    const termContextForQuery = relevantTerms.map((term) => [
      `Term: ${cleanText(term.term, 120)}`,
      `Definition: ${cleanText(term.englishDefinition, 700)}`,
      term.urduExplanation ? `Urdu explanation: ${cleanText(term.urduExplanation, 500)}` : null,
    ].filter(Boolean).join('\n')).join('\n\n');

    console.log('Found Cases:', relevantCases.length);

    const persistChatSession = async (answer, cited = [], canContinue = false) => {
      if (!isDbConnected || !userId) return req.body?.sessionId || null;
      try {
        let session = null;
        if (req.body?.sessionId && mongoose.isValidObjectId(req.body.sessionId)) {
          session = await ChatSession.findOne({ _id: req.body.sessionId, userId });
        }
        if (!session) {
          session = await ChatSession.create({
            userId,
            title: message.slice(0, 80) || 'New Chat',
            messages: [],
          });
        } else if (!session.title || session.title === 'New Chat') {
          session.title = message.slice(0, 80);
        }
        if (continuation) {
          const lastAssistant = [...session.messages].reverse().find((item) => item.role === 'assistant' || item.role === 'ai');
          if (!lastAssistant || lastAssistant.canContinue !== true || String(lastAssistant.text || '').trim() !== previousAnswer) {
            throw new Error('The chat answer changed before it could be continued. Please reload the conversation.');
          }
          lastAssistant.text = `${lastAssistant.text}\n\n${answer}`;
          lastAssistant.canContinue = canContinue;
          const existingIds = new Set((lastAssistant.citedCases || []).map((item) => String(item?._id || item?.citation || item?.caseTitle || item)));
          lastAssistant.citedCases = [
            ...(lastAssistant.citedCases || []),
            ...(Array.isArray(cited) ? cited : []).filter((item) => !existingIds.has(String(item?._id || item?.citation || item?.caseTitle || item))),
          ];
        } else {
          session.messages.push({ role: 'user', text: message, createdAt: new Date() });
          session.messages.push({
            role: 'assistant',
            text: answer,
            citedCases: Array.isArray(cited) ? cited : [],
            canContinue,
            createdAt: new Date(),
          });
        }
        await session.save();
        return session._id;
      } catch (sessionError) {
        console.error('Persist chat session error:', sessionError?.message || String(sessionError));
        if (continuation) throw sessionError;
        return req.body?.sessionId || null;
      }
    };

    if (continuation) {
      const continuationCases = relevantCases.map((legalCase, index) => ({
        _id: legalCase._id,
        caseTitle: legalCase.caseTitle,
        citation: publicCitation(legalCase.citation || legalCase.citations),
        courtName: legalCase.courtName || '',
        summary: cleanText(legalCase.summary || legalCase.fullText, 1000),
        reference: `[${index + 1}]`,
      }));
      const continuationCaseContext = relevantCases.map((legalCase, index) => [
        `[${index + 1}] Title: ${cleanText(legalCase.caseTitle, 200)}`,
        publicCitation(legalCase.citation || legalCase.citations) ? `Citation: ${cleanText(publicCitation(legalCase.citation || legalCase.citations), 140)}` : null,
        legalCase.courtName ? `Court: ${cleanText(legalCase.courtName, 120)}` : null,
        `Summary: ${cleanText(legalCase.summary, 1000)}`,
        legalCase.facts ? `Facts: ${cleanText(legalCase.facts, 800)}` : null,
        legalCase.legalLaws?.length ? `Laws: ${cleanText(legalCase.legalLaws.join(', '), 400)}` : null,
        legalCase.fullText ? `Judgment excerpt: ${cleanText(legalCase.fullText, 1600)}` : null,
      ].filter(Boolean).join('\n')).join('\n\n');
      const continuationContext = [
        continuationCaseContext ? `RELEVANT CASES FROM REPOSITORY:\n${continuationCaseContext}` : 'RELEVANT CASES: None found in repository. Do not name or cite any case.',
        statuteContextForQuery ? `STATUTES FROM REPOSITORY:\n${statuteContextForQuery}` : '',
        termContextForQuery ? `LEGAL DICTIONARY:\n${termContextForQuery}` : '',
        `ORIGINAL QUESTION:\n${message}`,
        `ANSWER ALREADY SHOWN (continue from its ending; do not repeat it):\n${previousAnswer}`,
      ].filter(Boolean).join('\n\n');
      const continuationResult = await generateAIResponse(
        'Continue the prior Pakistani legal answer from exactly where it stopped. Do not repeat the prior answer. ' +
        'If it ends mid-sentence, complete that thought first, then add only the remaining useful explanation and a concise conclusion. ' +
        'Answer only the original legal question. Never invent case names, citations, courts, dates, statutory wording, or quotations. ' +
        'Use only repository cases supplied below for case references, cite only directly relevant cases with their [number], and never present internal PAK-#### labels as citations. ' +
        'Do not use Markdown tables or pipe characters. Use short numbered headings and explain each relevant case separately with its holding and relevance. ' +
        'If no relevant cases are supplied, do not mention or cite a case. Keep the continuation concise and complete.',
        continuationContext,
        { userPrompt: `Continue the answer to: ${message}`, temperature: 0.2, maxTokens: 1200, includeMetadata: true }
      );
      const continuationText = cleanLegalAnswer(answerText(continuationResult));
      const canContinue = answerCanContinue(continuationResult);
      const citedCasesUsed = continuationCases.filter((legalCase, index) =>
        new RegExp(`\\[${index + 1}\\]`).test(continuationText));
      const sessionId = await persistChatSession(continuationText, citedCasesUsed, canContinue);
      const deduction = userId ? await deductCredits(userId, CREDIT_COSTS.chat) : null;
      const updatedCredits = deduction?.success ? deduction.newCredits : undefined;
      return res.status(200).json({
        success: true,
        credits: updatedCredits,
        data: {
          sessionId,
          question: message,
          answer: continuationText,
          citedCases: citedCasesUsed,
          credits: updatedCredits,
          continued: true,
          canContinue,
        },
      });
    }

    // ── 3A. No cases found: answer using general Pakistani law with disclaimer
    if (sectionNumber) {
      const sectionRegex = new RegExp(`\\b${escapeRegex(sectionNumber)}\\b`, 'i');
      let statutes = [];
      if (isDbConnected) {
        try {
          statutes = await Statute.find({
            sectionNumber: sectionRegex,
          }).limit(10).lean();
        } catch (statuteError) {
          console.error('MongoDB statute search error:', statuteError?.message || String(statuteError));
        }
      }

      const statuteContext = statutes.map((statute) => [
        `Section: ${String(statute.sectionNumber || '').slice(0, 100)}`,
        `Act: ${String(statute.actName || '').slice(0, 150)}`,
        `Title: ${String(statute.title || '').slice(0, 200)}`,
        `Text: ${String(statute.sectionText || '').replace(/\s+/g, ' ').trim().slice(0, 1800)}`,
      ].join('\n')).join('\n\n') || statuteContextForQuery || 'No matching statute text was found in the local statute repository.';

      const explanationResult = await generateAIResponse(
        'You are a Pakistani legal information assistant. Give a short, plain-language general explanation of the requested statutory section. ' +
        'Use supplied statute text when available; if it is missing, explain cautiously from general legal knowledge and clearly say it must be verified. ' +
        'Do not mention, name, cite, or summarize any court case or judgment. Do not invent quotations or claim the repository supplied text it did not supply.',
        statuteContext,
        { userPrompt: message, temperature: 0.2, maxTokens: 350, includeMetadata: true }
      );
      const generalExplanation = cleanLegalAnswer(answerText(explanationResult));
      const canContinue = answerCanContinue(explanationResult);

      const citedCases = relevantCases.map((legalCase, index) => ({
        _id: legalCase._id,
        caseTitle: legalCase.caseTitle,
        citation: publicCitation(legalCase.citation || legalCase.citations),
        courtName: legalCase.courtName || '',
        summary: String(legalCase.summary || legalCase.fullText || '').replace(/\s+/g, ' ').trim().slice(0, 700),
        reference: `[${index + 1}]`,
      }));
      const caseList = citedCases.length
        ? citedCases.map((legalCase) => {
            const details = [legalCase.citation, legalCase.courtName].filter(Boolean).join(' — ');
            return `- **${legalCase.caseTitle || 'Untitled case'}**${details ? ` (${details})` : ''}${legalCase.summary ? `\n  ${legalCase.summary}` : ''}`;
          }).join('\n')
        : `No matching cases for section ${sectionNumber} were found in the case repository.`;
      const answer = `**General legal information - please verify**\n\n${generalExplanation.trim()}\n\n**Matching cases from the repository**\n\n${caseList}`;
      const deduction = userId ? await deductCredits(userId, CREDIT_COSTS.chat) : null;
      const updatedCredits = deduction?.success ? deduction.newCredits : undefined;
      const sessionId = await persistChatSession(answer, citedCases, canContinue);

      return res.status(200).json({
        success: true,
        credits: updatedCredits,
        data: { sessionId, question: message, answer, citedCases, credits: updatedCredits, canContinue },
      });
    }

    if (relevantCases.length === 0) {
      const generalPrompt =
        'You are a Pakistani legal information and research assistant for Pakistani law. ' +
        'Give a useful, direct explanation of the legal question. Use supplied statute and dictionary context when available and distinguish general legal information from verified repository material. ' +
        'No matching cases were found in the local database for the user\'s query. ' +
        'You may give general Pakistani legal information, but never name or imply a specific court case, judgment, party, docket, or legal citation unless it appears in the provided context. ' +
        'Do not invent case names, citations, court names, dates, sections, or quotations. If the user asks for cases or citations, say no matching cases were found in the repository. ' +
        'If the question is not about law, politely refuse and explain you only assist with Pakistani legal matters. ' +
        'Begin with "General legal information - please verify". State separately whether relevant repository cases were found. ' +
        'Always format responses with Markdown. Use headings for sections, bullet points for lists, bold for key terms. Keep responses structured and concise.';

      const answerResult = await generateAIResponse(
        generalPrompt,
        [
          'STATUTES FROM THE LOCAL REPOSITORY:', statuteContextForQuery || 'No matching statute text was found.',
          'LEGAL TERMS FROM THE LOCAL DICTIONARY:', termContextForQuery || 'No matching dictionary entry was found.',
          'CASE SEARCH RESULT: No sufficiently relevant matching cases were found in the local repository. Do not name or cite cases.',
        ].join('\n\n'),
        { userPrompt: message, temperature: 0.2, maxTokens: 1000, includeMetadata: true }
      );
      let answer = cleanLegalAnswer(answerText(answerResult));
      const canContinue = answerCanContinue(answerResult);

      if (!answer.toLowerCase().includes('general legal information - please verify')) {
        answer = '**General legal information - please verify**\n\n' + answer;
      }
      if (!/no (?:matching|relevant|specific) cases? (?:were |was )?found|no cases (?:were |was )?found/i.test(answer)) {
        answer += '\n\n**Case search:** No sufficiently relevant cases were found in the repository for this question.';
      }

      const deduction = userId ? await deductCredits(userId, CREDIT_COSTS.chat) : null;
      const updatedCredits = deduction?.success ? deduction.newCredits : undefined;
      const sessionId = await persistChatSession(answer, [], canContinue);

      return res.status(200).json({
        success: true,
        credits: updatedCredits,
        data: {
          sessionId,
          question: message,
          answer,
          citedCases: [],
          credits: updatedCredits,
          canContinue,
        },
      });
    }

    // ── 3B. Cases found: answer ONLY from those cases ────────────────────────
    const cleanField = (value, max) =>
      String(value || '')
        .replace(/\s+/g, ' ')
        .trim()
        .slice(0, max);

    const citedCases = relevantCases.map((legalCase, index) => ({
      _id: legalCase._id,
      caseTitle: legalCase.caseTitle,
      citation: publicCitation(legalCase.citation || legalCase.citations),
      courtName: legalCase.courtName,
      summary: cleanField(legalCase.summary || legalCase.fullText, 1500),
      reference: `[${index + 1}]`,
    }));

    const contextString = relevantCases
      .map((legalCase, index) => {
        const laws = Array.isArray(legalCase.legalLaws) && legalCase.legalLaws.length
          ? legalCase.legalLaws
          : (legalCase.lawsApplied || []);
        return [
          `[${index + 1}] Title: ${cleanField(legalCase.caseTitle, 200)}`,
          publicCitation(legalCase.citation || legalCase.citations) ? `Citation: ${cleanField(publicCitation(legalCase.citation || legalCase.citations), 120)}` : null,
          legalCase.courtName ? `Court: ${cleanField(legalCase.courtName, 120)}` : null,
          `Summary: ${cleanField(legalCase.summary, 1200) || 'Not available'}`,
          legalCase.facts ? `Facts: ${cleanField(legalCase.facts, 1000)}` : null,
          legalCase.keyFacts?.length ? `Key Facts: ${cleanField(legalCase.keyFacts.join('; '), 800)}` : null,
          laws.length ? `Legal Laws: ${cleanField(laws.join(', '), 500)}` : null,
          legalCase.keywords?.length ? `Keywords: ${cleanField(legalCase.keywords.join(', '), 400)}` : null,
          legalCase.fullText ? `Judgment Text Excerpt: ${cleanField(legalCase.fullText, 2600)}` : null,
        ]
          .filter(Boolean)
          .join('\n');
      })
      .join('\n\n');

    const fullContextString = [
      contextString,
      statuteContextForQuery ? `STATUTES FROM LOCAL REPOSITORY:\n${statuteContextForQuery}` : '',
      termContextForQuery ? `LEGAL DICTIONARY ENTRIES:\n${termContextForQuery}` : '',
    ].filter(Boolean).join('\n\n');

    const caseOnlyPrompt =
      'You are a Pakistani legal information and research assistant. Answer the legal question clearly, explaining relevant legal principles in plain language. ' +
      'Use only supplied case/statute/dictionary material for claims about specific cases, citations, or statutory wording. General legal explanation is allowed but label it "General legal information - please verify". ' +
      'Do NOT use external case law. Only cite cases provided in the context. ' +
      'Never create or guess a case name, citation, court, year, verdict, or quotation. Only reproduce those details when they appear in the context; otherwise say they are not available in the repository. ' +
      'Never include internal database IDs such as PAK-1412 anywhere in the answer; these are not legal citations. ' +
      'Discuss only cases directly relevant to the question. For every case you actually discuss, include its supplied [number] reference immediately after its title; do not list other cases. ' +
      'Use the exact supplied citation when you provide one. Keep the answer focused and under 600 words, with at most 3 directly relevant cases, and finish with a complete conclusion. ' +
      'Do not use Markdown tables or pipe characters. Use short numbered headings in a logical order and explain each case as a separate bullet with its holding and relevance. ' +
      'Always format responses with Markdown. Use headings for sections, bullet points for lists, bold for key terms. Keep responses structured and concise.';

    const answerResult = await generateAIResponse(
      caseOnlyPrompt,
      fullContextString,
      { userPrompt: message, temperature: 0.2, maxTokens: 1600, includeMetadata: true }
    );
    const answer = cleanLegalAnswer(answerText(answerResult));
    const canContinue = answerCanContinue(answerResult);

    // Consistency guarantee
    const citedCasesUsed = citedCases.filter((legalCase, index) =>
      new RegExp(`\\[${index + 1}\\]`).test(answer));

    const deduction = userId ? await deductCredits(userId, CREDIT_COSTS.chat) : null;
    const updatedCredits = deduction?.success ? deduction.newCredits : undefined;
    const sessionId = await persistChatSession(answer, citedCasesUsed, canContinue);

    return res.status(200).json({
      success: true,
      credits: updatedCredits,
      data: {
        sessionId,
        question: message,
        answer,
        citedCases: citedCasesUsed,
        credits: updatedCredits,
        canContinue,
      },
    });
  } catch (error) {
    const status = Number(error?.status || error?.statusCode || error?.response?.status);
    console.error('AI provider request failed:', { provider: process.env.AI_PROVIDER || 'kie', status: status || 'unknown', code: error?.code || 'unknown' });
    const message = status === 401 || status === 403
      ? 'The AI provider rejected its credentials or access. Check the configured provider API key and permissions.'
      : status === 429
        ? 'The AI provider rate limit or quota has been reached. Check the provider usage limits and try again later.'
        : status === 400 || status === 404
          ? 'The AI provider rejected the request or model configuration. Check the configured model name.'
          : 'The AI assistant could not complete this request. Check the server logs and provider status, then try again.';
    return res.status(500).json({
      success: false,
      message,
    });
  }
  
};
// DEFAULT CASE CHAT WELCOME
const DEFAULT_CASE_CHAT_WELCOME = [
  { role: 'ai', text: 'Hello! I have analyzed this case. What would you like to know?' },
];

// caseSpecificChat - simplified for in-memory fallback
const caseSpecificChat = async (req, res) => {
  try {
    const { caseId, question } = req.body;

    if (!caseId || !String(question || '').trim()) {
      return res.status(400).json({ success: false, message: 'caseId and question are required.' });
    }

    // Try real MongoDB first
    if (global.dbConnected) {
      const legalCase = await LegalCase.findById(caseId);
      if (!legalCase) return res.status(404).json({ success: false, message: 'Case not found.' });

      const laws = Array.isArray(legalCase.legalLaws) && legalCase.legalLaws.length
        ? legalCase.legalLaws
        : (legalCase.lawsApplied || []);

      const cap = (value, max) => String(value || '').replace(/\s+/g, ' ').trim().slice(0, max);
      const context = [
        `Title: ${cap(legalCase.caseTitle, 200)}`,
        `Summary: ${cap(legalCase.summary, 2000) || 'Not available'}`,
        `Facts: ${cap(legalCase.facts, 4000) || 'Not available'}`,
        `Legal Laws: ${cap((laws || []).join(', '), 1500) || 'Not available'}`,
        `Full Text (excerpt): ${cap(legalCase.fullText, 12000) || 'Not available'}`,
        `Verdict: ${cap(legalCase.verdict, 1500)}`,
      ].join('\n');

      const answer = await generateAIResponse(
        'You are a Pakistani legal assistant for this specific case. Answer based ONLY on the provided context. If you don\'t know, say so — do not use general knowledge, external case databases, or information from other cases. CRITICAL: Format your response using Markdown. Use **bold** for key terms, ### for headings, and - for bullet points. Do NOT return plain text.',
        context,
        { userPrompt: String(question).trim(), temperature: 0.2, maxTokens: 1000 }
      );

      // Save to ChatSession with isStarred: false
      const userId = req.user?._id || req.user?.id;
      if (userId) {
        try {
          let session = await ChatSession.findOne({ userId, caseId });
          if (!session) {
            session = await ChatSession.create({
              userId,
              caseId,
              title: legalCase?.caseTitle || 'Case Chat',
            });
          }

          session.messages.push({
            role: 'user',
            text: question,
            isStarred: false,
            createdAt: new Date(),
          });

          session.messages.push({
            role: 'ai',
            text: answer,
            isStarred: false,
            createdAt: new Date(),
          });

          await session.save();
        } catch (saveError) {
          console.error('Error saving chat session:', saveError?.message || String(saveError));
        }
      }

      return res.status(200).json({ success: true, data: { answer } });
    }

    // Fallback: search in-memory cases
    const legalCase = findCaseByIdInMemory(caseId);
    if (!legalCase) return res.status(404).json({ success: false, message: 'Case not found.' });
    if (legalCase.createdBy && String(legalCase.createdBy) !== String(userId)) return res.status(404).json({ success: false, message: 'Case not found.' });

    const laws = legalCase.lawsApplied || legalCase.lawsApplied || [];

    const context = [
      `Title: ${legalCase.caseTitle}`,
      `Summary: ${legalCase.summary || 'Not available'}`,
      `Facts: ${legalCase.facts || 'Not available'}`,
      `Legal Laws: ${(laws || []).join(', ') || 'Not available'}`,
    ].join('\n');

    const answer = await generateAIResponse(
      'You are a Pakistani legal assistant. Answer based ONLY on this case data. If you don\'t know, say so — do not use general knowledge, external case databases, or information from other cases.',
      context,
      { userPrompt: String(question).trim(), temperature: 0.2, maxTokens: 1000 }
    );

    // In-memory fallback: save to mock session
    try {
      const mockSession = await inMemoryChatSession.findOne({ userId: req.user?._id, caseId });
      if (mockSession) {
        mockSession.messages.push({
          role: 'user',
          text: question,
          isStarred: false,
        });
        mockSession.messages.push({
          role: 'ai',
          text: answer,
          isStarred: false,
        });
      }
    } catch (e) {
      console.error('In-memory save error:', e);
    }

    return res.status(200).json({ success: true, data: { answer } });
  } catch (error) {
    console.error('AI provider error (fallback):', error?.message || String(error));
    return res.status(500).json({ success: false, message: error.message || 'Unable to answer the case question.' });
  }
};

// simpleCaseChat - simplified for in-memory fallback
const simpleCaseChat = async (req, res) => {
  try {
    const { caseId, question } = req.body;

    if (!caseId || !String(question || '').trim()) {
      return res.status(400).json({ success: false, message: 'caseId and question are required.' });
    }

    // Try real MongoDB first
    if (global.dbConnected) {
      const legalCase = await LegalCase.findById(caseId);
      if (!legalCase) return res.status(404).json({ success: false, message: 'Case not found.' });

      const laws = Array.isArray(legalCase.legalLaws) && legalCase.legalLaws.length
        ? legalCase.lawsApplied
        : (legalCase.lawsApplied || []);

      const strictPrompt =
        'You are a legal assistant. Answer the user\'s question based ONLY on this case data: ' +
        'Title: ' + legalCase.caseTitle + ', Facts: ' + legalCase.facts + ', Summary: ' + legalCase.summary + ', Laws: ' + (laws || []).join(', ') + '. If the answer is not in the data, say \'I cannot find this in the case.\'';

      const answer = await generateAIResponse(
        strictPrompt,
        '',
        { userPrompt: String(question).trim(), temperature: 0.2, maxTokens: 600 }
      );

      return res.status(200).json({ success: true, data: { answer } });
    }

    // Fallback: search in-memory cases
    const legalCase = findCaseByIdInMemory(caseId);
    if (!legalCase) return res.status(404).json({ success: false, message: 'Case not found.' });

    const laws = legalCase.lawsApplied || legalCase.lawsApplied || [];

    const strictPrompt =
      'You are a legal assistant. Answer the user\'s question based ONLY on this case data: ' +
      'Title: ' + legalCase.caseTitle + ', Facts: ' + legalCase.facts + ', Summary: ' + legalCase.summary + ', Laws: ' + (laws || []).join(', ') + '. If the answer is not in the data, say \'I cannot find this in the case.\'';

      const answer = await generateAIResponse(
      strictPrompt,
      '',
      { userPrompt: String(question).trim(), temperature: 0.2, maxTokens: 600 }
    );

      return res.status(200).json({ success: true, data: { answer } });
  } catch (error) {
    console.error('Simple case chat error (fallback):', error?.message || String(error));
    return res.status(500).json({ success: false, message: error.message || 'Unable to answer the case question.' });
  }
};

// explainLaw - simplified for fallback
const explainLaw = async (req, res) => {
  try {
    const text = String(req.body?.text ?? '').trim();
    const instruction = String(req.body?.instruction ?? '').trim();

    if (!text) {
      return res.status(400).json({
        success: false,
        message: 'The section or judgment text is required.',
      });
    }
    if (text.length > 20000) {
      return res.status(400).json({
        success: false,
        message: 'The provided text is too long. Limit it to 20000 characters.',
      });
    }

    // For fallback, just return a simple explanation based on the text
    const cappedText = text.replace(/\s+/g, ' ').trim().slice(0, 12000);

    // Simple fallback: return first 200 chars as "explanation"
    const simpleExplanation = cappedText.substring(0, 200) + (cappedText.length > 200 ? '...' : '');

    return res.status(200).json({ success: true, data: { answer: simpleExplanation } });
  } catch (error) {
    console.error('Explain law error (fallback):', error?.message || String(error));
    return res.status(500).json({
      success: false,
      message: error?.message || 'Unable to explain the provided legal text.',
    });
  }
};

// defineTerm - simplified for fallback (without AI)
const defineTerm = async (req, res) => {
  try {
    const rawTerm = String(req.body?.term ?? req.body?.query ?? '').trim();

    if (!rawTerm) {
      return res.status(400).json({
        success: false,
        message: 'A legal term is required.',
      });
    }

    if (rawTerm.length > 120) {
      return res.status(400).json({
        success: false,
        message: 'The term is too long. Please limit it to 120 characters.',
      });
    }

    // Fallback: return a basic term definition from a small in-memory dictionary
    const termDict = {
      'constitution': {
        englishDefinition: 'The fundamental principles of a state, defining the powers and duties of the government and guaranteeing certain rights to the people.',
        urduExplanation: 'The Constitution of Pakistan, 1973 defines the federation and its provinces.',
        example: 'The Constitution of Pakistan, 1973 defines the federation and its provinces.',
      },
      'bail': {
        englishDefinition: 'The temporary release of an accused person in a criminal case, sometimes upon condition that a sum of money (bail) is deposited.',
        urduExplanation: 'The judge granted bail to the accused after he submitted surety of Rs. 10,000.',
        example: 'The judge granted bail to the accused after he submitted surety of Rs. 10,000.',
      },
    };

    const termLower = rawTerm.toLowerCase();
    let definition;

    if (termLower in termDict) {
      definition = termDict[termLower];
    } else {
      // Generic fallback
      definition = {
        englishDefinition: 'The legal term "' + rawTerm + '" relates to principles of Pakistani law. For a detailed definition, please consult the full text or a legal expert.',
        urduExplanation: 'Lawai terim "' + rawTerm + '" ka poora vishleshan ke liye mukhtasar mashwarah ye hai ke aap law mawsooah ya kisi legal expert se mutala karen.',
        example: 'Example usage of "' + rawTerm + '" in a legal context.',
      };
    }

    return res.status(200).json({
      success: true,
      source: 'fallback-dictionary',
      data: {
        term: rawTerm,
        ...definition,
        category: 'General',
        relatedTerms: [],
        aiGenerated: false,
      },
    });
  } catch (error) {
    console.error('AI Define Term Error (fallback):', error);
    return res.status(500).json({
      success: false,
      message: 'Unable to generate a definition right now. Please try again later.',
    });
  }
};

// summarizeJudgment - simplified for fallback
const summarizeJudgment = async (req, res) => {
  try {
    const text = String(req.body?.text ?? '').trim();

    if (!text) {
      return res.status(400).json({ success: false, message: 'The judgment text is required.' });
    }

    // Fallback: return a brief summary of the first part of the text
    const cappedText = text.replace(/\s+/g, ' ').trim().slice(0, 2000);
    const summary = 'Summary: ' + cappedText.substring(0, 200) + (cappedText.length > 200 ? '...' : '');

    return res.status(200).json({ success: true, data: { answer: summary } });
  } catch (error) {
    return res.status(500).json({ success: false, message: error.message || 'Unable to process the judgment text.' });
  }
};

// extractPrinciples - simplified for fallback
const extractPrinciples = async (req, res) => {
  try {
    const text = String(req.body?.text ?? '').trim();

    if (!text) {
      return res.status(400).json({ success: false, message: 'The judgment text is required.' });
    }

    // Fallback: extract first few sentences as principles
    const cappedText = text.replace(/\s+/g, ' ').trim().slice(0, 2000);
    const principles = cappedText.split('.').slice(0, 5).join('. ') + '.';

    return res.status(200).json({ success: true, data: { answer: principles } });
  } catch (error) {
    return res.status(500).json({ success: false, message: error.message || 'Unable to extract principles.' });
  }
};

// Get case chat history (MongoDB when connected, welcome message in fallback mode)
const getCaseChatHistory = async (req, res) => {
  try {
    const { caseId } = req.params;
    const userId = req.user?._id || req.user?.id;

    if (!caseId) {
      return res.status(400).json({ success: false, message: 'caseId parameter is required.' });
    }

    if (!userId) {
      return res.status(401).json({ success: false, message: 'Unauthorized.' });
    }

    if (!global.dbConnected) {
      return res.status(200).json({
        success: true,
        data: {
          messages: DEFAULT_CASE_CHAT_WELCOME,
        },
      });
    }

    const session = await ChatSession.findOne({ userId, caseId });

    if (!session || !Array.isArray(session.messages) || session.messages.length === 0) {
      return res.status(200).json({
        success: true,
        data: {
          messages: DEFAULT_CASE_CHAT_WELCOME,
        },
      });
    }

    const messages = session.messages.map((msg) => ({
      role: msg.role === 'assistant' ? 'ai' : msg.role,
      text: msg.text,
      isStarred: msg.isStarred || false,
      timestamp: msg.createdAt,
    }));

    return res.status(200).json({
      success: true,
      data: {
        messages,
      },
    });
  } catch (error) {
    console.error('Fetch case chat history error:', error?.message || String(error));
    return res.status(500).json({
      success: false,
      message: 'Failed to fetch case chat history.',
      data: {
        messages: DEFAULT_CASE_CHAT_WELCOME,
      },
    });
  }
};

// NEW: Toggle message star
const toggleMessageStar = async (req, res) => {
  try {
    const { caseId, messageId } = req.params;
    const userId = req.user?._id || req.user?.id;

    if (!userId) {
      return res.status(401).json({ success: false, message: 'Unauthorized.' });
    }

    if (!caseId) {
      return res.status(400).json({ success: false, message: 'caseId parameter is required.' });
    }

    const legalCase = await LegalCase.findById(caseId);
    if (!legalCase) return res.status(404).json({ success: false, message: 'Case not found.' });
    const effectiveUserId = req.user?._id || req.user?.id;
    if (legalCase.createdBy && String(legalCase.createdBy) !== String(effectiveUserId)) return res.status(404).json({ success: false, message: 'Case not found.' });

    const session = await ChatSession.findOne({ userId, caseId });

    if (!session || !Array.isArray(session.messages)) {
      return res.status(404).json({ success: false, message: 'Chat session not found.' });
    }

    // Try to find message by _id first, then by index
    let messageIdx = -1;

    if (session.messages.some(m => m._id && m._id.toString() === messageId)) {
      messageIdx = session.messages.findIndex(m => m._id && m._id.toString() === messageId);
    } else {
      messageIdx = parseInt(messageId, 10);
      if (isNaN(messageIdx) || messageIdx < 0 || messageIdx >= session.messages.length) {
        return res.status(404).json({ success: false, message: 'Message not found.' });
      }
    }

    const message = session.messages[messageIdx];

    // Toggle the isStarred boolean
    message.isStarred = !message.isStarred;

    // Save the session
    await session.save();

    return res.status(200).json({ success: true, data: { isStarred: message.isStarred } });
  } catch (error) {
    console.error('Toggle message star error:', error?.message || String(error));
    return res.status(500).json({ success: false, message: 'Failed to toggle message star.' });
  }
};

// Export all functions
module.exports = {
  chatWithAI, caseSpecificChat, simpleCaseChat, explainLaw, summarizeJudgment, extractPrinciples, defineTerm, searchCasesInMemory, findCaseByIdInMemory, getCaseChatHistory, toggleMessageStar };
