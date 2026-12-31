const mongoose = require('mongoose');
const { Readable } = require('stream');

const BUCKET_NAME = 'caseLawJudgments';

const getBucket = () => {
  if (!mongoose.connection.db || mongoose.connection.readyState !== 1) {
    throw new Error('MongoDB must be connected to store or read judgment PDFs.');
  }
  return new mongoose.mongo.GridFSBucket(mongoose.connection.db, { bucketName: BUCKET_NAME });
};

const storeJudgmentPdf = (buffer, filename) => new Promise((resolve, reject) => {
  const upload = getBucket().openUploadStream(filename, {
    contentType: 'application/pdf',
    metadata: { contentType: 'application/pdf' },
  });
  upload.once('error', reject);
  upload.once('finish', () => resolve(upload.id));
  Readable.from(buffer).pipe(upload);
});

const deleteJudgmentPdf = async (fileId) => {
  if (!fileId || mongoose.connection.readyState !== 1) return;
  try {
    await getBucket().delete(new mongoose.mongo.ObjectId(fileId));
  } catch (error) {
    if (error.code !== 0 && error.codeName !== 'NoSuchKey') {
      console.error('Could not remove old judgment PDF:', error.message);
    }
  }
};

const sendJudgmentPdf = async (fileId, res) => {
  if (!mongoose.Types.ObjectId.isValid(fileId)) return false;
  const bucket = getBucket();
  const file = await bucket.find({ _id: new mongoose.mongo.ObjectId(fileId) }).next();
  if (!file) return false;

  res.setHeader('Content-Type', 'application/pdf');
  const safeFilename = String(file.filename || 'judgment.pdf').replace(/[^\x20-\x7E]|[\r\n"\\]/g, '_');
  res.setHeader('Content-Disposition', `inline; filename="${safeFilename}"`);
  res.setHeader('X-Content-Type-Options', 'nosniff');
  const download = bucket.openDownloadStream(file._id);
  download.once('error', (error) => {
    console.error('Could not stream judgment PDF:', error.message);
    if (!res.headersSent) res.status(500).end('Could not load judgment PDF.');
    else res.end();
  });
  download.pipe(res);
  return true;
};

module.exports = { storeJudgmentPdf, deleteJudgmentPdf, sendJudgmentPdf };
